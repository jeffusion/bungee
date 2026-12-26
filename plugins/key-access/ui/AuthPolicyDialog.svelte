<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import X from 'lucide-svelte/icons/x';
  import { BSwitch, IndustrialDialog, SegmentedControl } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import {
    AUTH_PRESETS, MAX_ROUTE_EXTRACTORS, extractorPreview, prepareAuthPolicy, prepareExtractor,
    sameAuthPolicy, sameExtractor, switchExtractorKind, switchHeaderFormat, validateAuthDraft,
    type CredentialExtractor, type RouteAuthPolicy,
  } from './key-flow';

  let { open = $bindable(false), routePath, override, defaultPolicy, busy, error, t, summary, onSave }: {
    open?: boolean;
    routePath?: string;
    override?: RouteAuthPolicy;
    defaultPolicy: RouteAuthPolicy;
    busy: boolean;
    error: string;
    t: (key: string, values?: Record<string, string | number>) => string;
    summary: Snippet<[RouteAuthPolicy]>;
    onSave: (policy: RouteAuthPolicy | null) => void;
  } = $props();

  let nextId = 0;
  const initial = untrack(() => override ?? defaultPolicy);
  let mode = $state(untrack(() => routePath !== undefined && !override ? 'inherit' : 'custom'));
  const row = (extractor: CredentialExtractor) => ({ id: nextId++, extractor: { ...extractor } });
  let rows = $state(initial.extractors.map(row));
  let stripMatched = $state(initial.stripMatched);
  const inherit = $derived(routePath !== undefined && mode === 'inherit');
  const extractors = $derived(rows.map(({ extractor }) => extractor));
  const validation = $derived(inherit ? null : validateAuthDraft(extractors));
  const policy = $derived(prepareAuthPolicy(extractors, stripMatched));
  const atLimit = $derived(rows.length >= MAX_ROUTE_EXTRACTORS);
  const changed = $derived(inherit ? !!override : (routePath !== undefined && !override) || !sameAuthPolicy(policy, initial));
  const formId = $props.id();

  function togglePreset(extractor: CredentialExtractor) {
    if (rows.some(item => sameExtractor(prepareExtractor(item.extractor), extractor))) {
      rows = rows.filter(item => !sameExtractor(prepareExtractor(item.extractor), extractor));
    } else if (!atLimit) rows.push(row(extractor));
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !changed || validation) return;
    onSave(inherit ? null : policy);
  }
</script>

<IndustrialDialog bind:open title={t(routePath === undefined ? 'ui.defaultAuth' : 'ui.routeAuth')}
  description={routePath === undefined ? t('ui.authDefaultDescription') : t('ui.authRouteDescription', { path: routePath })}
  width="42rem" closeLabel={t('ui.close')} {busy} scrollBody>
  {#snippet body()}
    <form id={formId} class="min-w-0" onsubmit={submit}>
      <fieldset disabled={busy} class="min-w-0 space-y-4">
        {#if routePath !== undefined}
          <SegmentedControl size="sm" bind:value={mode} ariaLabel={t('ui.authMethod')}
            options={[{ value: 'inherit', label: t('ui.inheritAuth') }, { value: 'custom', label: t('ui.customAuth') }]} />
        {/if}
        {#if inherit}
          <div class="space-y-2 border border-carbon-600 bg-carbon-900/50 p-3">
            <p class="nx-field-label">{t('ui.defaultAuth')}</p>
            {@render summary(defaultPolicy)}
            <p class="text-sm text-zinc-400">{t(override ? 'ui.authRestoreDefaultHint' : 'ui.authInheritingNow')}</p>
          </div>
        {:else}
          <fieldset class="min-w-0 space-y-2">
            <legend class="nx-field-label">{t('ui.authPresets')}</legend>
            <div class="grid auto-rows-fr grid-cols-2 gap-2 sm:grid-cols-3">
              {#each AUTH_PRESETS as preset (preset.id)}
                {@const selected = extractors.some(ext => sameExtractor(prepareExtractor(ext), preset.extractor))}
                <button type="button" aria-pressed={selected} disabled={atLimit && !selected}
                  class="flex min-w-0 items-start gap-1.5 border px-2 py-2 text-left sm:gap-2 sm:px-2.5 transition-colors hover:border-nexus-500 focus-visible:border-nexus-500 focus-visible:outline-none disabled:opacity-50 {selected ? 'border-nexus-500 bg-nexus-500/10' : 'border-carbon-600 bg-carbon-900/50'}"
                  onclick={() => togglePreset(preset.extractor)}>
                  <span class="mt-1.5 shrink-0 {selected ? 'nx-dot-accent' : 'nx-dot-idle'}" aria-hidden="true"></span>
                  <span class="min-w-0 flex-1">
                    <span class="block truncate text-sm font-medium text-zinc-200">{t(preset.titleKey)}</span>
                    <code class="block truncate font-mono text-2xs leading-tight text-zinc-400" title={preset.code}>{preset.code}</code>
                  </span>
                </button>
              {/each}
            </div>
          </fieldset>

          <section class="min-w-0 space-y-2" aria-labelledby={`${formId}-rules`}>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 id={`${formId}-rules`} class="nx-field-label">{t('ui.authRules')} <span class="ml-1 font-mono text-zinc-400">{t('ui.authRuleCount', { count: rows.length, max: MAX_ROUTE_EXTRACTORS })}</span></h3>
              <Button variant="secondary" size="sm" type="button" disabled={atLimit}
                onclick={() => rows.push(row({ kind: 'header', name: '', format: 'raw' }))}>{t('ui.addRule')}</Button>
            </div>
            <div class="divide-y divide-carbon-600 border border-carbon-600 bg-carbon-900/30">
              {#each rows as item, index (item.id)}
                {@const ext = item.extractor}
                <div class="space-y-2 p-2.5" role="group" aria-label={`${t('ui.authRules')} ${index + 1}`}>
                  <div class="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[auto_minmax(0,1fr)_auto]">
                    <div class="col-span-2 sm:col-span-1">
                      <SegmentedControl size="sm" value={ext.kind} ariaLabel={t('ui.authSource')}
                        options={[{ value: 'header', label: t('ui.authHeader') }, { value: 'query', label: t('ui.authQuery') }]}
                        onchange={value => { if (value === 'header' || value === 'query') item.extractor = switchExtractorKind(ext, value); }} />
                    </div>
                    <Input size="sm" value={ext.name} aria-label={t('ui.authName')}
                      placeholder={t(ext.kind === 'header' ? 'ui.authHeaderPlaceholder' : 'ui.authQueryPlaceholder')}
                      autocapitalize="none" autocorrect="off" spellcheck="false"
                      oninput={event => item.extractor = { ...ext, name: event.currentTarget.value }} />
                    <Button variant="ghost" size="icon-sm" type="button" aria-label={t('ui.removeRule')} title={t('ui.removeRule')}
                      onclick={() => rows = rows.filter(candidate => candidate.id !== item.id)}><X class="h-4 w-4" /></Button>
                  </div>
                  {#if ext.kind === 'header' || ext.name.trim()}
                    <div class="flex min-w-0 flex-wrap items-center gap-2">
                      {#if ext.kind === 'header'}
                        <SegmentedControl size="sm" value={ext.format} ariaLabel={t('ui.authFormat')}
                          options={[{ value: 'raw', label: t('ui.authFormatRawShort') }, { value: 'scheme', label: t('ui.authFormatSchemeShort') }, { value: 'prefix', label: t('ui.authFormatPrefixShort') }]}
                          onchange={value => { if (value === 'raw' || value === 'scheme' || value === 'prefix') item.extractor = switchHeaderFormat(ext, value); }} />
                        {#if ext.format === 'scheme' || ext.format === 'prefix'}
                          <div class="min-w-0 flex-1 basis-32">
                            <Input size="sm" value={ext.format === 'scheme' ? ext.scheme : ext.prefix}
                              aria-label={t(ext.format === 'scheme' ? 'ui.authScheme' : 'ui.authPrefixValue')}
                              placeholder={t(ext.format === 'scheme' ? 'ui.authSchemePlaceholder' : 'ui.authPrefixPlaceholder')}
                              autocapitalize="none" autocorrect="off" spellcheck="false"
                              oninput={event => {
                                const value = event.currentTarget.value;
                                item.extractor = ext.format === 'scheme' ? { ...ext, scheme: value } : { ...ext, prefix: value };
                              }} />
                          </div>
                        {/if}
                      {/if}
                      {#if ext.name.trim()}<code class="min-w-0 max-w-full break-all text-xs text-zinc-400">{extractorPreview(prepareExtractor(ext))}</code>{/if}
                    </div>
                  {/if}
                </div>
              {:else}
                <p class="p-3 text-sm text-zinc-400">{t('ui.authNone')}</p>
              {/each}
            </div>
          </section>
          {#if extractors.some(ext => ext.kind === 'query')}
            <p role="note" class="border-l-2 border-amber-600 bg-amber-950/20 px-3 py-2 text-sm text-amber-300">{t('ui.queryRisk')}</p>
          {/if}
          <div class="space-y-1.5 border border-carbon-600 bg-carbon-900/50 p-3">
            <BSwitch class="w-full cursor-pointer" label={t('ui.stripMatched')} bind:checked={stripMatched} disabled={busy} />
            <p class="text-sm text-zinc-400">{t('ui.stripMatchedHelp')}</p>
          </div>
        {/if}
        {#if validation}<p role="status" class="text-sm text-amber-300">{t(validation, { max: MAX_ROUTE_EXTRACTORS })}</p>{/if}
        {#if error}<p role="alert" class="text-sm text-red-400">{error}</p>{/if}
      </fieldset>
    </form>
  {/snippet}
  {#snippet footer()}
    <Button variant="ghost" type="button" disabled={busy} onclick={() => open = false}>{t('ui.cancel')}</Button>
    <Button type="submit" form={formId} disabled={busy || !changed || !!validation}>
      {t(busy ? 'ui.saving' : inherit && override ? 'ui.authRestoreDefault' : 'ui.saveAuth')}
    </Button>
  {/snippet}
</IndustrialDialog>
