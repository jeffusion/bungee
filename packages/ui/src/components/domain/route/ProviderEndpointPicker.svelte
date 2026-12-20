<script lang="ts">
  import { _ } from '$i18n';
  import { isLoading } from 'svelte-i18n';
  import { Input } from '$components/ui/input';
  import { NumberInput } from '$components/ui/number-input';
  import { Button } from '$components/ui/button';
  import { BCheckbox, SegmentedControl, StatusBadge } from '$components/industrial';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Search from 'lucide-svelte/icons/search';
  import X from 'lucide-svelte/icons/x';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import {
    listProviderEndpoints, providerManageHref,
    type EndpointProvider, type EndpointProviderItem,
  } from '$api/endpoint-providers';

  let {
    provider,
    existingRefs,
    items = $bindable<EndpointProviderItem[]>([]),
    selectedRefs = $bindable<string[]>([]),
    defaultWeight = $bindable(100),
    defaultPriority = $bindable(1),
  }: {
    provider: EndpointProvider;
    existingRefs: ReadonlySet<string>;
    items?: EndpointProviderItem[];
    selectedRefs?: string[];
    defaultWeight?: number;
    defaultPriority?: number;
  } = $props();

  let query = $state('');
  let badgeFilter = $state('all');
  let statusFilter = $state('all');
  let loading = $state(false);
  let failed = $state(false);
  let generation = 0;
  let lifetime = new AbortController();

  const providerIdentity = $derived(`${provider.plugin.name}/${provider.contribution.id}`);
  const manageHref = $derived(providerManageHref(provider));

  async function load() {
    const request = ++generation;
    lifetime.abort();
    lifetime = new AbortController();
    loading = true; failed = false;
    try {
      const result = await listProviderEndpoints(provider, lifetime.signal);
      if (request !== generation || lifetime.signal.aborted) return;
      items = result;
      // Drop selections that no longer exist.
      const refs = new Set(result.map(item => item.ref));
      selectedRefs = selectedRefs.filter(ref => refs.has(ref));
    } catch {
      if (request === generation && !lifetime.signal.aborted) { failed = true; items = []; }
    } finally {
      if (request === generation) loading = false;
    }
  }

  $effect(() => {
    void providerIdentity;
    query = ''; badgeFilter = 'all'; statusFilter = 'all'; selectedRefs = [];
    void load();
    return () => { generation++; lifetime.abort(); };
  });

  let badges = $derived([...new Set(items.map(item => item.badge).filter((badge): badge is string => !!badge))]);
  let badgeOptions = $derived($isLoading ? [] : [
    { value: 'all', label: $_('upstream.providerAll') },
    ...badges.map(badge => ({ value: badge, label: badge })),
  ]);
  let statusOptions = $derived($isLoading ? [] : [
    { value: 'all', label: $_('upstream.providerAll') },
    { value: 'available', label: $_('upstream.providerAvailableOnly') },
  ]);
  let selectedSet = $derived(new Set(selectedRefs));
  let filtered = $derived.by(() => {
    const needle = query.trim().toLowerCase();
    return items.filter(item => {
      if (statusFilter === 'available' && !item.available) return false;
      if (badgeFilter !== 'all' && item.badge !== badgeFilter) return false;
      if (!needle) return true;
      return [item.label, item.subtitle, item.badge, item.ref].some(value => value?.toLowerCase().includes(needle));
    });
  });
  let selectableCount = $derived(filtered.filter(item => item.available && !existingRefs.has(item.ref)).length);
  let selectedCount = $derived(selectedRefs.length);

  function toggle(item: EndpointProviderItem, checked: boolean) {
    if (!item.available || existingRefs.has(item.ref)) return;
    if (checked) {
      if (!selectedRefs.includes(item.ref)) selectedRefs = [...selectedRefs, item.ref];
    } else {
      selectedRefs = selectedRefs.filter(ref => ref !== item.ref);
    }
  }
  function selectAllAvailable() {
    const next = new Set(selectedRefs);
    for (const item of filtered) if (item.available && !existingRefs.has(item.ref)) next.add(item.ref);
    selectedRefs = [...next];
  }
  function clearSelection() { selectedRefs = []; }
  const providerStatusKeys: Record<string, string> = {
    active: 'upstream.providerStatus.active',
    disabled: 'upstream.providerStatus.disabled',
    reauth_required: 'upstream.providerStatus.reauth_required',
    unavailable: 'upstream.providerStatus.unavailable',
  };
  function statusText(item: EndpointProviderItem): string {
    if ($isLoading) return '';
    const status = item.status ?? (item.available ? 'active' : 'unavailable');
    return $_(providerStatusKeys[status] ?? 'upstream.providerStatus.unavailable');
  }
  function statusVariant(item: EndpointProviderItem): 'active' | 'standby' | 'muted' {
    if (!item.available) return item.status === 'reauth_required' ? 'standby' : 'muted';
    return 'muted';
  }
</script>

<div class="space-y-3" data-testid="provider-endpoint-picker">
  <div class="flex flex-wrap items-center gap-2">
    <div class="relative min-w-0 flex-[1_1_12rem]">
      <Search class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" aria-hidden="true" />
      <Input type="text" bind:value={query} placeholder={$_('upstream.providerSearch')} aria-label={$_('upstream.providerSearch')}
        class="pl-8 pr-8" size="sm" data-testid="provider-endpoint-search" />
      {#if query}
        <button type="button" class="absolute right-1 top-1/2 -translate-y-1/2 p-1 text-zinc-400 hover:text-zinc-200"
          aria-label={$_('common.clear')} title={$_('common.clear')} onclick={() => { query = ''; }}>
          <X class="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      {/if}
    </div>
    <Button variant="secondary" size="sm" pending={loading} onclick={() => void load()}
      aria-label={$_('upstream.providerRefresh')} data-testid="provider-endpoint-refresh">
      {#snippet icon()}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{$_('upstream.providerRefresh')}
    </Button>
    {#if manageHref}
      <a href={manageHref} class="inline-flex items-center gap-1 text-xs text-nexus-300 underline underline-offset-2 hover:text-nexus-200"
        data-testid="provider-endpoint-manage">
        <ExternalLink class="h-3.5 w-3.5" aria-hidden="true" />{$_('upstream.providerManage')}
      </a>
    {/if}
  </div>

  {#if $isLoading}
    <p class="text-sm text-zinc-400">{$_('upstream.providerLoading')}</p>
  {:else}
    <div class="flex flex-wrap items-center gap-2">
      {#if badges.length > 1}
        <SegmentedControl options={badgeOptions} bind:value={badgeFilter} size="sm" ariaLabel={$_('upstream.providerResource')} />
      {/if}
      <SegmentedControl options={statusOptions} bind:value={statusFilter} size="sm" ariaLabel={$_('upstream.providerResource')} />
    </div>
  {/if}

  {#if failed}
    <div role="alert" class="flex flex-wrap items-center gap-2 border-l-2 border-amber-500 bg-amber-500/5 px-3 py-2 text-sm text-amber-300" data-testid="provider-endpoint-error">
      <span class="flex-1">{$_('upstream.providerLoadFailed')}</span>
      <Button variant="ghost" size="sm" pending={loading} onclick={() => void load()}>{$_('common.refresh')}</Button>
    </div>
  {:else if loading && !items.length}
    <p role="status" class="text-sm text-zinc-400">{$_('upstream.providerLoading')}</p>
  {:else if !items.length}
    <div class="border border-dashed border-carbon-500 p-4 text-center" data-testid="provider-endpoint-empty">
      <span class="font-mono text-label uppercase tracking-command text-zinc-500">{$_('upstream.providerNoResources')}</span>
    </div>
  {:else}
    <div class="flex flex-wrap items-center justify-between gap-2">
      <span class="font-mono text-2xs uppercase tracking-command text-zinc-400" data-testid="provider-endpoint-selected-count">
        {$isLoading ? '' : $_('upstream.providerSelectedCount', { values: { count: selectedCount } })}
      </span>
      <div class="flex items-center gap-2">
        <Button variant="ghost" size="sm" disabled={selectableCount === 0} onclick={selectAllAvailable} data-testid="provider-endpoint-select-all">
          {$_('upstream.providerSelectAll')}
        </Button>
        <Button variant="ghost" size="sm" disabled={selectedCount === 0} onclick={clearSelection} data-testid="provider-endpoint-clear">
          {$_('upstream.providerClearSelection')}
        </Button>
      </div>
    </div>

    <div class="max-h-72 space-y-1.5 overflow-y-auto pr-1" data-testid="provider-endpoint-list">
      {#each filtered as item (item.ref)}
        {@const added = existingRefs.has(item.ref)}
        <div class="flex items-center justify-between gap-3 border border-carbon-600 bg-carbon-900 px-3 py-2"
          class:opacity-55={added || !item.available} data-testid="provider-endpoint-row" data-ref={item.ref}>
          <BCheckbox bind:checked={() => added || selectedSet.has(item.ref), (checked) => toggle(item, checked)}
            disabled={added || !item.available} label={item.label}
            description={[item.subtitle && item.subtitle !== item.label ? item.subtitle : undefined, item.ref].filter(Boolean).join(' · ')} class="min-w-0 flex-1" />
          <div class="flex shrink-0 items-center gap-1.5">
            {#if item.badge}
              <span class="border border-carbon-600 bg-carbon-950 px-1.5 py-0.5 font-mono text-2xs uppercase tracking-chiseled text-zinc-400">{item.badge}</span>
            {/if}
            {#if added}
              <StatusBadge variant="active">{$_('upstream.providerAdded')}</StatusBadge>
            {:else if !item.available}
              <span title={item.reason}><StatusBadge variant={statusVariant(item)}>{statusText(item)}</StatusBadge></span>
            {/if}
          </div>
        </div>
      {/each}
      {#if !filtered.length}
        <div class="border border-dashed border-carbon-500 p-4 text-center" data-testid="provider-endpoint-no-matches">
          <span class="font-mono text-label uppercase tracking-command text-zinc-500">{$_('common.noMatches')}</span>
        </div>
      {/if}
    </div>

    <div class="grid grid-cols-2 gap-3 border-t border-carbon-600 pt-3">
      <div class="space-y-1.5">
        <label class="nx-field-label" for="provider-endpoint-weight">{$_('upstream.providerDefaultWeight')}</label>
        <NumberInput id="provider-endpoint-weight" bind:value={defaultWeight} required emptyValue={100} min={1} max={Number.MAX_SAFE_INTEGER} size="sm"
          increaseLabel="+" decreaseLabel="−" invalidMessage={$_('serviceReferences.positiveInteger')}
          data-testid="provider-endpoint-weight" />
      </div>
      <div class="space-y-1.5">
        <label class="nx-field-label" for="provider-endpoint-priority">{$_('upstream.providerDefaultPriority')}</label>
        <NumberInput id="provider-endpoint-priority" bind:value={defaultPriority} required emptyValue={0} min={0} max={Number.MAX_SAFE_INTEGER} size="sm"
          increaseLabel="+" decreaseLabel="−" invalidMessage={$_('serviceReferences.positiveInteger')}
          data-testid="provider-endpoint-priority" />
      </div>
    </div>
  {/if}
</div>
