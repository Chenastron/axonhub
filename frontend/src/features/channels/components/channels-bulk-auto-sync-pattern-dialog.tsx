import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Check, X, Loader2, Sparkles, Wand2, Eye, DownloadCloud, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useChannels } from '../context/channels-context';
import { useAllChannelSummarys, useFetchAllUpstreamModels, bulkSyncChannelModelsRequest, bulkUpdateAutoSyncPatternRequest } from '../data/channels';
import { useChannelSetting, useUpdateChannelSetting } from '@/features/system/data/system';
import { usePermissions } from '@/hooks/usePermissions';
import { isValidModelPattern, filterModelsByPattern } from '../utils/pattern';
import {
  categorizeModels,
  generateRegexFromSelection,
  type ModelCategory,
  type SelectionState,
} from '../utils/model-pattern-generator';

type BulkSyncFailure = {
  channelID: string;
  channelName: string;
  error: string;
};

export function ChannelsBulkAutoSyncPatternDialog() {
  const { t } = useTranslation();
  const { open, setOpen } = useChannels();
  const queryClient = useQueryClient();
  const updateChannelSetting = useUpdateChannelSetting();
  const { hasSystemScope } = usePermissions();
  const canReadSystemSettings = hasSystemScope('read_settings');
  const canWriteSystemSettings = hasSystemScope('write_settings');

  const isOpen = open === 'bulkAutoSyncPattern';

  // Read system level channel auto-sync settings from database
  const { data: systemSettings, isLoading: isLoadingSystemSettings } = useChannelSetting({
    enabled: isOpen && canReadSystemSettings,
  });

  // Fetch all channels summary to extract all supported models and count target channels.
  // Archived channels are included only for the first-use model catalog fallback.
  const { data: channelsSummary, isLoading: isLoadingSummary } = useAllChannelSummarys(undefined, {
    enabled: isOpen,
    includeArchived: true,
  });

  const allChannels = useMemo(() => {
    return channelsSummary?.edges.map((e) => e.node) ?? [];
  }, [channelsSummary]);

  // Only enabled channels are valid targets: archived/disabled channels must not
  // have their pattern updated or be synced in bulk.
  const enabledChannels = useMemo(() => {
    return allChannels.filter((ch) => ch.status === 'enabled');
  }, [allChannels]);

  // Target channels that have autoSyncSupportedModels enabled
  const autoSyncChannels = useMemo(() => {
    return enabledChannels.filter((ch) => ch.autoSyncSupportedModels);
  }, [enabledChannels]);

  // Models returned by the most recent successful fetch in this dialog session.
  // null means no fetch has been performed since the dialog was opened.
  const [lastFetchedModels, setLastFetchedModels] = useState<string[] | null>(null);
  const [isFetchingUpstream, setIsFetchingUpstream] = useState(false);
  const [fetchFailures, setFetchFailures] = useState<Array<{ channelID: string; channelName: string; error: string }>>([]);
  const [fetchSuccessCount, setFetchSuccessCount] = useState<number | null>(null);
  const [failuresOpen, setFailuresOpen] = useState(false);
  const fetchAllUpstreamMutation = useFetchAllUpstreamModels();

  // Load cached upstream models from system settings DB if available
  const dbCachedModels = useMemo(() => {
    return systemSettings?.autoSync?.cachedModels ?? [];
  }, [systemSettings]);

  // Local state
  const [pattern, setPattern] = useState<string>('');
  const [selection, setSelection] = useState<SelectionState>({
    excludeEnabled: false,
    excludeKeywords: '',
    categorySelections: {},
  });

  // A model is "detected" only when the latest fetch returned it. Before any
  // fetch in this session, fall back to the DB cache. With an empty DB there is
  // no detection set, so the user must fetch first.
  const detectedModels = useMemo(() => {
    if (lastFetchedModels !== null) {
      return new Set(lastFetchedModels);
    }
    return new Set(dbCachedModels);
  }, [lastFetchedModels, dbCachedModels]);

  // Only models detected by the latest fetch plus models currently checked in
  // the draft are displayed. Models that were neither checked nor detected
  // (stale catalog entries) are hidden entirely instead of being marked as
  // "not detected". Historically checked models stay visible (even if not
  // detected) so users can retain or deselect past selections.
  const allAvailableModels = useMemo(() => {
    const modelsSet = new Set<string>(detectedModels);

    // Also include any models currently selected in draft state
    for (const modelList of Object.values(selection.categorySelections)) {
      if (Array.isArray(modelList)) {
        for (const m of modelList) {
          if (m) modelsSet.add(m);
        }
      }
    }

    return Array.from(modelsSet).sort();
  }, [detectedModels, selection.categorySelections]);

  const categories = useMemo<ModelCategory[]>(() => {
    return categorizeModels(allAvailableModels);
  }, [allAvailableModels]);

  // Initialize once per dialog open, using only the database as the source.
  // The query may still be loading when the dialog opens, so wait for it
  // before seeding the form. Later refetches must not overwrite user edits.
  const initializedForOpenRef = useRef(false);

  useEffect(() => {
    if (!isOpen) {
      initializedForOpenRef.current = false;
      return;
    }
    if (initializedForOpenRef.current) return;
    if (canReadSystemSettings && isLoadingSystemSettings) return;

    const dbPattern = systemSettings?.autoSync?.modelPattern ?? '';
    const draft = systemSettings?.autoSync?.modelSelectionDraft;

    let initialSelection: SelectionState = {
      excludeEnabled: false,
      excludeKeywords: '',
      categorySelections: {},
    };

    if (draft) {
      try {
        const parsed = JSON.parse(draft);
        initialSelection = {
          excludeEnabled: parsed.excludeEnabled ?? parsed.excludeFingerprints ?? false,
          excludeKeywords: parsed.excludeKeywords ?? '',
          categorySelections: parsed.categorySelections ?? {},
        };
      } catch {
        // Ignore a malformed draft and start with an empty visual selection.
      }
    }

    setPattern(dbPattern);
    setSelection(initialSelection);

    // Reset all transient session state whenever the dialog is (re)opened.
    setLastFetchedModels(null);
    setFetchFailures([]);
    setFetchSuccessCount(null);
    setFailuresOpen(false);
    setSyncFailures([]);
    setIsFetchingUpstream(false);
    setActiveTab('visual');
    setSearchFilter('');
    setPreviewFilter('all');

    initializedForOpenRef.current = true;
  }, [isOpen, canReadSystemSettings, isLoadingSystemSettings, systemSettings]);

  const [activeTab, setActiveTab] = useState<'visual' | 'manual' | 'preview'>('visual');
  const [isApplying, setIsApplying] = useState(false);
  const [triggerSyncImmediately, setTriggerSyncImmediately] = useState(true);
  // True while the bulk model sync request (per-channel upstream fetches) is
  // running; the pattern update and sync are separate server requests now.
  const [isSyncing, setIsSyncing] = useState(false);
  // Per-channel sync failures from the last apply, shown in a collapsible list
  // (same pattern as the fetch-all-upstream failure list).
  const [syncFailures, setSyncFailures] = useState<BulkSyncFailure[]>([]);
  const [syncFailuresOpen, setSyncFailuresOpen] = useState(false);

  const [searchFilter, setSearchFilter] = useState('');
  const [previewFilter, setPreviewFilter] = useState<'all' | 'matched' | 'filtered'>('all');

  // Trigger live upstream fetch across all active channels using the server-side batch query
  const handleFetchAllUpstreamModels = async () => {
    if (isFetchingUpstream) return;
    setIsFetchingUpstream(true);
    setFetchFailures([]);
    setFetchSuccessCount(null);
    setFailuresOpen(false);

    try {
      const res = await fetchAllUpstreamMutation.mutateAsync();
      const discoveredModels = res.models ?? [];
      const failures = res.failures ?? [];

      setLastFetchedModels(discoveredModels);
      setFetchFailures(failures);
      setFetchSuccessCount(res.succeeded);

      if (failures.length > 0) {
        setFailuresOpen(true);
      }
      setIsFetchingUpstream(false);

      if (failures.length === 0) {
        toast.success(
          t('channels.bulkAutoSyncPattern.fetchAllUpstreamSuccess', {
            count: discoveredModels.length,
            succeeded: res.succeeded,
            total: res.scanned,
          })
        );
      } else {
        toast.info(
          t('channels.bulkAutoSyncPattern.fetchAllUpstreamPartial', {
            count: discoveredModels.length,
            fail: failures.length,
          })
        );
      }
    } catch (error: any) {
      setIsFetchingUpstream(false);
      toast.error(error?.message || t('common.errors.internalServerError'));
    }
  };

  const handleToggleVersion = (catKey: string, modelName: string) => {
    setSelection((prev) => {
      const current = prev.categorySelections[catKey] || [];
      const updated = current.includes(modelName) ? current.filter((m) => m !== modelName) : [...current, modelName];

      const newSelection: SelectionState = {
        ...prev,
        categorySelections: {
          ...prev.categorySelections,
          [catKey]: updated,
        },
      };

      // Compute next available models pool: detected models plus current draft selection
      const nextModelsSet = new Set<string>(detectedModels);
      for (const mList of Object.values(newSelection.categorySelections)) {
        if (Array.isArray(mList)) {
          for (const m of mList) {
            if (m) nextModelsSet.add(m);
          }
        }
      }
      const nextCategories = categorizeModels(Array.from(nextModelsSet));
      const generated = generateRegexFromSelection(newSelection, nextCategories);
      if (generated) {
        setPattern(generated);
      }
      return newSelection;
    });
  };

  const handleToggleCategoryAll = (cat: ModelCategory) => {
    setSelection((prev) => {
      const current = prev.categorySelections[cat.key] || [];
      const allModelNames = cat.models;
      const isAllSelected = current.length === allModelNames.length;

      const updated = isAllSelected ? [] : allModelNames;
      const newSelection: SelectionState = {
        ...prev,
        categorySelections: {
          ...prev.categorySelections,
          [cat.key]: updated,
        },
      };

      // Compute next available models pool: detected models plus current draft selection
      const nextModelsSet = new Set<string>(detectedModels);
      for (const mList of Object.values(newSelection.categorySelections)) {
        if (Array.isArray(mList)) {
          for (const m of mList) {
            if (m) nextModelsSet.add(m);
          }
        }
      }
      const nextCategories = categorizeModels(Array.from(nextModelsSet));
      const generated = generateRegexFromSelection(newSelection, nextCategories);
      if (generated) {
        setPattern(generated);
      }
      return newSelection;
    });
  };

  const handleExcludeEnabledChange = (checked: boolean) => {
    setSelection((prev) => {
      const newSelection: SelectionState = {
        ...prev,
        excludeEnabled: checked,
      };
      const generated = generateRegexFromSelection(newSelection, categories);
      if (generated) {
        setPattern(generated);
      }
      return newSelection;
    });
  };

  const handleExcludeKeywordsChange = (keywords: string) => {
    setSelection((prev) => {
      const newSelection: SelectionState = {
        ...prev,
        excludeKeywords: keywords,
      };
      const generated = generateRegexFromSelection(newSelection, categories);
      if (generated) {
        setPattern(generated);
      }
      return newSelection;
    });
  };

  const handlePatternChange = (newPattern: string) => {
    setPattern(newPattern);
  };

  const isPatternValid = useMemo(() => {
    return isValidModelPattern(pattern);
  }, [pattern]);

  // Preview filtered models
  const matchedModelsSet = useMemo(() => {
    if (!pattern || !isPatternValid) return new Set<string>();
    const matched = filterModelsByPattern(allAvailableModels, pattern);
    return new Set(matched);
  }, [allAvailableModels, pattern, isPatternValid]);

  const matchedCount = matchedModelsSet.size;
  const filteredCount = allAvailableModels.length - matchedCount;

  const previewModels = useMemo(() => {
    return allAvailableModels.filter((m) => {
      const isMatched = matchedModelsSet.has(m);
      if (previewFilter === 'matched') return isMatched;
      if (previewFilter === 'filtered') return !isMatched;
      return true;
    });
  }, [allAvailableModels, matchedModelsSet, previewFilter]);

  const filteredCategories = useMemo(() => {
    if (!searchFilter.trim()) return categories;
    const lower = searchFilter.toLowerCase();
    return categories.filter((c) => c.name.toLowerCase().includes(lower) || c.key.toLowerCase().includes(lower));
  }, [categories, searchFilter]);

  const handleApplyToChannels = async () => {
    if (!isPatternValid) {
      toast.error(t('channels.dialogs.fields.autoSyncModelPattern.invalid'));
      return;
    }

    if (autoSyncChannels.length === 0) {
      toast.info(t('channels.bulkAutoSyncPattern.noTargetChannels'));
      return;
    }

    setIsApplying(true);
    setSyncFailures([]);
    setSyncFailuresOpen(false);
    let failCount = 0;

    // Persist the DB catalog as: models detected by the latest fetch plus models
    // currently checked. Historically checked models are always retained until
    // deselected; stale entries that were never checked and are no longer
    // detected get pruned from the database here.
    const checkedModels = new Set<string>();
    for (const modelList of Object.values(selection.categorySelections)) {
      if (Array.isArray(modelList)) {
        for (const m of modelList) {
          if (m) checkedModels.add(m);
        }
      }
    }
    const detectedForCache = lastFetchedModels !== null ? lastFetchedModels : dbCachedModels;
    const cachedModels = Array.from(new Set([...detectedForCache, ...checkedModels]));

    // 1. Persist the global pattern, selection draft, and the pruned model catalog into system settings DB
    if (canWriteSystemSettings) {
      try {
        await updateChannelSetting.mutateAsync({
          autoSync: {
            frequency: systemSettings?.autoSync?.frequency ?? 'ONE_HOUR',
            modelPattern: pattern,
            modelSelectionDraft: JSON.stringify(selection),
            cachedModels,
          },
        });
      } catch {
        // ignore system setting write failure if any
      }
    }

    // 2. Persist the regex pattern into all auto-sync channels in ONE request.
    // The server-side bulk mutation updates every channel in a single
    // transaction and publishes one cache refresh, instead of one request,
    // transaction and refresh per channel.
    let updatedChannelIDs = new Set<string>();
    try {
      const updatedIDs = await bulkUpdateAutoSyncPatternRequest(
        autoSyncChannels.map((channel) => channel.id),
        pattern
      );
      updatedChannelIDs = new Set(updatedIDs);
    } catch {
      // The whole batch failed (e.g. network or server validation error);
      // no channel gets the new pattern.
    }

    const updatedChannels: typeof autoSyncChannels = [];
    for (const channel of autoSyncChannels) {
      if (updatedChannelIDs.has(channel.id)) {
        updatedChannels.push(channel);
      } else {
        failCount++;
      }
    }

    // 3. If triggerSyncImmediately is checked, sync all successfully updated
    // channels in one request: the server fans out the upstream model fetches
    // concurrently (same pattern as fetchAllUpstream) and reports per-channel
    // outcomes.
    let syncSuccessCount = 0;
    let syncFailCount = 0;
    let didSync = false;
    if (triggerSyncImmediately && updatedChannels.length > 0) {
      didSync = true;
      setIsSyncing(true);
      try {
        const outcomes = await bulkSyncChannelModelsRequest({
          ids: updatedChannels.map((channel) => channel.id),
          pattern,
        });
        const failures: BulkSyncFailure[] = [];
        for (const outcome of outcomes) {
          if (outcome.success) {
            syncSuccessCount++;
          } else {
            syncFailCount++;
            failures.push({
              channelID: outcome.channelID,
              channelName: outcome.channelName,
              error: outcome.error || t('common.errors.internalServerError'),
            });
          }
        }
        if (failures.length > 0) {
          setSyncFailures(failures);
          setSyncFailuresOpen(true);
        }
      } catch {
        // The whole batch request failed; no per-channel detail is available.
        syncFailCount = updatedChannels.length;
        setSyncFailures(
          updatedChannels.map((channel) => ({
            channelID: channel.id,
            channelName: channel.name,
            error: t('common.errors.internalServerError'),
          }))
        );
        setSyncFailuresOpen(true);
      }
      setIsSyncing(false);
    }

    setIsApplying(false);
    // One invalidation for the whole batch instead of one per channel.
    queryClient.invalidateQueries({ queryKey: ['channels'] });

    const total = autoSyncChannels.length;
    const updatedCount = updatedChannels.length;

    if (failCount === 0 && syncFailCount === 0) {
      toast.success(
        didSync
          ? t('channels.bulkAutoSyncPattern.successWithSync', { count: syncSuccessCount })
          : t('channels.bulkAutoSyncPattern.success', { count: updatedCount })
      );
      setOpen(null);
      return;
    }

    if (!didSync) {
      toast.warning(t('channels.bulkAutoSyncPattern.partialSuccess', { success: updatedCount, fail: failCount }));
    } else if (failCount > 0) {
      toast.warning(
        t('channels.bulkAutoSyncPattern.partialUpdateAndSync', {
          updated: updatedCount,
          total,
          updateFail: failCount,
          synced: syncSuccessCount,
          syncFail: syncFailCount,
        })
      );
    } else {
      toast.warning(
        t('channels.bulkAutoSyncPattern.partialSync', {
          updated: updatedCount,
          total,
          synced: syncSuccessCount,
          syncFail: syncFailCount,
        })
      );
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={(openState) => (isApplying ? null : setOpen(openState ? 'bulkAutoSyncPattern' : null))}>
      <DialogContent className='flex h-[88vh] max-h-[850px] flex-col sm:max-w-3xl'>
        <DialogHeader className='shrink-0'>
          <DialogTitle className='flex items-center gap-2'>
            <Wand2 className='h-5 w-5 text-primary' />
            {t('channels.bulkAutoSyncPattern.title')}
          </DialogTitle>
          <DialogDescription>
            {t('channels.bulkAutoSyncPattern.description', {
              channelCount: autoSyncChannels.length,
              totalChannels: allChannels.length,
              modelCount: allAvailableModels.length,
            })}
          </DialogDescription>
        </DialogHeader>

        <div className='flex min-h-0 flex-1 flex-col gap-3 py-1'>
          <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as any)} className='flex min-h-0 flex-1 flex-col'>
            <div className='flex shrink-0 items-center justify-between border-b pb-2'>
              <TabsList>
                <TabsTrigger value='visual' className='gap-1.5'>
                  <Sparkles className='h-3.5 w-3.5' />
                  {t('channels.bulkAutoSyncPattern.tabs.visual')}
                </TabsTrigger>
                <TabsTrigger value='preview' className='gap-1.5'>
                  <Eye className='h-3.5 w-3.5' />
                  {t('channels.bulkAutoSyncPattern.tabs.preview')} ({matchedCount}/{allAvailableModels.length})
                </TabsTrigger>
                <TabsTrigger value='manual'>
                  {t('channels.bulkAutoSyncPattern.tabs.manual')}
                </TabsTrigger>
              </TabsList>

              <Button
                variant='outline'
                size='sm'
                className='h-8 gap-1.5 text-xs'
                onClick={handleFetchAllUpstreamModels}
                disabled={isLoadingSummary || isFetchingUpstream || autoSyncChannels.length === 0}
              >
                {isFetchingUpstream ? (
                  <>
                    <Loader2 className='h-3.5 w-3.5 animate-spin' />
                    {t('channels.bulkAutoSyncPattern.fetchingAllUpstream')}
                  </>
                ) : (
                  <>
                    <DownloadCloud className='h-3.5 w-3.5' />
                    {t('channels.bulkAutoSyncPattern.fetchAllUpstream')}
                  </>
                )}
              </Button>
            </div>

            {/* Visual Builder Tab */}
            <TabsContent value='visual' className='mt-2 flex min-h-0 flex-1 flex-col gap-3'>
              <div className='flex shrink-0 flex-wrap items-center justify-between gap-2 px-1'>
                <div className='flex flex-1 items-center space-x-2 min-w-[280px]'>
                  <Checkbox
                    id='exclude-keywords-checkbox'
                    checked={selection.excludeEnabled}
                    onCheckedChange={(checked) => handleExcludeEnabledChange(Boolean(checked))}
                  />
                  <Label htmlFor='exclude-keywords-checkbox' className='text-xs font-medium cursor-pointer shrink-0'>
                    {t('channels.bulkAutoSyncPattern.excludeKeywordsLabel')}:
                  </Label>
                  <Input
                    placeholder={t('channels.bulkAutoSyncPattern.excludeKeywordsPlaceholder')}
                    value={selection.excludeKeywords}
                    onChange={(e) => handleExcludeKeywordsChange(e.target.value)}
                    disabled={!selection.excludeEnabled}
                    className='h-7 flex-1 text-xs font-mono'
                  />
                </div>
                <Input
                  placeholder={t('search.placeholder')}
                  value={searchFilter}
                  onChange={(e) => setSearchFilter(e.target.value)}
                  className='h-7 w-36 text-xs shrink-0'
                />
              </div>

              {fetchSuccessCount !== null && fetchFailures.length === 0 && (
                <div className='flex shrink-0 items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-700 dark:text-emerald-400'>
                  <Check className='h-4 w-4 shrink-0' />
                  <span>
                    {t('channels.bulkAutoSyncPattern.allSucceededBanner', {
                      succeeded: fetchSuccessCount,
                    })}
                  </span>
                </div>
              )}

              {fetchFailures.length > 0 && (
                <Collapsible
                  open={failuresOpen}
                  onOpenChange={setFailuresOpen}
                  className='shrink-0 rounded-md border border-destructive/30 bg-destructive/5'
                >
                  <CollapsibleTrigger asChild>
                    <Button
                      type='button'
                      variant='ghost'
                      className='h-auto w-full justify-between gap-2 px-3 py-1.5 text-destructive hover:bg-destructive/10'
                    >
                      <span className='flex min-w-0 items-center gap-1.5 text-xs font-medium'>
                        <AlertCircle className='h-3.5 w-3.5 shrink-0' />
                        {t('channels.bulkAutoSyncPattern.failureCount', { count: fetchFailures.length })}
                      </span>
                      <ChevronDown
                        className={`h-3.5 w-3.5 shrink-0 transition-transform ${failuresOpen ? 'rotate-180' : ''}`}
                      />
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <div className='max-h-28 space-y-1.5 overflow-y-auto border-t border-destructive/20 px-3 py-2'>
                      {fetchFailures.map((failure) => (
                        <div key={failure.channelID} className='text-[11px] leading-tight'>
                          <div className='font-semibold text-foreground'>{failure.channelName}</div>
                          <div className='text-muted-foreground break-all'>{failure.error}</div>
                        </div>
                      ))}
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              )}

              <div className='min-h-0 flex-1 overflow-y-auto rounded-md border p-3'>
                {isLoadingSummary ? (
                  <div className='flex h-40 items-center justify-center text-muted-foreground text-xs'>
                    <Loader2 className='mr-2 h-4 w-4 animate-spin' />
                    {t('common.loading')}
                  </div>
                ) : allAvailableModels.length === 0 ? (
                  <div className='flex h-40 flex-col items-center justify-center gap-3 px-4 text-center'>
                    <DownloadCloud className='h-8 w-8 text-muted-foreground/50' />
                    <p className='max-w-md text-xs text-muted-foreground'>
                      {t('channels.bulkAutoSyncPattern.emptyCatalogPrompt')}
                    </p>
                    <Button
                      type='button'
                      variant='outline'
                      size='sm'
                      className='h-8 gap-1.5 text-xs'
                      onClick={handleFetchAllUpstreamModels}
                      disabled={isFetchingUpstream || autoSyncChannels.length === 0}
                    >
                      {isFetchingUpstream ? (
                        <>
                          <Loader2 className='h-3.5 w-3.5 animate-spin' />
                          {t('channels.bulkAutoSyncPattern.fetchingAllUpstream')}
                        </>
                      ) : (
                        <>
                          <DownloadCloud className='h-3.5 w-3.5' />
                          {t('channels.bulkAutoSyncPattern.fetchAllUpstream')}
                        </>
                      )}
                    </Button>
                  </div>
                ) : filteredCategories.length === 0 ? (
                  <div className='flex h-40 items-center justify-center text-muted-foreground text-xs'>
                    {t('common.noData')}
                  </div>
                ) : (
                  <div className='space-y-4'>
                    {filteredCategories.map((cat) => {
                      const selectedModels = selection.categorySelections[cat.key] || [];
                      const isAll = selectedModels.length === cat.models.length;
                      const isSome = selectedModels.length > 0 && !isAll;

                      return (
                        <div key={cat.key} className='rounded-lg border bg-card p-3 shadow-xs'>
                          <div className='flex items-center justify-between border-b pb-2 mb-2'>
                            <div className='flex items-center space-x-2'>
                              <Checkbox
                                id={`cat-${cat.key}`}
                                checked={isAll ? true : isSome ? 'indeterminate' : false}
                                onCheckedChange={() => handleToggleCategoryAll(cat)}
                              />
                              <Label htmlFor={`cat-${cat.key}`} className='font-semibold text-sm cursor-pointer'>
                                {cat.name}
                              </Label>
                              <Badge variant='secondary' className='text-[10px] h-4 px-1'>
                                {cat.models.length}
                              </Badge>
                            </div>
                            <span className='text-[11px] text-muted-foreground'>
                              {selectedModels.length}/{cat.models.length} {t('channels.bulkAutoSyncPattern.modelsSelected')}
                            </span>
                          </div>

                          <div className='flex flex-wrap gap-2 pt-1'>
                            {cat.models.map((modelName) => {
                              const isChecked = selectedModels.includes(modelName);
                              const isDetected = detectedModels.has(modelName);

                              return (
                                <button
                                  type='button'
                                  key={modelName}
                                  onClick={() => handleToggleVersion(cat.key, modelName)}
                                  className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-mono transition-colors ${
                                    isChecked
                                      ? isDetected
                                        ? 'border-primary/50 bg-primary/10 text-primary font-medium dark:bg-primary/20'
                                        : 'border-amber-500/60 border-dashed bg-amber-500/10 text-amber-700 dark:text-amber-400 font-medium'
                                      : 'border-muted hover:bg-muted/50 text-muted-foreground'
                                  }`}
                                >
                                  <span>{modelName}</span>
                                  {!isDetected && (
                                    <Badge
                                      variant='outline'
                                      className='text-[9px] px-1 py-0 h-3.5 border-amber-500/40 text-amber-600 dark:text-amber-400 font-sans'
                                    >
                                      {t('channels.bulkAutoSyncPattern.notDetectedBadge')}
                                    </Badge>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </TabsContent>

            {/* Preview Tab */}
            <TabsContent value='preview' className='mt-2 flex min-h-0 flex-1 flex-col gap-2.5'>
              <div className='flex shrink-0 items-center justify-between gap-2 px-1'>
                <span className='text-xs text-muted-foreground'>
                  {t('channels.bulkAutoSyncPattern.previewMatchedStats', {
                    matched: matchedCount,
                    total: allAvailableModels.length,
                  })}
                </span>
                <div className='flex items-center gap-1'>
                  <Button
                    type='button'
                    variant={previewFilter === 'all' ? 'secondary' : 'ghost'}
                    size='sm'
                    className='h-7 text-xs px-2'
                    onClick={() => setPreviewFilter('all')}
                  >
                    {t('channels.bulkAutoSyncPattern.previewFilterAll', { count: allAvailableModels.length })}
                  </Button>
                  <Button
                    type='button'
                    variant={previewFilter === 'matched' ? 'secondary' : 'ghost'}
                    size='sm'
                    className='h-7 text-xs px-2 text-emerald-600 dark:text-emerald-400'
                    onClick={() => setPreviewFilter('matched')}
                  >
                    {t('channels.bulkAutoSyncPattern.previewFilterMatched', { count: matchedCount })}
                  </Button>
                  <Button
                    type='button'
                    variant={previewFilter === 'filtered' ? 'secondary' : 'ghost'}
                    size='sm'
                    className='h-7 text-xs px-2 text-muted-foreground'
                    onClick={() => setPreviewFilter('filtered')}
                  >
                    {t('channels.bulkAutoSyncPattern.previewFilterFiltered', { count: filteredCount })}
                  </Button>
                </div>
              </div>

              <div className='min-h-0 flex-1 overflow-y-auto rounded-md border p-3 font-mono text-xs'>
                <div className='grid grid-cols-1 sm:grid-cols-2 gap-1.5'>
                  {previewModels.map((m) => {
                    const isMatched = matchedModelsSet.has(m);
                    const isFilteredView = previewFilter === 'filtered';
                    return (
                      <div
                        key={m}
                        className={`flex items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-[11px] border transition-colors ${
                          isMatched
                            ? 'bg-emerald-50/50 border-emerald-200/60 text-foreground dark:bg-emerald-950/20 dark:border-emerald-800/40'
                            : isFilteredView
                              ? 'bg-rose-50/40 border-rose-200/50 text-foreground dark:bg-rose-950/20 dark:border-rose-900/40'
                              : 'bg-muted/30 border-muted text-muted-foreground/60 line-through opacity-70'
                        }`}
                      >
                        <div className='flex items-center gap-1.5 truncate'>
                          {isMatched ? (
                            <Check className='h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0' />
                          ) : (
                            <X className={`h-3.5 w-3.5 shrink-0 ${isFilteredView ? 'text-rose-500' : 'text-muted-foreground/60'}`} />
                          )}
                          <span className='truncate'>{m}</span>
                        </div>
                        <Badge
                          variant='outline'
                          className={`shrink-0 text-[9px] px-1 py-0 h-4 border-0 font-sans ${
                            isMatched
                              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300'
                              : isFilteredView
                                ? 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300'
                                : 'bg-muted text-muted-foreground'
                          }`}
                        >
                          {isMatched
                            ? t('channels.bulkAutoSyncPattern.badgeRetained')
                            : t('channels.bulkAutoSyncPattern.badgeFiltered')}
                        </Badge>
                      </div>
                    );
                  })}
                  {previewModels.length === 0 && (
                    <div className='col-span-2 text-center text-muted-foreground py-8'>
                      {t('channels.bulkAutoSyncPattern.noMatchedModels')}
                    </div>
                  )}
                </div>
              </div>
            </TabsContent>

            {/* Manual Expression Tab */}
            <TabsContent value='manual' className='mt-2 flex flex-1 flex-col gap-3'>
              <div className='space-y-1.5'>
                <Label htmlFor='manual-regex-input' className='text-xs font-medium'>
                  {t('channels.dialogs.fields.autoSyncModelPattern.label')}
                </Label>
                <Input
                  id='manual-regex-input'
                  value={pattern}
                  onChange={(e) => handlePatternChange(e.target.value)}
                  placeholder='(?i).*(claude|gpt|glm-5\.[3-9]).*'
                  className='font-mono text-xs'
                />
                {!isPatternValid && (
                  <p className='text-[11px] text-destructive flex items-center gap-1'>
                    <AlertCircle className='h-3 w-3' />
                    {t('channels.dialogs.fields.autoSyncModelPattern.invalid')}
                  </p>
                )}
                <p className='text-[11px] text-muted-foreground'>
                  {t('channels.dialogs.fields.autoSyncModelPattern.description')}
                </p>
              </div>
            </TabsContent>
          </Tabs>

          {/* Current Regex Bar */}
          <div className='shrink-0 rounded-lg bg-muted/50 p-2.5 border'>
            <div className='flex items-center justify-between text-xs mb-1'>
              <span className='font-medium text-muted-foreground'>{t('channels.bulkAutoSyncPattern.currentPattern')}:</span>
              <span className='text-[11px] text-muted-foreground font-mono'>
                {matchedCount} {t('channels.bulkAutoSyncPattern.matched')}
              </span>
            </div>
            <Input
              value={pattern}
              onChange={(e) => handlePatternChange(e.target.value)}
              className='font-mono text-xs bg-background h-8'
            />
          </div>

          {syncFailures.length > 0 && (
            <Collapsible
              open={syncFailuresOpen}
              onOpenChange={setSyncFailuresOpen}
              className='shrink-0 rounded-md border border-destructive/30 bg-destructive/5'
            >
              <CollapsibleTrigger asChild>
                <Button
                  type='button'
                  variant='ghost'
                  className='h-auto w-full justify-between gap-2 px-3 py-1.5 text-destructive hover:bg-destructive/10'
                >
                  <span className='flex min-w-0 items-center gap-1.5 text-xs font-medium'>
                    <AlertCircle className='h-3.5 w-3.5 shrink-0' />
                    {t('channels.bulkAutoSyncPattern.syncFailureCount', { count: syncFailures.length })}
                  </span>
                  <ChevronDown
                    className={`h-3.5 w-3.5 shrink-0 transition-transform ${syncFailuresOpen ? 'rotate-180' : ''}`}
                  />
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className='max-h-28 space-y-1.5 overflow-y-auto border-t border-destructive/20 px-3 py-2'>
                  {syncFailures.map((failure) => (
                    <div key={failure.channelID} className='text-[11px] leading-tight'>
                      <div className='font-semibold text-foreground'>{failure.channelName}</div>
                      <div className='text-muted-foreground break-all'>{failure.error}</div>
                    </div>
                  ))}
                </div>
              </CollapsibleContent>
            </Collapsible>
          )}
        </div>

        <DialogFooter className='shrink-0 flex-col sm:flex-row sm:items-center sm:justify-between gap-3'>
          <div className='flex flex-col gap-1'>
            <div className='flex items-center space-x-2'>
              <Checkbox
                id='trigger-sync-immediately'
                checked={triggerSyncImmediately}
                onCheckedChange={(checked) => setTriggerSyncImmediately(Boolean(checked))}
                disabled={isApplying}
              />
              <Label htmlFor='trigger-sync-immediately' className='text-xs font-normal text-muted-foreground cursor-pointer select-none'>
                {t('channels.bulkAutoSyncPattern.triggerSyncLabel')}
              </Label>
            </div>
          </div>

          <div className='flex items-center justify-end gap-2'>
            <Button variant='outline' onClick={() => setOpen(null)} disabled={isApplying}>
              {t('common.buttons.cancel')}
            </Button>
            <Button
              onClick={handleApplyToChannels}
              disabled={isApplying || !isPatternValid || autoSyncChannels.length === 0}
              className='gap-1.5'
            >
              {isApplying ? (
                <>
                  <Loader2 className='h-4 w-4 animate-spin' />
                  {isSyncing
                    ? t('channels.bulkAutoSyncPattern.syncing')
                    : t('common.buttons.saving')}
                </>
              ) : (
                <>
                  <Wand2 className='h-4 w-4' />
                  {t('channels.bulkAutoSyncPattern.applyButton', { count: autoSyncChannels.length })}
                </>
              )}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
