package biz

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"
	"unicode"

	"golang.org/x/sync/errgroup"

	"github.com/looplj/axonhub/internal/ent"
	"github.com/looplj/axonhub/internal/ent/channel"
)

const maxConcurrentChannelModelDiscovery = 8

type ChannelModelCandidateChannel struct {
	ID     int            `json:"id"`
	Name   string         `json:"name"`
	Status channel.Status `json:"status"`
}

type ChannelModelCandidate struct {
	ModelID  string                          `json:"modelID"`
	Channels []*ChannelModelCandidateChannel `json:"channels"`
}

type ChannelModelDiscoveryFailure struct {
	ChannelID   int    `json:"channelID"`
	ChannelName string `json:"channelName"`
	Error       string `json:"error"`
}

type ChannelModelDiscoveryResult struct {
	Scanned    int                             `json:"scanned"`
	Succeeded  int                             `json:"succeeded"`
	Candidates []*ChannelModelCandidate        `json:"candidates"`
	Failures   []*ChannelModelDiscoveryFailure `json:"failures"`
}

type channelModelDiscoveryFetchResult struct {
	channel *ent.Channel
	models  []ModelIdentify
	err     string
}

type FetchAllUpstreamModelsResult struct {
	Scanned   int                             `json:"scanned"`
	Succeeded int                             `json:"succeeded"`
	Models    []string                        `json:"models"`
	Failures  []*ChannelModelDiscoveryFailure `json:"failures"`
}

// FetchAllUpstreamModels queries all enabled channels with automatic model
// synchronization enabled concurrently to fetch their full upstream model
// lists without any filters. Disabled, archived, and non-auto-sync channels are
// skipped so they neither slow the batch down nor add irrelevant models.
func (f *ModelFetcher) FetchAllUpstreamModels(ctx context.Context) (*FetchAllUpstreamModelsResult, error) {
	channels, err := f.channelService.entFromContext(ctx).Channel.Query().
		Where(
			channel.StatusEQ(channel.StatusEnabled),
			channel.AutoSyncSupportedModelsEQ(true),
		).
		All(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to query channels: %w", err)
	}

	fetchResults := make(chan channelModelDiscoveryFetchResult, len(channels))
	var group errgroup.Group
	group.SetLimit(maxConcurrentChannelModelDiscovery)

	for _, ch := range channels {
		ch := ch
		group.Go(func() error {
			channelCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()

			result, fetchErr := f.FetchModels(channelCtx, FetchModelsInput{
				ChannelType: ch.Type.String(),
				BaseURL:     ch.BaseURL,
				ChannelID:   &ch.ID,
			})
			if fetchErr != nil {
				fetchResults <- channelModelDiscoveryFetchResult{channel: ch, err: fetchErr.Error()}
				return nil
			}
			if result.Error != nil {
				fetchResults <- channelModelDiscoveryFetchResult{channel: ch, err: *result.Error}
				return nil
			}

			fetchResults <- channelModelDiscoveryFetchResult{channel: ch, models: result.Models}
			return nil
		})
	}

	_ = group.Wait()
	close(fetchResults)

	result := &FetchAllUpstreamModelsResult{Scanned: len(channels)}
	uniqueModels := make(map[string]struct{})

	for fetched := range fetchResults {
		if fetched.err != "" {
			result.Failures = append(result.Failures, &ChannelModelDiscoveryFailure{
				ChannelID:   fetched.channel.ID,
				ChannelName: fetched.channel.Name,
				Error:       fetched.err,
			})
			continue
		}

		result.Succeeded++
		for _, m := range fetched.models {
			trimmed := strings.TrimSpace(m.ID)
			if trimmed != "" {
				uniqueModels[trimmed] = struct{}{}
			}
		}
	}

	modelIDs := make([]string, 0, len(uniqueModels))
	for modelID := range uniqueModels {
		modelIDs = append(modelIDs, modelID)
	}
	sort.Slice(modelIDs, func(i, j int) bool {
		left := strings.ToLower(modelIDs[i])
		right := strings.ToLower(modelIDs[j])
		if left == right {
			return modelIDs[i] < modelIDs[j]
		}
		return left < right
	})
	result.Models = modelIDs

	sort.Slice(result.Failures, func(i, j int) bool {
		left := strings.ToLower(result.Failures[i].ChannelName)
		right := strings.ToLower(result.Failures[j].ChannelName)
		if left == right {
			return result.Failures[i].ChannelID < result.Failures[j].ChannelID
		}
		return left < right
	})

	return result, nil
}

// DiscoverChannelModelCandidates fetches upstream model lists for all channels
// and returns only matching model IDs that are not already configured.
func (f *ModelFetcher) DiscoverChannelModelCandidates(ctx context.Context, modelName string) (*ChannelModelDiscoveryResult, error) {
	queryTokens := tokenizeModelID(modelName)
	if len(queryTokens) == 0 {
		return nil, fmt.Errorf("model name is required")
	}

	channels, err := f.channelService.entFromContext(ctx).Channel.Query().All(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to query channels: %w", err)
	}

	fetchResults := make(chan channelModelDiscoveryFetchResult, len(channels))
	var group errgroup.Group
	group.SetLimit(maxConcurrentChannelModelDiscovery)

	for _, ch := range channels {
		ch := ch
		group.Go(func() error {
			result, fetchErr := f.FetchModels(ctx, FetchModelsInput{
				ChannelType: ch.Type.String(),
				BaseURL:     ch.BaseURL,
				ChannelID:   &ch.ID,
			})
			if fetchErr != nil {
				fetchResults <- channelModelDiscoveryFetchResult{channel: ch, err: fetchErr.Error()}
				return nil
			}
			if result.Error != nil {
				fetchResults <- channelModelDiscoveryFetchResult{channel: ch, err: *result.Error}
				return nil
			}

			fetchResults <- channelModelDiscoveryFetchResult{channel: ch, models: result.Models}
			return nil
		})
	}

	_ = group.Wait()
	close(fetchResults)

	result := &ChannelModelDiscoveryResult{Scanned: len(channels)}
	candidateChannels := make(map[string][]*ChannelModelCandidateChannel)

	for fetched := range fetchResults {
		if fetched.err != "" {
			result.Failures = append(result.Failures, &ChannelModelDiscoveryFailure{
				ChannelID:   fetched.channel.ID,
				ChannelName: fetched.channel.Name,
				Error:       fetched.err,
			})
			continue
		}

		result.Succeeded++
		existingModels := make(map[string]struct{}, len(fetched.channel.SupportedModels))
		for _, modelID := range fetched.channel.SupportedModels {
			existingModels[modelID] = struct{}{}
		}

		seenFetchedModels := make(map[string]struct{}, len(fetched.models))
		for _, model := range fetched.models {
			if _, seen := seenFetchedModels[model.ID]; seen {
				continue
			}
			seenFetchedModels[model.ID] = struct{}{}

			if _, exists := existingModels[model.ID]; exists || !modelTokensMatch(queryTokens, tokenizeModelID(model.ID)) {
				continue
			}

			candidateChannels[model.ID] = append(candidateChannels[model.ID], &ChannelModelCandidateChannel{
				ID:     fetched.channel.ID,
				Name:   fetched.channel.Name,
				Status: fetched.channel.Status,
			})
		}
	}

	modelIDs := make([]string, 0, len(candidateChannels))
	for modelID := range candidateChannels {
		modelIDs = append(modelIDs, modelID)
	}
	sort.Slice(modelIDs, func(i, j int) bool {
		left := strings.ToLower(modelIDs[i])
		right := strings.ToLower(modelIDs[j])
		if left == right {
			return modelIDs[i] < modelIDs[j]
		}
		return left < right
	})

	for _, modelID := range modelIDs {
		matchedChannels := candidateChannels[modelID]
		sort.Slice(matchedChannels, func(i, j int) bool {
			left := strings.ToLower(matchedChannels[i].Name)
			right := strings.ToLower(matchedChannels[j].Name)
			if left == right {
				return matchedChannels[i].ID < matchedChannels[j].ID
			}
			return left < right
		})
		result.Candidates = append(result.Candidates, &ChannelModelCandidate{
			ModelID:  modelID,
			Channels: matchedChannels,
		})
	}

	sort.Slice(result.Failures, func(i, j int) bool {
		left := strings.ToLower(result.Failures[i].ChannelName)
		right := strings.ToLower(result.Failures[j].ChannelName)
		if left == right {
			return result.Failures[i].ChannelID < result.Failures[j].ChannelID
		}
		return left < right
	})

	return result, nil
}

func tokenizeModelID(value string) []string {
	var (
		tokens  []string
		current []rune
		kind    int
	)

	flush := func() {
		if len(current) == 0 {
			return
		}
		tokens = append(tokens, strings.ToLower(string(current)))
		current = current[:0]
	}

	for _, r := range strings.TrimSpace(value) {
		nextKind := 0
		switch {
		case unicode.IsLetter(r):
			nextKind = 1
		case unicode.IsDigit(r):
			nextKind = 2
		default:
			flush()
			kind = 0
			continue
		}

		if kind != 0 && kind != nextKind {
			flush()
		}
		current = append(current, r)
		kind = nextKind
	}
	flush()

	return tokens
}

func modelTokensMatch(query, candidate []string) bool {
	if len(query) == 0 || len(candidate) == 0 {
		return false
	}
	return containsTokenSequence(candidate, query) || containsTokenSequence(query, candidate)
}

func containsTokenSequence(tokens, sequence []string) bool {
	if len(sequence) > len(tokens) {
		return false
	}
	for start := 0; start <= len(tokens)-len(sequence); start++ {
		matched := true
		for index := range sequence {
			if tokens[start+index] != sequence[index] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}
