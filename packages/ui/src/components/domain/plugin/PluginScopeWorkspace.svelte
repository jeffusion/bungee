<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import RouteIcon from 'lucide-svelte/icons/route';
  import Search from 'lucide-svelte/icons/search';
  import Server from 'lucide-svelte/icons/server';
  import { _, isLoading } from '$i18n';
  import { BSelect, PanelCard, SegmentedControl, StatusDot } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import {
    filterScopeItems, groupScopeItems, hasMixedScopeKinds, isSelectedScopeHidden, shouldShowScopeFilters,
    type PluginScopeFilter, type PluginScopeFilterVisibility, type PluginScopeItem,
  } from './scope-workspace';

  type Label = 'title' | 'switchScope' | 'chooseScope' | 'search' | 'filterAria' | PluginScopeFilter
    | 'unsaved' | 'routesGroup' | 'servicesGroup' | 'routeKind' | 'serviceKind' | 'hiddenSelection' | 'noMatch' | 'resetFilters';
  type PluginScopeWorkspaceLabels = Record<Label, string>;

  let {
    items, selectedKey, onselect, disabled = false, title, tag, showFilters = 'auto', filterThreshold,
    labels, testId = 'plugin-scope-workspace', filterClass = '', railFooter, children,
  }: {
    items: readonly PluginScopeItem[];
    selectedKey: string;
    onselect: (key: string) => void | boolean | Promise<void | boolean>;
    disabled?: boolean;
    title?: string;
    tag?: string;
    showFilters?: PluginScopeFilterVisibility;
    filterThreshold?: number;
    labels?: Partial<PluginScopeWorkspaceLabels>;
    testId?: string;
    filterClass?: string;
    railFooter?: Snippet;
    children: Snippet;
  } = $props();

  const uid = $props.id();
  const t = (key: Label) => labels?.[key] ?? ($isLoading ? '' : $_(`plugins.scopeWorkspace.${key}`));
  const modes = ['all', 'configured', 'unconfigured'] as const;
  let search = $state('');
  let filter = $state<PluginScopeFilter>('all');
  let pickerValue = $state(untrack(() => selectedKey));
  let pending = $state(false);
  const configured = $derived(items.filter(item => item.configured).length);
  const resolvedTitle = $derived(title ?? t('title'));
  const resolvedTag = $derived(tag ?? `${configured} / ${items.length}`);
  const filtersVisible = $derived(shouldShowScopeFilters(items, showFilters, filterThreshold));
  const mixed = $derived(hasMixedScopeKinds(items));
  const visible = $derived(filtersVisible ? filterScopeItems(items, search, filter) : items);
  const groups = $derived(groupScopeItems(visible, mixed));
  const hidden = $derived(isSelectedScopeHidden(items, visible, selectedKey));
  const filterOptions = $derived(modes.map((value, index) => ({
    value, label: t(value), count: [items.length, configured, items.length - configured][index],
  })));
  const options = $derived(groupScopeItems(items, mixed).flatMap(group => group.items.map(item => ({
    value: item.key, label: `${mixed ? `[${t(item.kind === 'route' ? 'routeKind' : 'serviceKind')}] ` : ''}${item.label} · ${statusLabel(item)}`,
  }))));

  $effect(() => { pickerValue = selectedKey; });

  function statusLabel(item: PluginScopeItem) {
    return `${item.statusText ?? t(item.configured ? 'configured' : 'unconfigured')}${item.dirty ? ` · ${t('unsaved')}` : ''}`;
  }

  async function handleSelect(key: string | string[]) {
    if (disabled || pending || typeof key !== 'string' || key === selectedKey || !items.some(item => item.key === key)) {
      pickerValue = selectedKey;
      return;
    }
    pending = true;
    pickerValue = selectedKey;
    try {
      await onselect(key);
    } finally {
      pickerValue = selectedKey;
      pending = false;
    }
  }

  function resetFilters() {
    search = '';
    filter = 'all';
    document.getElementById(`${uid}-search`)?.focus();
  }
</script>

<div class="scope-workspace-grid" data-testid={testId}>
  <div class="min-w-0 lg:hidden">
    <PanelCard title={t('switchScope')} tag={resolvedTag} corners={false} variant="flat">
      <BSelect id={`${uid}-picker`} searchable ariaLabel={t('switchScope')} placeholder={t('chooseScope')}
        bind:value={pickerValue} {options} {disabled}
        searchLabels={{ search: t('search'), empty: t('noMatch') }} onchange={handleSelect} />
    </PanelCard>
  </div>

  <aside class="hidden min-w-0 lg:sticky lg:top-[calc(var(--app-header-height)+1.25rem)] lg:block" aria-label={resolvedTitle}>
    <PanelCard title={resolvedTitle} tag={resolvedTag} flush>
      {#if filtersVisible}
        <div class="space-y-2 border-b border-carbon-600 bg-carbon-900/50 p-3">
          <div class="relative">
            <Search class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" aria-hidden="true" />
            <Input id={`${uid}-search`} type="search" size="sm" class="pl-8" bind:value={search} aria-label={t('search')} placeholder={t('search')} />
          </div>
          <SegmentedControl size="sm" stretch class={filterClass} options={filterOptions} value={filter} ariaLabel={t('filterAria')}
            onchange={value => { if (value === 'all' || value === 'configured' || value === 'unconfigured') filter = value; }} />
          {#if hidden || !visible.length}
            <div class="space-y-1">
              <p role="status" class="text-sm text-zinc-400">{t(!visible.length ? 'noMatch' : 'hiddenSelection')}</p>
              <Button variant="ghost" size="sm" onclick={resetFilters}>{t('resetFilters')}</Button>
            </div>
          {/if}
        </div>
      {/if}
      <div class="max-h-[max(8rem,calc(100dvh-var(--app-header-height)-11rem))] overflow-y-auto" aria-busy={pending}>
        {#each groups as group (group.kind)}
          {@const groupLabel = group.kind === 'all' ? resolvedTitle : t(group.kind === 'route' ? 'routesGroup' : 'servicesGroup')}
          {#if group.kind !== 'all'}
            <div class="flex justify-between border-b border-carbon-600 bg-carbon-900 px-3 py-2">
              <span class="nx-label text-zinc-400">// {groupLabel}</span>
              <span class="font-mono text-2xs text-zinc-400">{group.items.length}</span>
            </div>
          {/if}
          <ul aria-label={groupLabel} class="divide-y divide-carbon-600">
            {#each group.items as item (item.key)}
              {@const active = item.key === selectedKey}
              <li>
                <button type="button" aria-pressed={active} {disabled} aria-disabled={pending || undefined}
                  onclick={() => handleSelect(item.key)} data-testid="scope-workspace-item"
                  class="scope-row flex min-h-11 w-full items-center gap-2 px-3 py-2.5 text-left text-zinc-300 hover:bg-carbon-700/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nexus-500 disabled:opacity-60"
                  class:is-active={active}>
                  <span class="scope-marker shrink-0" aria-hidden="true"></span>
                  {#if item.kind === 'route'}<RouteIcon class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  {:else}<Server class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{/if}
                  <span class="min-w-0 flex-1">
                    <span class="block truncate font-mono text-sm font-medium" title={item.label}>{item.label}</span>
                    {#if item.subtitle}<span class="block truncate text-label text-zinc-400" title={item.subtitle}>{item.subtitle}</span>{/if}
                  </span>
                  {#if item.meta}<span class="max-w-14 shrink-0 truncate border border-carbon-500 bg-carbon-950 px-1.5 py-0.5 font-mono text-2xs text-zinc-300" title={item.meta}>{item.meta}</span>{/if}
                  <span class="flex shrink-0 items-center" title={statusLabel(item)}>
                    <StatusDot status={item.dirty ? 'accent' : (item.statusTone ?? (item.configured ? 'ok' : 'idle'))} />
                    <span class="sr-only">{statusLabel(item)}</span>
                  </span>
                </button>
              </li>
            {/each}
          </ul>
        {/each}
      </div>
      {#if railFooter}
        <div class="border-t border-carbon-600 bg-carbon-900/50 px-3 py-2">{@render railFooter()}</div>
      {/if}
    </PanelCard>
  </aside>
  <div class="min-w-0">{@render children()}</div>
</div>

<style>
  .scope-workspace-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 16px;
    align-items: start;
  }
  @media (min-width: 1024px) {
    .scope-workspace-grid { grid-template-columns: 272px minmax(0, 1fr); }
  }
  .scope-marker { width: 5px; height: 8px; }
  .scope-row.is-active {
    @apply bg-nexus-500/[0.08] text-nexus-300;
  }
  .scope-row.is-active .scope-marker {
    height: 0;
    width: 0;
    border-block: 4px solid transparent;
    border-left: 5px solid var(--nx-accent);
  }
</style>
