<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { _, isLoading } from 'svelte-i18n';
  import ArrowDown from 'lucide-svelte/icons/arrow-down';
  import ArrowRight from 'lucide-svelte/icons/arrow-right';
  import ArrowUp from 'lucide-svelte/icons/arrow-up';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import FlaskConical from 'lucide-svelte/icons/flask-conical';
  import Info from 'lucide-svelte/icons/info';
  import Minimize2 from 'lucide-svelte/icons/minimize-2';
  import Plus from 'lucide-svelte/icons/plus';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import WrapText from 'lucide-svelte/icons/wrap-text';
  import { BDropdownAction, PanelCard, SegmentedControl } from '$components/industrial';
  import { Button, buttonVariants } from '$components/ui/button';
  import * as Popover from '$components/ui/popover';
  import { Input } from '$components/ui/input';
  import { Textarea } from '$components/ui/textarea';
  import { getPluginText } from '$utils/plugin-i18n';
  import { DEFAULT_REDACTION_REPLACEMENT, MAX_REDACTION_FIELD_LENGTH, MAX_REDACTION_RULES, validateRedactionRule } from '../rules';

  type Mode = 'default' | 'custom' | 'delete';
  let { pluginName = 'request-body-redaction', value, onchange, onvalidate, copySources = [], oncopyfrom, previewOpen = false, previewControlsId = '', ontogglepreview }: {
    pluginName?: string;
    value: unknown;
    onchange: (rules: unknown[]) => void;
    onvalidate: (invalid: boolean) => void;
    copySources?: Array<{ key: string; scope: 'route' | 'service'; label: string; ruleCount: number }>;
    previewOpen?: boolean;
    previewControlsId?: string;
    ontogglepreview?: () => void;
    oncopyfrom?: (sourceKey: string) => void;
  } = $props();

  const uid = $props.id();
  const orderHelpId = `${uid}-order-help`;
  let orderHelpOpen = $state(false);
  const t = (key: string, values?: Record<string, string | number>) =>
    $isLoading ? '' : getPluginText(key, pluginName, (id, options) => $_(id, { ...options, values }));
  const rules = $derived(Array.isArray(value) ? value : []);
  const invalidList = $derived(value !== undefined && !Array.isArray(value));
  const rowErrors = $derived(rules.map(validateRedactionRule));
  const invalid = $derived(invalidList || rules.length > MAX_REDACTION_RULES || rowErrors.some(Boolean));
  let nextKey = 0;
  let keys = $state(untrack(() => rules.map(() => nextKey++)));
  let multilineKeys = $state<Record<number, boolean>>({});
  let modes = $state<Partial<Record<number, Mode>>>({});
  const customCache: Partial<Record<number, string>> = {};
  const types = $derived(['literal', 'regex'].map(value => ({ value, label: t(`rules.${value}`) })));
  const replacements = $derived(['default', 'custom', 'delete'].map(value => ({ value, label: t(`rules.${value}`) })));
  const sources = $derived(copySources.map(({ key, scope, label, ruleCount }) => ({
    value: key,
    label: t('rules.copySource', {
      scope: t(scope === 'route' ? 'ui.tagRoute' : 'ui.tagService'),
      path: label,
      rules: t('ui.ruleCount', { count: ruleCount }),
    }),
  })));

  $effect(() => {
    const currentInvalid = invalid;
    untrack(() => onvalidate(currentInvalid));
  });

  function update(index: number, fields: Record<string, unknown>) {
    onchange(rules.map((rule, i) => i === index ? { ...rule, ...fields } : rule));
  }

  function setMode(index: number, mode: string) {
    if (mode !== 'default' && mode !== 'custom' && mode !== 'delete') return;
    const key = keys[index];
    const { replacement, ...rule } = rules[index];
    if (typeof replacement === 'string' && replacement !== '') customCache[key] = replacement;
    modes[key] = mode;
    onchange(rules.map((item, i) => i !== index ? item : mode === 'default' ? rule
      : { ...rule, replacement: mode === 'delete' ? '' : customCache[key] ?? '' }));
  }

  function clearAll() {
    keys = [];
    modes = {};
    multilineKeys = {};
    for (const key of Object.keys(customCache)) delete customCache[key];
    onchange([]);
    focusPattern(undefined);
  }

  function focusPattern(key: number | undefined) {
    void tick().then(() => (key === undefined ? document.getElementById(`${uid}-add`) :
      document.getElementById(`${uid}-${key}-pattern`) ?? document.getElementById(`${uid}-${key}-position`))?.focus());
  }

  function add() {
    const key = nextKey++;
    keys = [...keys, key];
    onchange([...rules, { type: 'literal', pattern: '' }]);
    focusPattern(key);
  }

  function remove(index: number) {
    const key = keys[index];
    delete modes[key];
    delete multilineKeys[key];
    delete customCache[key];
    keys = keys.filter((_, i) => i !== index);
    onchange(rules.filter((_, i) => i !== index));
    focusPattern(keys[index] ?? keys[index - 1]);
  }

  function move(index: number, direction: number) {
    const target = index + direction;
    const next = [...rules];
    const order = [...keys];
    [next[index], next[target]] = [next[target], next[index]];
    [order[index], order[target]] = [order[target], order[index]];
    keys = order;
    onchange(next);
    void tick().then(() => document.getElementById(`${uid}-${order[target]}-position`)?.focus());
  }
</script>

{#snippet editField(id: string, text: string, multiline: boolean, hint: string | undefined, error: boolean, required: boolean, oninput: (event: Event) => void)}
  {#if multiline}
    <Textarea {id} rows={2} class="min-h-[66px] resize-y {error ? 'border-red-500' : ''}" value={text} placeholder={hint}
      spellcheck={false} aria-invalid={error} aria-required={required} aria-describedby={`${id}-help`} {oninput} />
  {:else}
    <Input {id} type="text" class={error ? 'border-red-500' : ''} value={text} placeholder={hint}
      spellcheck={false} aria-invalid={error} aria-required={required} aria-describedby={`${id}-help`} {oninput} />
  {/if}
{/snippet}

<section aria-labelledby={`${uid}-title`} class="space-y-3">
  <div class="flex flex-wrap items-start justify-between gap-2">
    <div class="min-w-0 space-y-1">
      <div class="flex items-center gap-2">
        <h3 id={`${uid}-title`} class="nx-field-label">{t('rules.title')}</h3>
        <span class="font-mono text-sm tabular-nums {rules.length > MAX_REDACTION_RULES ? 'text-red-300' : 'text-zinc-400'}">{rules.length} / {MAX_REDACTION_RULES}</span>
        <Popover.Root bind:open={orderHelpOpen} openFocus={`#${orderHelpId}`}>
          <Popover.Trigger class={buttonVariants({ variant: 'ghost', size: 'icon-sm', class: 'border-transparent' })}
            aria-label={t('rules.orderHelp')} aria-expanded={orderHelpOpen} aria-controls={orderHelpOpen ? orderHelpId : undefined}>
            <Info class="h-3.5 w-3.5" aria-hidden="true" />
          </Popover.Trigger>
          <Popover.Content id={orderHelpId} role="dialog" align="start" sideOffset={6}
            class="max-w-[calc(100vw-2rem)] border-carbon-600 p-3 text-sm" aria-label={t('rules.orderHelp')}>
            {t('rules.scopeOrder')}
          </Popover.Content>
        </Popover.Root>
      </div>
      {#if rules.length > 1}<p class="text-sm text-zinc-400">{t('rules.sequence')}</p>{/if}
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <Button variant={previewOpen ? 'secondary' : 'ghost'} size="sm" disabled={invalidList}
        aria-expanded={previewOpen} aria-controls={previewOpen ? previewControlsId : undefined} onclick={ontogglepreview}>
        <FlaskConical class="h-3.5 w-3.5" aria-hidden="true" />{t('preview.title')}
      </Button>
      {#if sources.length}
        <BDropdownAction items={sources} width="w-max min-w-40 max-w-[min(18rem,calc(100vw-2rem))]" triggerSize="sm" onselect={oncopyfrom}>
          {#snippet trigger()}
            {t('rules.copy')}
            <ChevronDown class="h-3.5 w-3.5" aria-hidden="true" />
          {/snippet}
        </BDropdownAction>
      {/if}
      {#if !invalidList && rules.length > 0}
        <Button variant="ghost" size="sm" class="hover:text-red-300" onclick={clearAll}>{t('rules.clear')}</Button>
      {/if}
      {#if !invalidList}
        <Button id={`${uid}-add`} variant="outline" size="sm"
          disabled={rules.length >= MAX_REDACTION_RULES} onclick={add}>
          <Plus class="h-3.5 w-3.5" aria-hidden="true" />{t('rules.add')}
        </Button>
      {/if}
    </div>
  </div>

  {#if invalidList}
    <div role="alert" class="flex flex-wrap items-center justify-between gap-3 border-l-2 border-red-500 bg-red-500/5 p-3">
      <p class="text-sm text-red-300">{t('rules.invalidList')}</p>
      <Button variant="destructive" size="sm" onclick={() => { onchange([]); focusPattern(undefined); }}>{t('rules.reset')}</Button>
    </div>
  {:else if !rules.length}
    <p class="border border-dashed border-carbon-500 p-3 text-sm text-zinc-400">{t('rules.empty')}</p>
  {:else}
    {#each rules as rule, index (keys[index])}
      {@const key = keys[index]}
      {@const id = `${uid}-${key}`}
      {@const issue = rowErrors[index]}
      {@const pattern = typeof rule?.pattern === 'string' ? rule.pattern : ''}
      {@const replacement = typeof rule?.replacement === 'string' ? rule.replacement : ''}
      {@const mode = modes[key] ?? (rule?.replacement === undefined ? 'default' : rule.replacement === '' ? 'delete' : 'custom')}
      {@const needsMultiline = /[\r\n]/.test(pattern) || /[\r\n]/.test(replacement)}
      {@const multiline = needsMultiline || !!multilineKeys[key]}
      {@const ruleName = t('rules.position', { count: index + 1 })}
      {@const matchError = issue === 'invalidPattern' ? t(!pattern.length ? 'rules.required' : pattern.length > MAX_REDACTION_FIELD_LENGTH ? 'rules.tooLong' : 'rules.invalidPattern', { max: MAX_REDACTION_FIELD_LENGTH }) : ''}
      {@const replaceError = issue === 'invalidReplacement' ? t(replacement.length > MAX_REDACTION_FIELD_LENGTH ? 'rules.tooLong' : 'rules.invalidReplacement', { max: MAX_REDACTION_FIELD_LENGTH }) : ''}

      <PanelCard headless corners={false} variant="flat" flush>
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-carbon-600 bg-carbon-900/70 px-3 py-1.5">
          <div class="flex flex-wrap items-center gap-2">
            <h4 id={`${id}-position`} tabindex="-1" class="font-mono text-sm font-semibold tabular-nums text-zinc-200" aria-label={ruleName}>#{index + 1}</h4>
            {#if issue}<span class="text-sm text-red-300">{t('rules.invalid')}</span>{/if}
          </div>
          <div class="flex items-center gap-1">
            {#if issue !== 'invalidRule'}
              {@const multilineLabel = t(needsMultiline ? 'rules.requiresMultiline' : multiline ? 'rules.singleline' : 'rules.multiline')}
              <Button variant="ghost" size="icon-sm" class="h-control-touch w-control-touch sm:h-control-sm sm:w-control-sm" aria-label={multilineLabel} title={multilineLabel}
                aria-pressed={multiline} disabled={needsMultiline} onclick={() => { multilineKeys[key] = !multiline; }}>
                {#if multiline}<Minimize2 class="h-3.5 w-3.5" aria-hidden="true" />{:else}<WrapText class="h-3.5 w-3.5" aria-hidden="true" />{/if}
              </Button>
            {/if}
            {#each [{ icon: ArrowUp, key: 'up', direction: -1 }, { icon: ArrowDown, key: 'down', direction: 1 }] as action (action.key)}
              {@const text = t(`rules.${action.key}`, { rule: ruleName })}
              <Button variant="ghost" size="icon-sm" class="h-control-touch w-control-touch sm:h-control-sm sm:w-control-sm" aria-label={text} title={text}
                disabled={index + action.direction < 0 || index + action.direction >= rules.length} onclick={() => move(index, action.direction)}>
                <action.icon class="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            {/each}
            <Button variant="ghost" size="icon-sm" class="h-control-touch w-control-touch hover:text-red-300 sm:h-control-sm sm:w-control-sm"
              aria-label={t('rules.remove', { rule: ruleName })} title={t('rules.remove', { rule: ruleName })} onclick={() => remove(index)}>
              <Trash2 class="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>

        <div class="p-3">
          {#if issue === 'invalidRule'}
            <p class="text-sm text-red-300">{t('rules.invalidRule')}</p>
          {:else}
            {#if issue === 'invalidType'}<p class="mb-2 text-sm text-red-300">{t('rules.invalidType')}</p>{/if}
            <div class="rule-flow min-w-0 gap-x-3 gap-y-2">
              <div class="match-header flex min-w-0 flex-wrap items-center justify-between gap-2">
                <label class="nx-field-label" for={`${id}-pattern`}>{t('rules.pattern')}</label>
                <SegmentedControl size="sm" options={types} value={rule?.type} ariaLabel={`${t('rules.kind')} · ${ruleName}`}
                  onchange={type => update(index, { type })} />
              </div>
              <div class="match-input min-w-0">
                {@render editField(`${id}-pattern`, pattern, multiline, t(rule?.type === 'regex' ? 'rules.patternRegex' : 'rules.patternLiteral'), !!matchError, true,
                  event => update(index, { pattern: (event.target as HTMLInputElement | HTMLTextAreaElement).value }))}
              </div>
              <p id={`${id}-pattern-help`} class="match-help text-sm {matchError ? 'text-red-300' : 'text-zinc-400'}">
                {matchError || t(rule?.type === 'regex' ? 'rules.regexHint' : 'rules.literalHint')}
              </p>
              <div class="rule-arrow self-center justify-self-center text-nexus-400" aria-hidden="true"><ArrowRight class="h-4 w-4" /></div>
              <div class="replace-header flex min-w-0 flex-wrap items-center justify-between gap-2">
                <span class="nx-field-label">{t('rules.replacement')}</span>
                <SegmentedControl size="sm" options={replacements} value={mode}
                  ariaLabel={`${t('rules.replacement')} · ${ruleName}`} onchange={next => setMode(index, next)} />
              </div>
              <div class="replace-input min-w-0">
                {#if mode === 'custom'}
                  <label class="sr-only" for={`${id}-replacement`}>{t('rules.replacementValue')}</label>
                  {@render editField(`${id}-replacement`, replacement, multiline, t('rules.replacementPlaceholder'), !!replaceError, false,
                    event => update(index, { replacement: (event.target as HTMLInputElement | HTMLTextAreaElement).value }))}
                {:else}
                  <p class="flex min-h-control-md items-center border border-carbon-600 bg-carbon-950 px-3 text-sm text-zinc-300">
                    {#if mode === 'default'}<code>{DEFAULT_REDACTION_REPLACEMENT}</code>{:else}{t('rules.deleteHelp')}{/if}
                  </p>
                {/if}
              </div>
              {#if mode === 'custom'}
                <p id={`${id}-replacement-help`} class="replace-help text-sm {replaceError ? 'text-red-300' : 'text-zinc-400'}">{replaceError || t(rule?.type === 'regex' ? 'rules.customRegexHelp' : 'rules.customLiteralHelp')}</p>
              {/if}
            </div>
          {/if}
        </div>
      </PanelCard>
    {/each}
    {#if rules.length >= MAX_REDACTION_RULES}
      <p class="text-sm {rules.length > MAX_REDACTION_RULES ? 'text-red-300' : 'text-zinc-400'}">
        {t(rules.length > MAX_REDACTION_RULES ? 'rules.overLimit' : 'rules.limit', { max: MAX_REDACTION_RULES })}
      </p>
    {/if}
  {/if}
</section>

<style>
  .rule-flow { display: grid; }
  .rule-arrow { transform: rotate(90deg); }

  @media (min-width: 768px) {
    .match-input, .replace-input { align-self: center; }
    .rule-flow {
      grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
      grid-template-areas: 'match-header . replace-header' 'match-input arrow replace-input' 'match-help . replace-help';
    }
    .match-header { grid-area: match-header; }
    .replace-header { grid-area: replace-header; }
    .match-input { grid-area: match-input; }
    .replace-input { grid-area: replace-input; }
    .match-help { grid-area: match-help; }
    .replace-help { grid-area: replace-help; }
    .rule-arrow { grid-area: arrow; transform: none; }
  }
</style>
