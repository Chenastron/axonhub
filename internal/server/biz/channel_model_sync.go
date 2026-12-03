package biz

import (
	"context"
	"fmt"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/samber/lo"

	"github.com/looplj/axonhub/internal/ent"
	"github.com/looplj/axonhub/internal/ent/channel"
	"github.com/looplj/axonhub/internal/log"
	"github.com/looplj/axonhub/internal/objects"
	"github.com/looplj/axonhub/internal/pkg/xerrors"
	"github.com/looplj/axonhub/internal/pkg/xregexp"
)

// syncChannelModels syncs supported models for all channels with auto_sync_supported_models enabled.
// This function is called periodically (every hour) to keep model lists up to date.
func (svc *ChannelService) syncChannelModels(ctx context.Context) {
	// Query all enabled channels with auto_sync_supported_models = true
	channels, err := svc.entFromContext(ctx).Channel.
		Query().
		Where(
			channel.StatusEQ(channel.StatusEnabled),
			channel.AutoSyncSupportedModelsEQ(true),
		).
		All(ctx)
	if err != nil {
		log.Error(ctx, "failed to query channels for model sync", log.Cause(err))
		return
	}

	if len(channels) == 0 {
		log.Debug(ctx, "no channels with auto_sync_supported_models enabled")
		return
	}

	log.Info(ctx, "starting model sync for channels", log.Int("count", len(channels)))

	outcomes := svc.syncChannelsConcurrently(ctx, channels, nil, syncModelsPeriodically)

	successCount := 0
	failureCount := 0
	changedCount := 0
	skippedCount := 0

	for _, outcome := range outcomes {
		if outcome == nil {
			continue
		}
		switch {
		case !outcome.Success:
			failureCount++
		case outcome.Fallback:
			skippedCount++
		default:
			successCount++
		}
		if outcome.changed {
			changedCount++
		}
	}

	log.Info(ctx, "completed model sync for channels",
		log.Int("success", successCount),
		log.Int("failure", failureCount),
		log.Int("skipped", skippedCount),
		log.Int("changed", changedCount))
}

type SyncChannelModelsResult struct {
	*ent.Channel

	CodexCatalogVersion       *CodexCatalogVersion
	CodexCatalogSkippedReason *string
	Fallback                  bool
	changed                   bool
}

// syncChannelsConcurrently fans out model syncs over many channels with the
// same concurrency limit as the model discovery batch. Each channel runs its
// upstream fetch outside any transaction and its model-list write in its own
// short transaction; the shared enabled-channels cache is refreshed once for
// the whole batch.
func (svc *ChannelService) syncChannelsConcurrently(ctx context.Context, channels []*ent.Channel, patternOverride *string, mode modelFetchMode) []*ChannelModelSyncOutcome {
	outcomes := make([]*ChannelModelSyncOutcome, len(channels))

	var group errgroup.Group
	group.SetLimit(maxConcurrentChannelModelDiscovery)

	for i, ch := range channels {
		i, ch := i, ch
		group.Go(func() error {
			// Same per-channel timeout as the model discovery batch.
			channelCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
			defer cancel()

			syncResult, syncErr := svc.syncChannelModelsForChannel(channelCtx, ch, patternOverride, mode)

			changed := syncResult != nil && syncResult.changed
			fallback := syncResult != nil && syncResult.Fallback

			outcome := &ChannelModelSyncOutcome{
				ChannelID:   ch.ID,
				ChannelName: ch.Name,
				Success:     syncErr == nil,
				Fallback:    fallback,
				changed:     changed && syncErr == nil,
			}
			if syncErr != nil {
				outcome.Error = syncErr.Error()
				log.Warn(ctx, "failed to sync models for channel",
					log.Int("channel_id", ch.ID),
					log.String("channel_name", ch.Name),
					log.Cause(syncErr))
			}

			// Each goroutine writes its own index; no data race.
			outcomes[i] = outcome
			return nil
		})
	}

	_ = group.Wait()

	var changedAny bool
	for _, outcome := range outcomes {
		if outcome != nil && outcome.changed {
			changedAny = true
			break
		}
	}

	// One refresh for the whole batch instead of one per changed channel.
	// Without an outer transaction this publishes immediately after the last
	// per-channel transaction has committed.
	if changedAny {
		svc.reloadChannelsAfterCommit(ctx)
	}

	return outcomes
}
// syncChannelModelsForChannel syncs supported models for a single channel.
func (svc *ChannelService) syncChannelModelsForChannel(ctx context.Context, ch *ent.Channel, patternOverride *string, mode modelFetchMode) (*SyncChannelModelsResult, error) {
	fetchType := ch.Type
	fetchBaseURL := ch.BaseURL
	modelFetcher := NewModelFetcher(svc.httpClient, svc)

	result, err := modelFetcher.fetchModels(ctx, FetchModelsInput{
		ChannelType: fetchType.String(),
		BaseURL:     fetchBaseURL,
		ChannelID:   lo.ToPtr(ch.ID),
	}, mode)
	if err != nil {
		return nil, fmt.Errorf("failed to fetch models: %w", err)
	}

	// Check if there was an error in the result
	if result.Error != nil {
		return nil, fmt.Errorf("model fetch returned error: %s", *result.Error)
	}
	syncResult := &SyncChannelModelsResult{
		Channel:                   ch,
		CodexCatalogVersion:       result.CodexCatalogVersion,
		CodexCatalogSkippedReason: result.CodexCatalogSkippedReason,
		Fallback:                  result.Fallback,
	}
	if result.CodexCatalogSkippedReason != nil || result.FallbackReason != nil {
		return syncResult, nil
	}
	if result.Fallback {
		return syncResult, fmt.Errorf("model fetch returned fallback models")
	}

	pricedModels := make(map[string]*objects.ModelPrice)
	for _, fetchedModel := range result.Models {
		if fetchedModel.Pricing != nil {
			pricedModels[fetchedModel.ID] = fetchedModel.Pricing
		}
	}

	// Extract model IDs from fetched models
	fetchedModelIDs := lo.Map(result.Models, func(m ModelIdentify, _ int) string {
		return m.ID
	})
	rawFetchedCount := len(fetchedModelIDs)

	pattern := ch.AutoSyncModelPattern
	if patternOverride != nil {
		pattern = *patternOverride
	}

	// Filter by auto_sync_model_pattern if set
	if pattern != "" {
		if err := xregexp.ValidateRegex(pattern); err != nil {
			log.Warn(ctx, "invalid auto_sync_model_pattern, skipping filter",
				log.Int("channel_id", ch.ID),
				log.String("pattern", pattern),
				log.Cause(err))
		} else {
			before := len(fetchedModelIDs)
			fetchedModelIDs = xregexp.Filter(fetchedModelIDs, pattern)
			log.Info(ctx, "filtered models by pattern",
				log.Int("channel_id", ch.ID),
				log.String("pattern", pattern),
				log.Int("before", before),
				log.Int("after", len(fetchedModelIDs)))
		}
	}

	var (
		updatedCh     *ent.Channel
		changed       bool
		modelsChanged bool
		manualCount   int
		totalCount    int
	)

	err = svc.RunInTransaction(ctx, func(ctx context.Context) error {
		db := svc.entFromContext(ctx)

		// Re-read the channel inside the transaction: the provider fetch above can
		// take seconds, so manual models saved meanwhile must not be overwritten by
		// the stale snapshot passed into this function.
		current, err := db.Channel.Get(ctx, ch.ID)
		if err != nil {
			return fmt.Errorf("failed to reload channel for model sync: %w", err)
		}

		updatedCh = current

		manualModels := current.ManualModels
		if manualModels == nil {
			manualModels = []string{}
		}
		manualCount = len(manualModels)

		// Merge fetched models with manual models, removing duplicates.
		// An empty upstream response must not wipe the existing model list: some
		// providers (e.g. Volcengine) legitimately return no models without an
		// error. Only a non-empty upstream response filtered down to zero by the
		// pattern is allowed to clear models.
		var mergedModels []string
		if rawFetchedCount == 0 {
			mergedModels = lo.Uniq(append(manualModels, current.SupportedModels...))
		} else {
			mergedModels = lo.Uniq(append(manualModels, fetchedModelIDs...))
		}
		if mergedModels == nil {
			mergedModels = []string{}
		}
		totalCount = len(mergedModels)

		addedModels := lo.Without(mergedModels, current.SupportedModels...)
		removedModels := lo.Without(current.SupportedModels, mergedModels...)
		modelsChanged = len(addedModels) > 0 || len(removedModels) > 0
		modelProtocolsChanged := modelsChanged && RemoveRemovedModelProtocolOverrides(current.Settings, mergedModels)

		if modelsChanged {
			update := db.Channel.
				UpdateOneID(ch.ID).
				SetSupportedModels(mergedModels)
			if modelProtocolsChanged {
				update.SetSettings(current.Settings)
			}
			updated, err := update.Save(ctx)
			if err != nil {
				return fmt.Errorf("failed to update channel supported models: %w", err)
			}

			updatedCh = updated
		}

		var endpointTemplates []channelModelPriceTemplate
		if current.Type != fetchType || current.BaseURL != fetchBaseURL {
			log.Info(ctx, "endpoint price sync skipped, provider identity changed",
				log.Int("channel_id", ch.ID),
				log.String("channel_name", current.Name),
			)
		} else {
			endpointTemplates = svc.syncChannelModelPricesFromEndpoint(ctx, current, pricedModels, mergedModels)
		}

		pricesChanged, err := svc.ensureChannelModelPrices(ctx, ch.ID, mergedModels, endpointTemplates)
		if err != nil {
			return err
		}

		changed = modelsChanged || modelProtocolsChanged || pricesChanged

		return nil
	})
	if err != nil {
		return nil, err
	}
	if ent.TxFromContext(ctx) == nil && updatedCh != nil {
		updatedCh.Unwrap()
	}

	log.Info(ctx, "successfully synced models for channel",
		log.Int("channel_id", ch.ID),
		log.String("channel_name", ch.Name),
		log.Int("fetched_count", len(fetchedModelIDs)),
		log.Int("manual_count", manualCount),
		log.Int("total_count", totalCount))

	syncResult.Channel = updatedCh
	syncResult.changed = changed
	return syncResult, nil
}

// syncChannelModelPricesFromEndpoint returns the endpoint-reported prices as
// templates. It must not read or merge the current rows: ensureChannelModelPrices
// merges them against the locked row, so items the endpoint did not report
// survive concurrent edits.
func (svc *ChannelService) syncChannelModelPricesFromEndpoint(
	ctx context.Context,
	ch *ent.Channel,
	pricedModels map[string]*objects.ModelPrice,
	mergedModels []string,
) []channelModelPriceTemplate {
	if !supportsEndpointPricing(ch.Type) || len(pricedModels) == 0 || ch.Settings == nil || !ch.Settings.SyncModelPrices {
		return nil
	}

	templates := make([]channelModelPriceTemplate, 0, len(pricedModels))
	for _, modelID := range uniqueNonEmptyModelIDs(mergedModels) {
		endpointPrice, ok := pricedModels[modelID]
		if !ok {
			continue
		}
		templates = append(templates, channelModelPriceTemplate{ModelID: modelID, Price: *endpointPrice})
	}

	if len(templates) > 0 {
		log.Info(ctx, "collected endpoint model prices",
			log.Int("channel_id", ch.ID),
			log.String("channel_name", ch.Name),
			log.Int("count", len(templates)))
	}

	return templates
}

func (svc *ChannelService) SyncChannelModels(ctx context.Context, channelID int, patternOverride *string) (*SyncChannelModelsResult, error) {
	ch, err := svc.entFromContext(ctx).Channel.Get(ctx, channelID)
	if err != nil {
		return nil, fmt.Errorf("failed to get channel: %w", err)
	}

	result, err := svc.syncChannelModelsForChannel(ctx, ch, patternOverride, syncModelsNow)
	if err != nil {
		return result, err
	}

	if result.changed {
		svc.reloadChannelsAfterCommit(ctx)
	}

	return result, nil
}

// ChannelModelSyncOutcome is the per-channel result of a bulk model sync.
type ChannelModelSyncOutcome struct {
	ChannelID   int    `json:"channelID"`
	ChannelName string `json:"channelName"`
	Success     bool   `json:"success"`
	Error       string `json:"error"`

	// Fallback is internal: it marks a sync that skipped because the provider
	// only returned fallback models.
	Fallback bool `json:"-"`

	// changed is internal: it drives the single post-batch cache refresh and is
	// not exposed through GraphQL.
	changed bool
}

// BulkSyncChannelModels syncs the model list of many channels concurrently in
// one request. See syncChannelsConcurrently for the execution model.
func (svc *ChannelService) BulkSyncChannelModels(ctx context.Context, ids []int, patternOverride *string) ([]*ChannelModelSyncOutcome, error) {
	if len(ids) == 0 {
		return nil, xerrors.ValidationError("channel IDs are required")
	}

	if patternOverride != nil && *patternOverride != "" {
		if err := xregexp.ValidateRegex(*patternOverride); err != nil {
			return nil, xerrors.ValidationError(fmt.Sprintf("invalid auto sync model pattern: %s", err.Error()))
		}
	}

	channels, err := svc.entFromContext(ctx).Channel.Query().
		Where(channel.IDIn(ids...)).
		All(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to load channels for bulk model sync: %w", err)
	}

	outcomes := svc.syncChannelsConcurrently(ctx, channels, patternOverride, syncModelsNow)

	successCount := 0
	for _, outcome := range outcomes {
		if outcome != nil && outcome.Success {
			successCount++
		}
	}
	log.Info(ctx, "completed bulk model sync",
		log.Int("requested", len(ids)),
		log.Int("synced", len(channels)),
		log.Int("success", successCount),
		log.Int("failure", len(channels)-successCount))

	return outcomes, nil
}
