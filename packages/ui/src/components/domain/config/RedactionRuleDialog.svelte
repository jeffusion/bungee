<script lang="ts">
  import { untrack } from 'svelte';
  import { Eye, Plus, Save } from 'lucide-svelte';
  import type { RedactionCatalog, RedactionRule } from '@jeffusion/bungee-types';
  import { testRedactionMatch, MAX_REDACTION_FIELD_LENGTH, MAX_REDACTION_RULE_NAME_LENGTH, validateRedactionCatalog } from '@jeffusion/bungee-types/redaction';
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
  const matches = $derived(draft.pattern ? testRedactionMatch(draft, sample) : null);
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
    {#if references.length}
      <div class="border-l-2 border-amber-500 bg-amber-500/5 px-3 py-2 text-sm text-zinc-300 space-y-1">
        <p class="font-semibold text-amber-300">
          {t('impactRefs', { refs: references.map(item => item.label).join('、') })}
        </p>
        {#if review}<p>{t('impactMatchAll')}</p>{/if}
      </div>
    {/if}
    <div class="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
      <div class="grid min-w-0 gap-2">
        <label class="nx-field-label" for={`${uid}-name`}>{t('name')}</label>
        <Input id={`${uid}-name`} class="max-md:min-h-control-touch" bind:value={draft.name} maxlength={MAX_REDACTION_RULE_NAME_LENGTH} autocomplete="off" />
      </div>
      <div class="grid min-w-0 gap-2">
        <p class="nx-field-label">{t('match')}</p>
        <SegmentedControl value={draft.type} ariaLabel={t('match')} stretch class="max-md:min-h-control-touch"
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
    </div>
    </fieldset>
    {#if error}<p role="alert" class="text-sm text-red-400">{error}</p>{/if}
    {#if tracking && !testing}<p role="status" class="text-sm text-amber-300">{t('settings.tracking')}</p>{/if}
  {/snippet}
  {#snippet footer()}
    {#if !testing}
      <Button class="max-md:min-h-control-touch" data-testid="redaction-apply-rule" pending={busy} disabled={busy || tracking || !valid || (existing && !nameChanged && !matchChanged)}
        onclick={() => onapply(next, review)}>
        {#snippet icon()}
          {@const Icon = bindOnCreate ? Plus : review ? Eye : Save}
          <Icon class="h-4 w-4" aria-hidden="true" />
        {/snippet}
        {t(bindOnCreate ? 'outboundRedaction.create' : review ? 'viewImpact' : 'common.save')}
      </Button>
    {/if}
  {/snippet}
</IndustrialDialog>
