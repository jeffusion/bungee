<script lang="ts">
  import { IndustrialDialog, BCheckbox } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import { Label } from '$components/ui/label';
  import AlertCircle from 'lucide-svelte/icons/alert-circle';
  import { normalizePricingHost, type PricingProvider } from '../server/model-mappings';
  import { formatHostListInput, parseHostListInput, slugifyProviderId } from './pricing-view';

  export interface ConfigOption { id: string; label: string }
  export interface EndpointOption { id: string; label: string; ownerLabel: string }

  let {
    open = $bindable(false),
    provider = null,
    providers,
    serviceOptions,
    routeOptions,
    endpointOptions,
    t,
    onSave,
  }: {
    open?: boolean;
    provider: PricingProvider | null;
    providers: PricingProvider[];
    serviceOptions: ConfigOption[];
    routeOptions: ConfigOption[];
    endpointOptions: EndpointOption[];
    t: (key: string, values?: Record<string, string | number>) => string;
    onSave: (next: PricingProvider, editingId: string | null) => Promise<void>;
  } = $props();

  let name = $state('');
  let id = $state('');
  let idEdited = $state(false);
  let services = $state<string[]>([]);
  let routes = $state<string[]>([]);
  let endpoints = $state<string[]>([]);
  let hostsText = $state('');
  let error = $state('');
  let busy = $state(false);
  const uid = $props.id();

  const isEditing = $derived(provider !== null);
  const others = $derived(providers.filter(item => item.id !== provider?.id));

  function claimedBy(dimension: 'services' | 'routes' | 'endpoints', itemId: string): string | null {
    const owner = others.find(other => other.match[dimension]?.includes(itemId));
    return owner ? owner.name : null;
  }

  function toggleSelection(list: string[], itemId: string, checked: boolean): string[] {
    if (checked) return list.includes(itemId) ? list : [...list, itemId];
    return list.filter(value => value !== itemId);
  }

  $effect(() => {
    if (!open) return;
    name = provider?.name ?? '';
    id = provider?.id ?? '';
    idEdited = provider !== null;
    services = [...(provider?.match.services ?? [])];
    routes = [...(provider?.match.routes ?? [])];
    endpoints = [...(provider?.match.endpoints ?? [])];
    hostsText = formatHostListInput(provider?.match.hosts);
    error = '';
  });

  function handleNameInput(value: string) {
    name = value;
    if (!isEditing && !idEdited) id = slugifyProviderId(value);
  }

  function close() {
    if (!busy) open = false;
  }

  async function submit() {
    error = '';
    if (busy) return;
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.length > 64 || /[\u0000-\u001f\u007f]/.test(trimmedName)) {
      error = 'providerNameInvalid';
      return;
    }
    const trimmedId = id.trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(trimmedId)) {
      error = 'providerIdInvalid';
      return;
    }
    if (others.some(item => item.id === trimmedId)) {
      error = 'providerIdDuplicate';
      return;
    }
    const rawHosts = parseHostListInput(hostsText);
    const hosts: string[] = [];
    for (const host of rawHosts) {
      try {
        const normalized = normalizePricingHost(host);
        if (!hosts.includes(normalized)) hosts.push(normalized);
      } catch {
        error = 'providerHostInvalid';
        return;
      }
    }
    if (!services.length && !routes.length && !endpoints.length && !hosts.length) {
      error = 'providerMatchRequired';
      return;
    }
    const hasConflict =
      services.some(item => others.some(other => other.match.services?.includes(item)))
      || routes.some(item => others.some(other => other.match.routes?.includes(item)))
      || endpoints.some(item => others.some(other => other.match.endpoints?.includes(item)))
      || hosts.some(item => others.some(other => other.match.hosts?.includes(item)));
    if (hasConflict) {
      error = 'providerMatchConflict';
      return;
    }
    const payload: PricingProvider = {
      id: trimmedId,
      name: trimmedName,
      match: {
        ...(services.length ? { services } : {}),
        ...(routes.length ? { routes } : {}),
        ...(endpoints.length ? { endpoints } : {}),
        ...(hosts.length ? { hosts } : {}),
      },
    };
    busy = true;
    try {
      await onSave(payload, provider?.id ?? null);
      open = false;
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : '';
      error = code === 'invalid_input' ? 'providerMatchConflict' : 'error';
    } finally {
      busy = false;
    }
  }
</script>

{#snippet optionGroup(
  labelKey: string,
  dimension: 'services' | 'routes' | 'endpoints',
  options: Array<{ id: string; label: string; ownerLabel?: string }>,
  selected: string[],
  update: (next: string[]) => void,
)}
  <fieldset class="space-y-2">
    <legend class="nx-field-label">{t(labelKey)}</legend>
    {#if options.length === 0}
      <p class="rounded-sm border border-dashed border-carbon-600 bg-carbon-900 px-3 py-2 text-xs text-zinc-400">{t('providerMatchEmpty')}</p>
    {:else}
      <div class="max-h-40 space-y-1.5 overflow-y-auto rounded-sm border border-carbon-600 bg-carbon-900 p-2.5">
        {#each options as opt (opt.id)}
          {@const owner = claimedBy(dimension, opt.id)}
          {@const checked = selected.includes(opt.id)}
          <div class="flex min-w-0 items-start justify-between gap-2 py-0.5">
            <BCheckbox
              {checked}
              disabled={busy || (owner !== null && !checked)}
              onchange={(next: boolean) => update(toggleSelection(selected, opt.id, next))}
              label={opt.ownerLabel ? `${opt.ownerLabel} · ${opt.label}` : opt.label}
            />
            {#if owner}
              <span class="shrink-0 text-xs text-amber-400">{t('providerMatchClaimed', { name: owner })}</span>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </fieldset>
{/snippet}

<IndustrialDialog bind:open title={t(isEditing ? 'editProvider' : 'addProvider')} description={t('providerDialogDescription')} {busy} scrollBody width="44rem" closeLabel={t('close')}>
  {#snippet body()}
    <form id={uid} class="space-y-4" onsubmit={event => { event.preventDefault(); void submit(); }}>
      {#if error}
        <div class="rounded-sm border border-red-500/30 border-l-2 border-l-red-500 bg-red-950/20 px-3 py-2 text-sm text-red-200">
          <p role="alert" class="flex min-w-0 items-start gap-2"><AlertCircle size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span>{t(error)}</span></p>
        </div>
      {/if}
      <div class="grid gap-3 sm:grid-cols-2">
        <div class="space-y-1.5">
          <Label for={`${uid}-name`}>{t('providerName')} *</Label>
          <Input id={`${uid}-name`} value={name} disabled={busy} placeholder={t('providerNamePlaceholder')} oninput={event => handleNameInput(event.currentTarget.value)} />
        </div>
        <div class="space-y-1.5">
          <Label for={`${uid}-id`}>{t('providerId')} *</Label>
          <Input id={`${uid}-id`} value={id} disabled={busy || isEditing} class="font-mono" oninput={event => { idEdited = true; id = event.currentTarget.value; }} />
          <p class="text-xs text-zinc-400">{t('providerIdHint')}</p>
        </div>
      </div>

      {@render optionGroup('providerMatchServices', 'services', serviceOptions, services, next => services = next)}
      {@render optionGroup('providerMatchRoutes', 'routes', routeOptions, routes, next => routes = next)}
      {@render optionGroup('providerMatchEndpoints', 'endpoints', endpointOptions, endpoints, next => endpoints = next)}

      <div class="space-y-1.5">
        <Label for={`${uid}-hosts`}>{t('providerMatchHosts')}</Label>
        <textarea
          id={`${uid}-hosts`}
          rows="3"
          disabled={busy}
          value={hostsText}
          placeholder={t('providerMatchHostsPlaceholder')}
          oninput={event => hostsText = event.currentTarget.value}
          class="w-full rounded-sm border border-carbon-600 bg-carbon-900 px-3 py-2 font-mono text-sm text-zinc-100 outline-none placeholder:font-sans placeholder:text-zinc-400 focus:border-nexus-500 focus:ring-1 focus:ring-nexus-500 disabled:cursor-not-allowed disabled:opacity-50"
        ></textarea>
      </div>
      <p class="text-xs leading-relaxed text-zinc-400">{t('providerIsolationHint')}</p>
    </form>
  {/snippet}
  {#snippet footer()}
    <Button variant="ghost" disabled={busy} onclick={close}>{t('cancel')}</Button>
    <Button aria-busy={busy} pending={busy} pendingLabel={t('saving')} disabled={busy} type="submit" form={uid}>{t('saveProvider')}</Button>
  {/snippet}
</IndustrialDialog>
