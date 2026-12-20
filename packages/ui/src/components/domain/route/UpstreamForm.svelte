<script lang="ts">
  import type { Upstream } from '$api/routes';
  import { onMount } from 'svelte';
  import { isLoading } from 'svelte-i18n';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import DirectionalModificationEditor from './DirectionalModificationEditor.svelte';
  import PluginEditor from '$components/domain/plugin/PluginEditor.svelte';
  import {
    listProviderEndpoints, providerManageHref, resolveProviderEndpoint,
    type EndpointProvider, type EndpointProviderIndex, type EndpointProviderItem,
  } from '$api/endpoint-providers';
  import { getPluginText } from '$utils/plugin-i18n';
  import { _ } from '$i18n';
  import { Input } from '$components/ui/input';
  import { BCheckbox, BSelect, IconButton, StatusBadge } from '$components/industrial';

  let {
    upstream = $bindable(), index, onRemove, onDuplicate, showHeader = true, isService = false,
    providers = [], providerIndex,
  }: {
    upstream: Upstream; index: number; onRemove: () => void; onDuplicate: () => void; showHeader?: boolean; isService?: boolean;
    providers?: readonly EndpointProvider[]; providerIndex?: EndpointProviderIndex;
  } = $props();

  // Initialize defaults once on mount, not reactively
  // (reactive read+write on same object causes effect_update_depth_exceeded)
  onMount(() => {
    if (upstream && !upstream.plugins && !upstream.provider) upstream.plugins = [];
  });

  // ---- Provider-bound endpoint -------------------------------------------------------
  const providerRef = $derived(upstream?.provider);
  const provider = $derived(providerRef === undefined ? undefined
    : providers.find(item => item.plugin.name === providerRef.plugin && item.contribution.id === providerRef.provider));
  let providerItems = $state.raw<EndpointProviderItem[]>([]);
  let providerItemsState = $state<'loading' | 'ready' | 'failed'>('loading');
  let providerItemsGeneration = 0;
  // The freshly loaded list is authoritative once ready; the page-level index only covers the in-flight window.
  const resolvedItem = $derived.by<EndpointProviderItem | undefined>(() => {
    if (providerRef === undefined) return undefined;
    if (providerItemsState === 'ready') return providerItems.find(item => item.ref === providerRef.ref);
    return resolveProviderEndpoint(providerRef, providerIndex)?.item;
  });
  const manageHref = $derived(provider === undefined ? null : providerManageHref(provider));
  const pluginDisplayName = $derived($isLoading || providerRef === undefined ? ''
    : provider?.plugin.metadata?.name
      ? getPluginText(provider.plugin.metadata.name, provider.plugin.name, $_)
      : (provider?.plugin.name ?? providerRef.plugin));
  const resourceSubtitle = $derived(resolvedItem?.subtitle && resolvedItem.subtitle !== resolvedItem.label ? resolvedItem.subtitle : '');
  const providerDisabled = $derived(provider !== undefined && !provider.plugin.enabled);
  const providerMissing = $derived(providerRef !== undefined && provider === undefined);
  const providerItemsFailed = $derived(providerItemsState === 'failed');
  const resourceMissing = $derived(providerRef !== undefined && providerItemsState === 'ready' && resolvedItem === undefined);
  const resourceUnavailable = $derived(resolvedItem !== undefined && !resolvedItem.available);

  async function loadProviderItems() {
    const current = provider, ref = providerRef, request = ++providerItemsGeneration;
    if (current === undefined || ref === undefined) return;
    providerItemsState = 'loading';
    try {
      const items = await listProviderEndpoints(current);
      if (request !== providerItemsGeneration) return;
      providerItems = items; providerItemsState = 'ready';
    } catch {
      if (request === providerItemsGeneration) { providerItems = []; providerItemsState = 'failed'; }
    }
  }
  $effect(() => {
    // Refresh when a different provider binding is opened or the provider's own list may have changed.
    void providerRef?.plugin; void providerRef?.provider; void providerRef?.ref; void providerRef?.profile;
    if (!provider || providerDisabled) { providerItems = []; providerItemsState = 'ready'; return; }
    void loadProviderItems();
    return () => { providerItemsGeneration++; };
  });

  // BSelect owns its bindable value; mirror the bound ref so it stays a plain state write.
  let resourceChoice = $state('');
  $effect(() => { resourceChoice = providerRef?.ref ?? ''; });
  const resourceOptions = $derived($isLoading ? [] : [
    ...(resourceMissing && providerRef ? [{ value: providerRef.ref, label: `${providerRef.ref} · ${$_('upstream.providerUnresolved')}`, disabled: true }] : []),
    ...providerItems.map(item => ({
      value: item.ref,
      label: `${item.label}${item.badge ? ` · ${item.badge}` : ''}${item.available ? '' : ` · ${$_('upstream.providerStatus.unavailable')}`}`,
      disabled: !item.available,
    })),
  ]);
  function switchResource(ref: string) {
    if (!upstream?.provider || !provider) return;
    const item = providerItems.find(candidate => candidate.ref === ref);
    const origin = item ? provider.contribution.profiles[item.profile]?.origin : undefined;
    if (!item || !origin) return;
    upstream.provider = { ...upstream.provider, profile: item.profile, ref: item.ref };
    upstream.target = origin;
  }
  function statusVariant(): 'active' | 'standby' | 'muted' {
    if (!resolvedItem) return 'muted';
    if (resolvedItem.available) return 'active';
    return resolvedItem.status === 'reauth_required' ? 'standby' : 'muted';
  }
  const providerStatusKeys: Record<string, string> = {
    active: 'upstream.providerStatus.active', disabled: 'upstream.providerStatus.disabled',
    reauth_required: 'upstream.providerStatus.reauth_required', unavailable: 'upstream.providerStatus.unavailable',
  };
  function statusText(): string {
    if ($isLoading || !resolvedItem) return '';
    const status = resolvedItem.status ?? (resolvedItem.available ? 'active' : 'unavailable');
    return $_(providerStatusKeys[status] ?? 'upstream.providerStatus.unavailable');
  }

</script>

{#if upstream}
<div class={showHeader ? 'nx-panel-raised' : ''} data-testid="upstream-form">
  {#if showHeader}
    <header class="nx-panel-head">
      <div class="nx-panel-head-title">
        <span class="nx-stripe" aria-hidden="true"></span>
        <span>{$_('upstream.title', { values: { index: index + 1 } })}</span>
      </div>
      <div class="flex items-center gap-1">
        <IconButton size="sm" title={$_('routeCard.duplicate')} on:click={onDuplicate}>
          <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.8">
            <path stroke-linecap="round" stroke-linejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
          </svg>
        </IconButton>
        <IconButton size="sm" variant="danger" title={$_('upstream.remove')} on:click={onRemove}>
          <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </IconButton>
      </div>
    </header>
  {/if}

  <div class={`${showHeader ? 'nx-panel-body ' : ''}grid grid-cols-1 gap-4`}>
    {#if upstream.provider && providerRef}
    <div class="space-y-4" data-testid="upstream-provider-binding">
      <div class="space-y-1.5">
        <span class="nx-label">// {$_('upstream.providerTitle')}</span>
        <div class="flex flex-wrap items-center justify-between gap-2 border border-carbon-600 bg-carbon-900 px-3 py-2 text-sm">
          <div class="flex min-w-0 flex-wrap items-center gap-2">
            <span class="font-medium text-zinc-200 break-all" data-testid="upstream-provider-plugin">{pluginDisplayName}</span>
            <span class="border border-carbon-600 bg-carbon-950 px-1.5 py-0.5 font-mono text-2xs uppercase tracking-chiseled text-zinc-400">{providerRef.provider}</span>
          </div>
          {#if manageHref}
            <a href={manageHref} class="inline-flex shrink-0 items-center gap-1 text-xs text-nexus-300 underline underline-offset-2 hover:text-nexus-200" data-testid="upstream-provider-manage">
              <ExternalLink class="h-3.5 w-3.5" aria-hidden="true" />{$_('upstream.providerManage')}
            </a>
          {/if}
        </div>
      </div>
      <div class="space-y-1.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="nx-label">// {$_('upstream.providerResource')}</span>
          {#if resolvedItem}
            <div class="flex flex-wrap items-center gap-1.5">
              {#if resolvedItem.badge}
                <span class="border border-carbon-600 bg-carbon-950 px-1.5 py-0.5 font-mono text-2xs uppercase tracking-chiseled text-zinc-400">{resolvedItem.badge}</span>
              {/if}
              <StatusBadge variant={statusVariant()} dot>{statusText()}</StatusBadge>
            </div>
          {/if}
        </div>
        <BSelect searchable options={resourceOptions} bind:value={resourceChoice} onchange={next => typeof next === 'string' && switchResource(next)}
          ariaLabel={$_('upstream.providerChooseResource')} placeholder={$_('upstream.providerChooseResource')}
          searchLabels={{ search: $_('common.search'), empty: $_('common.noMatches') }}
          disabled={providerDisabled || providerMissing || providerItemsFailed}
          rootTestId="upstream-provider-resource" />
        {#if resourceSubtitle}
          <p class="break-all font-mono text-xs text-zinc-400">{resourceSubtitle}</p>
        {/if}
        {#if providerDisabled || providerMissing}
          <p role="alert" class="border-l-2 border-amber-500 bg-amber-500/5 p-3 text-sm text-amber-300" data-testid="upstream-provider-disabled">{$_('upstream.providerUnavailable')}</p>
        {:else if providerItemsFailed}
          <p role="alert" class="border-l-2 border-amber-500 bg-amber-500/5 p-3 text-sm text-amber-300" data-testid="upstream-provider-load-failed">{$_('upstream.providerLoadFailed')}</p>
        {:else if resourceMissing}
          <p role="alert" class="border-l-2 border-amber-500 bg-amber-500/5 p-3 text-sm text-amber-300" data-testid="upstream-provider-missing">{$_('upstream.providerMissing')}</p>
        {:else if resourceUnavailable}
          <p role="status" class="border-l-2 border-amber-500 bg-amber-500/5 p-3 text-sm text-amber-300" data-testid="upstream-provider-resource-unavailable">{statusText()}{resolvedItem.reason ? ` · ${resolvedItem.reason}` : ''}</p>
        {/if}
      </div>
      <div class="space-y-1.5">
        <label class="block space-y-1.5">
          <span class="nx-label">// {$_('upstream.targetUrl')}</span>
          <Input
            type="url"
            value={upstream.target}
            readonly
            aria-readonly="true"
            class="font-mono text-zinc-400 bg-carbon-950/60 cursor-default"
            data-testid="upstream-provider-target"
          />
        </label>
        <span class="block text-xs text-zinc-400">{$_('upstream.providerTargetReadonly')}</span>
      </div>
    </div>
    {:else}
    <!-- Target URL -->
    <label class="block space-y-1.5">
      <span class="nx-label">// {$_('upstream.targetUrl')} *</span>
      <Input
        type="url"
        placeholder={$_('upstream.targetPlaceholder')}
        bind:value={upstream.target}
        required={true}
        data-testid={isService ? "service-endpoint-url-input" : "route-upstream-url-input"}
      />
    </label>
    {/if}

    <!-- Description -->
    <label class="block space-y-1.5">
      <span class="nx-label">// {$_('upstream.description')}</span>
      <Input
        type="text"
        value={upstream.description ?? ''}
        oninput={(e) => { upstream.description = (e.target as HTMLInputElement).value; }}
        placeholder={$_('upstream.descriptionPlaceholder')}
      />
      <span class="font-mono text-2xs uppercase tracking-command text-zinc-500">{$_('upstream.descriptionHelp')}</span>
    </label>

    <!-- Condition -->
    <div class="space-y-1.5">
      <label class="block space-y-1.5">
        <span class="nx-label">// {$_('upstream.condition')}</span>
        <Input
          type="text"
          placeholder={$_('upstream.conditionPlaceholder')}
          value={upstream.condition ?? ''}
          oninput={(e) => {
            const condition = (e.target as HTMLInputElement).value;
            if (condition.trim()) upstream.condition = condition;
            else delete upstream.condition;
          }}
          data-testid="upstream-condition-input"
        />
      </label>
      <span class="font-mono text-2xs uppercase tracking-command text-zinc-500">{$_('upstream.conditionHelp')}</span>
    </div>

    <!-- Disabled toggle -->
    <div class="space-y-1.5">
      <BCheckbox
        checked={!!upstream.is_disabled}
        onchange={(v) => { upstream.is_disabled = v; }}
        label={$_('upstream.disabled')}
        description={$_('upstream.disabledHelp')}
      />
    </div>

    <!-- Weight and Priority -->
    <div class="grid grid-cols-2 gap-3">
      <div class="space-y-1.5">
        <label class="block space-y-1.5">
          <span class="nx-label">// {$_('upstream.weight')}</span>
          <Input
            type="number"
            placeholder="100"
            min={1}
            bind:value={upstream.weight}
            data-testid={isService ? undefined : "route-upstream-weight-input"}
          />
        </label>
        <span class="font-mono text-2xs uppercase tracking-command text-zinc-500">{$_('upstream.weightHelp')}</span>
      </div>
      <div class="space-y-1.5">
        <label class="block space-y-1.5">
          <span class="nx-label">// {$_('upstream.priority')}</span>
          <Input
            type="number"
            placeholder="1"
            min={0}
            bind:value={upstream.priority}
            data-testid={isService ? undefined : "route-upstream-priority-input"}
          />
        </label>
        <span class="font-mono text-2xs uppercase tracking-command text-zinc-500">{$_('upstream.priorityHelp')}</span>
      </div>
    </div>

    <!-- Plugins -->
    <div class="space-y-2">
      <span class="nx-label">// {$_('upstream.upstreamPlugins')}</span>
      <p class="font-mono text-2xs uppercase tracking-command text-zinc-500">{$_('upstream.upstreamPluginsHelp')}</p>
      <PluginEditor bind:plugins={upstream.plugins} scope="upstream" loadCatalog scopeId={upstream._uid ?? ''} />
    </div>

    <DirectionalModificationEditor bind:policy={upstream} />
  </div>
</div>
{/if}
