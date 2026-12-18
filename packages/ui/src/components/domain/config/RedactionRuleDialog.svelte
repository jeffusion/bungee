<script lang="ts">
  import { untrack } from 'svelte';
  import { Eye, Plus, Save } from 'lucide-svelte';
  import type { RedactionCatalog, RedactionRule } from '@jeffusion/bungee-types';
  import { findRedactionMatches, MAX_REDACTION_FIELD_LENGTH, MAX_REDACTION_RULE_NAME_LENGTH, validateRedactionCatalog } from '@jeffusion/bungee-types/redaction';
  import { _, isLoading } from '$i18n';
  import { IndustrialDialog, SegmentedControl } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import { Textarea } from '$components/ui/textarea';

  let { rule, initial, catalog, references = [], onapply, onclose, testing = false, busy = false, tracking = false, error = '', bindOnCreate = false, sample = $bindable('CUST-1042 · ORD-328') }: {
    initial?: RedactionRule; testing?: boolean; busy?: boolean; tracking?: boolean; error?: string; bindOnCreate?: boolean; sample?: string;
    rule: RedactionRule; catalog: RedactionCatalog; references?: readonly { kind: 'log' | 'out'; label: string }[];
    onapply: (next: RedactionCatalog, review: boolean) => void; onclose: () => void;
  } = $props();
  const t = (key: string, values?: Record<string, string | number>) =>
    $isLoading ? '' : $_(key.includes('.') ? key : `redaction.${key}`, { values });
  const uid = $props.id();
  let draft = $state(untrack(() => ({ ...(initial ?? rule) })));
  const matchResult = $derived(draft.pattern ? findRedactionMatches(draft, sample) : null);
  const matches = $derived(matchResult ? matchResult.total : null);
  const segments = $derived.by(() => {
    const out: Array<{ text: string; hit: boolean }> = [];
    if (!matchResult) return out;
    let cursor = 0;
    for (const span of matchResult.matches) {
      if (span.end <= span.start) continue;
      if (span.start > cursor) out.push({ text: sample.slice(cursor, span.start), hit: false });
      out.push({ text: sample.slice(span.start, span.end), hit: true });
      cursor = span.end;
    }
    if (cursor < sample.length) out.push({ text: sample.slice(cursor), hit: false });
    return out;
  });
  const firstGroups = $derived(draft.type === 'regex' && matchResult?.matches[0]?.groups.length ? matchResult.matches[0].groups : []);
  const existing = $derived(catalog.rules.some(item => item.id === rule.id));
  const updated = $derived({ ...draft });
  const next = $derived({ ...catalog, rules: existing
    ? catalog.rules.map(item => item.id === rule.id ? updated : item)
    : [...catalog.rules, updated] });
  const valid = $derived(validateRedactionCatalog(next));
  const matchChanged = $derived(existing && (draft.type !== rule.type || draft.pattern !== rule.pattern));
  const review = $derived(matchChanged && references.length > 0);
  const nameChanged = $derived(existing && draft.name !== rule.name);
</script>

<IndustrialDialog open title={t(testing ? 'test' : existing ? 'edit' : 'create')} description={t(bindOnCreate ? 'bindingDraftHint' : 'dialogHint')}
  {busy} scrollBody width="52rem" closeLabel={t('common.close')} onOpenChange={open => { if (!open && !busy) onclose(); }}>
  {#snippet body()}
    <fieldset disabled={busy} class="min-w-0 space-y-4">
    {#if testing}
      <div class="space-y-2 text-sm"><strong class="break-all">{rule.name} · {t(rule.type)}</strong>
        <pre class="whitespace-pre-wrap break-all border border-carbon-600 bg-carbon-950 p-3">{rule.pattern}</pre>
      </div>
    {:else}
    <div class="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
      <div class="grid min-w-0 gap-2">
        <label class="nx-field-label" for={`${uid}-name`}>{t('name')}</label>
        <Input id={`${uid}-name`} bind:value={draft.name} maxlength={MAX_REDACTION_RULE_NAME_LENGTH} autocomplete="off" />
      </div>
      <div class="grid min-w-0 gap-2">
        <p class="nx-field-label">{t('match')}</p>
        <SegmentedControl value={draft.type} ariaLabel={t('match')} stretch
          options={['literal', 'regex'].map(value => ({ value, label: t(value) }))}
          onchange={value => { draft.type = value === 'regex' ? 'regex' : 'literal'; }} />
      </div>
    </div>
    <div class="space-y-2">
      <label class="nx-field-label" for={`${uid}-pattern`}>{t('pattern')}</label>
      <Textarea id={`${uid}-pattern`} class="min-h-16" rows={2} spellcheck={false} maxlength={MAX_REDACTION_FIELD_LENGTH} bind:value={draft.pattern} />
      <p class="text-sm text-zinc-400">{t(draft.type === 'regex' ? 'regexHint' : 'literalHint')}</p>
    </div>
    {#if !valid && draft.name && draft.pattern}<p role="alert" class="text-sm text-red-400">{t('invalid')}</p>{/if}
    {/if}
    <div class="space-y-2">
      <label class="nx-field-label" for={`${uid}-test`}>{t('testText')}</label>
      <Textarea id={`${uid}-test`} data-testid="redaction-test-text" class="min-h-16" rows={2} maxlength={MAX_REDACTION_FIELD_LENGTH} bind:value={sample} />
      <p role="status" class="text-sm text-zinc-300">{matches === null ? t('testHint') : t('matchCount', { count: matches })}</p>
      {#if matchResult && matchResult.total > 0}
        <pre data-testid="redaction-match-highlight" class="max-h-32 overflow-auto whitespace-pre-wrap break-all border border-carbon-600 bg-carbon-950 p-2.5 font-mono text-sm text-zinc-200">{#each segments as segment}{#if segment.hit}<mark class="border-b border-nexus-500 bg-nexus-500/25 text-nexus-200">{segment.text}</mark>{:else}{segment.text}{/if}{/each}</pre>
        {#if matchResult.truncated}
          <p class="text-xs text-zinc-400">{t('highlightTruncated', { count: matchResult.matches.length })}</p>
        {/if}
        {#if firstGroups.length > 0}
          <div class="flex flex-wrap items-center gap-2 font-mono text-xs text-zinc-300">
            <span class="nx-field-label">{t('captureGroups')}</span>
            {#each firstGroups as group, index}
              <span class="border border-carbon-600 bg-carbon-900 px-1.5 py-0.5">${index + 1} = {group === null ? '∅' : JSON.stringify(group)}</span>
            {/each}
          </div>
        {/if}
      {/if}
    </div>
    </fieldset>
    {#if error}<p role="alert" class="text-sm text-red-400">{error}</p>{/if}
    {#if tracking && !testing}<p role="status" class="text-sm text-amber-300">{t('settings.tracking')}</p>{/if}
  {/snippet}
  {#snippet footer()}
    {#if !testing}
      {#if review}
        <p role="status" class="mr-auto self-center text-xs text-zinc-400">{t('reviewImpactNext', { count: references.length })}</p>
      {/if}
      <Button data-testid="redaction-apply-rule" pending={busy} disabled={busy || tracking || !valid || (existing && !nameChanged && !matchChanged)}
        onclick={() => onapply(next, review)}>
        {#snippet icon()}
          {@const Icon = bindOnCreate ? Plus : review ? Eye : Save}
          <Icon class="h-4 w-4" aria-hidden="true" />
        {/snippet}
        {t(bindOnCreate ? 'outboundRedaction.create' : review ? 'viewImpact' : 'common.save')}
      </Button>
    {:else}
      <Button variant="ghost" onclick={onclose}>{t('common.close')}</Button>
    {/if}
  {/snippet}
</IndustrialDialog>
