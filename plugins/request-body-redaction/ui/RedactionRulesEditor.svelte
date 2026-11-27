<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { locale } from 'svelte-i18n';
  import AlertCircle from 'lucide-svelte/icons/alert-circle';
  import ArrowDown from 'lucide-svelte/icons/arrow-down';
  import ArrowRight from 'lucide-svelte/icons/arrow-right';
  import ArrowUp from 'lucide-svelte/icons/arrow-up';
  import Plus from 'lucide-svelte/icons/plus';
  import ShieldAlert from 'lucide-svelte/icons/shield-alert';
  import ShieldPlus from 'lucide-svelte/icons/shield-plus';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import { IndustrialToggle, PanelCard, SegmentedControl, StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Textarea } from '$components/ui/textarea';
  import { DEFAULT_REDACTION_REPLACEMENT, MAX_REDACTION_FIELD_LENGTH, MAX_REDACTION_RULES, validateRedactionRule } from '../rules';

  let { value, label, onchange, onvalidate }: {
    value: unknown;
    label: string;
    onchange: (rules: unknown[]) => void;
    onvalidate: (invalid: boolean) => void;
  } = $props();

  const copy = $derived($locale?.startsWith('zh') ? {
    sequence: '按序号自上而下依次执行，后续规则作用于前一条规则替换后的文本。',
    singleHint: '匹配解析后 JSON 字符串值中的所有命中片段，不改写键名与非字符串字段。',
    add: '添加规则',
    addFirst: '添加第一条规则',
    reset: '清空无效规则',
    rule: '规则',
    kind: '匹配方式',
    literal: '字面文本',
    regex: '正则表达式',
    pattern: '匹配内容',
    patternPlaceholderLiteral: '输入需要脱敏的敏感词或固定子串…',
    patternPlaceholderRegex: '例如：(?i)acct-[0-9]{4,8}',
    replacement: '替换输出',
    replacementPlaceholder: '留空则直接删除匹配到的文本',
    custom: '自定义替换',
    emptyModeHint: '当前留空：命中内容将被直接删除。',
    customHint: '按字面文本替换（$1 等不展开捕获组），留空则删除匹配内容。',
    defaultCaption: '使用系统默认脱敏占位符，开启右侧开关可自定义或清空删除。',
    modeDefault: `默认 ${DEFAULT_REDACTION_REPLACEMENT}`,
    modeDelete: '删除匹配',
    modeCustom: '自定义替换',
    ruleError: '规则有误',
    literalHint: '区分大小写 · 按字面子串匹配',
    re2: 'RE2 语法（不带 /…/）· (?i) 忽略大小写',
    up: '上移',
    down: '下移',
    remove: '删除',
    limit: `已达上限：每条路由最多配置 ${MAX_REDACTION_RULES} 条规则。`,
    overLimit: `规则数量超出上限（最多 ${MAX_REDACTION_RULES} 条），请删除多余规则。`,
    emptyTitle: '尚未配置脱敏规则',
    emptyDesc: '添加至少 1 条字面文本或 RE2 正则规则并保存，即可对经过此路由的出站 JSON 请求正文生效。',
    invalidRule: '此条规则结构无效，请删除后重新创建。',
    invalidType: '请选择有效的匹配方式。',
    invalidPattern: '无效的 RE2 正则表达式（不支持反向引用和环视）。',
    required: '请输入匹配内容。',
    tooLong: `不得超过 ${MAX_REDACTION_FIELD_LENGTH} 个 UTF-16 代码单元。`,
    invalidReplacement: '请输入有效的替换文本，或关闭自定义替换。',
    invalidListTitle: '已保存的规则格式损坏',
    invalidList: '当前路由保存的规则不是有效列表，请清空后重新创建规则。',
  } : {
    sequence: 'Rules execute top to bottom; each rule runs on the text produced by earlier rules.',
    singleHint: 'Matches all occurrences inside JSON string values; keys and non-string primitives are untouched.',
    add: 'Add rule',
    addFirst: 'Add first rule',
    reset: 'Clear invalid rules',
    rule: 'Rule',
    kind: 'Match type',
    literal: 'Literal',
    regex: 'Regex',
    pattern: 'Match pattern',
    patternPlaceholderLiteral: 'Enter exact text or sensitive substring…',
    patternPlaceholderRegex: 'e.g. (?i)acct-[0-9]{4,8}',
    replacement: 'Replacement',
    replacementPlaceholder: 'Leave empty to strip matched text',
    custom: 'Custom',
    emptyModeHint: 'Empty custom value: matched text will be deleted.',
    customHint: 'Inserted literally ($1 is not expanded); leave empty to delete matches.',
    defaultCaption: 'Uses the default redaction token. Toggle Custom to override or strip.',
    modeDefault: `Default ${DEFAULT_REDACTION_REPLACEMENT}`,
    modeDelete: 'Strip match',
    modeCustom: 'Custom text',
    ruleError: 'Invalid',
    literalHint: 'Case-sensitive exact substring',
    re2: 'RE2 syntax without /…/ · (?i) ignores case',
    up: 'Move up',
    down: 'Move down',
    remove: 'Delete',
    limit: `Limit reached: up to ${MAX_REDACTION_RULES} rules per route.`,
    overLimit: `Too many rules (max ${MAX_REDACTION_RULES}). Remove extra rules to save.`,
    emptyTitle: 'No redaction rules yet',
    emptyDesc: 'Add at least one literal or RE2 regex rule and save to redact outbound JSON request bodies on this route.',
    invalidRule: 'Invalid rule structure. Delete and recreate it.',
    invalidType: 'Select a valid match type.',
    invalidPattern: 'Invalid RE2 expression (backreferences and lookarounds are not supported).',
    required: 'Enter a pattern.',
    tooLong: `Use no more than ${MAX_REDACTION_FIELD_LENGTH} UTF-16 code units.`,
    invalidReplacement: 'Enter valid replacement text, or turn off Custom.',
    invalidListTitle: 'Saved rules format is invalid',
    invalidList: 'The saved rules list for this route is malformed. Clear and recreate it.',
  });

  const uid = $props.id();
  const rules = $derived(Array.isArray(value) ? value : []);
  const invalidList = $derived(value !== undefined && !Array.isArray(value));
  const rowErrors = $derived(rules.map(validateRedactionRule));
  const invalid = $derived(invalidList || !rules.length || rules.length > MAX_REDACTION_RULES || rowErrors.some(Boolean));
  let nextKey = 0;
  let keys = $state(untrack(() => rules.map(() => nextKey++)));
  const types = $derived([{ value: 'literal', label: copy.literal }, { value: 'regex', label: copy.regex }]);

  $effect(() => {
    const currentInvalid = invalid;
    untrack(() => onvalidate(currentInvalid));
  });

  function update(index: number, fields: Record<string, unknown>) {
    onchange(rules.map((rule, i) => i === index ? { ...rule, ...fields } : rule));
  }

  function setCustom(index: number, enabled: boolean) {
    const { replacement: _, ...rule } = rules[index];
    onchange(rules.map((item, i) => i !== index ? item : enabled ? { ...rule, replacement: '' } : rule));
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

<section aria-labelledby={`${uid}-title`} class="space-y-3">
  <!-- Rules toolbar -->
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div class="min-w-0 flex-1 space-y-1">
      <div class="flex flex-wrap items-center gap-2.5">
        <h3 id={`${uid}-title`} class="nx-field-label">// {label}</h3>
        <span class="border border-carbon-600 bg-carbon-900 px-2 py-0.5 font-mono text-[10px] tracking-command {rules.length > MAX_REDACTION_RULES ? 'border-red-500/60 text-red-300' : 'text-zinc-400'}">
          {rules.length} / {MAX_REDACTION_RULES}
        </span>
      </div>
      <p class="text-xs text-zinc-400">
        {rules.length > 1 ? copy.sequence : copy.singleHint}
      </p>
    </div>

    {#if !invalidList && rules.length > 0}
      <Button
        id={`${uid}-add`}
        variant="outline"
        size="sm"
        class="min-h-[44px] shrink-0 sm:min-h-0"
        disabled={rules.length >= MAX_REDACTION_RULES}
        onclick={add}
      >
        <Plus class="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
        {copy.add}
      </Button>
    {/if}
  </div>

  {#if invalidList}
    <div role="alert" class="flex flex-wrap items-center justify-between gap-4 border border-red-500/50 bg-red-500/5 p-4">
      <div class="flex items-start gap-3">
        <ShieldAlert class="mt-0.5 h-5 w-5 shrink-0 text-red-400" aria-hidden="true" />
        <div class="space-y-1">
          <p class="font-mono text-xs font-bold uppercase tracking-command text-red-300">{copy.invalidListTitle}</p>
          <p class="text-sm text-zinc-300">{copy.invalidList}</p>
        </div>
      </div>
      <Button
        variant="destructive"
        size="sm"
        class="min-h-[44px] sm:min-h-0"
        onclick={() => { onchange([]); focusPattern(undefined); }}
      >
        {copy.reset}
      </Button>
    </div>
  {:else if rules.length === 0}
    <div class="flex flex-col items-center justify-center gap-3 border border-dashed border-carbon-500 bg-carbon-950/60 px-6 py-10 text-center">
      <span class="flex h-11 w-11 items-center justify-center border border-carbon-500 bg-carbon-900 text-nexus-400">
        <ShieldPlus class="h-5 w-5" aria-hidden="true" />
      </span>
      <div class="max-w-md space-y-1">
        <p class="font-mono text-xs font-bold uppercase tracking-command text-zinc-200">{copy.emptyTitle}</p>
        <p class="text-sm text-zinc-400">{copy.emptyDesc}</p>
      </div>
      <Button
        id={`${uid}-add`}
        variant="outline"
        size="sm"
        class="mt-1 min-h-[44px] sm:min-h-0"
        onclick={add}
      >
        <Plus class="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
        {copy.addFirst}
      </Button>
    </div>
  {:else}
    <div class="space-y-3">
      {#each rules as rule, index (keys[index])}
        {@const id = `${uid}-${keys[index]}`}
        {@const issue = rowErrors[index]}
        {@const pattern = typeof rule?.pattern === 'string' ? rule.pattern : ''}
        {@const replacement = rule?.replacement}
        {@const custom = replacement !== undefined}
        {@const isDeleteMode = custom && replacement === ''}
        {@const stepNumber = String(index + 1).padStart(2, '0')}

        <PanelCard
          corners={false}
          headless
          variant="flat"
          flush
          class="rule-card {issue ? 'border-red-500/60' : ''}"
        >
          <!-- Rule Step Header Bar -->
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-carbon-600/80 bg-carbon-900/70 px-3.5 py-2">
            <div class="flex flex-wrap items-center gap-2.5">
              <h4
                id={`${id}-position`}
                tabindex="-1"
                class="inline-flex items-center gap-1.5 font-mono text-xs font-bold uppercase tracking-command text-zinc-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500"
              >
                <span class="inline-flex h-5 min-w-[26px] items-center justify-center border {issue ? 'border-red-500/70 bg-red-500/15 text-red-300' : 'border-nexus-500/50 bg-nexus-500/15 text-nexus-300'} px-1 text-[10px]">
                  #{stepNumber}
                </span>
                <span class="sr-only">{copy.rule} {index + 1}</span>
              </h4>

              {#if issue !== 'invalidRule'}
                <SegmentedControl
                  options={types}
                  value={rule?.type}
                  ariaLabel={copy.kind}
                  class="min-h-[36px] sm:min-h-0"
                  onchange={type => update(index, { type })}
                />
              {/if}
            </div>

            <div class="flex w-full items-center justify-between gap-2 sm:w-auto sm:justify-end">
              <div class="flex items-center gap-1.5">
                {#if issue}
                  <StatusBadge variant="fault">{copy.ruleError}</StatusBadge>
                {/if}
                {#if issue !== 'invalidRule'}
                  <StatusBadge variant={!custom ? 'muted' : isDeleteMode ? 'standby' : 'info'}>
                    {!custom ? copy.modeDefault : isDeleteMode ? copy.modeDelete : copy.modeCustom}
                  </StatusBadge>
                {/if}
              </div>

              <div class="flex items-center gap-1">
                {#each [{ key: 'up', icon: ArrowUp, direction: -1 }, { key: 'down', icon: ArrowDown, direction: 1 }] as action (action.key)}
                  {@const text = `${action.direction < 0 ? copy.up : copy.down} · ${copy.rule} ${index + 1}`}
                  <Button
                    variant="ghost"
                    size="icon"
                    class="h-[36px] w-[36px] sm:h-[30px] sm:w-[30px]"
                    aria-label={text}
                    title={text}
                    disabled={index + action.direction < 0 || index + action.direction >= rules.length}
                    onclick={() => move(index, action.direction)}
                  >
                    <action.icon class="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                {/each}
                <Button
                  variant="ghost"
                  size="icon"
                  class="h-[36px] w-[36px] text-zinc-400 hover:border-red-500 hover:bg-red-500/10 hover:text-red-300 sm:h-[30px] sm:w-[30px]"
                  aria-label={`${copy.remove} · ${copy.rule} ${index + 1}`}
                  title={copy.remove}
                  onclick={() => remove(index)}
                >
                  <Trash2 class="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
          </div>

          <!-- Rule Body: Match -> Replacement Flow -->
          <div class="p-3.5">
            {#if issue === 'invalidRule'}
              <div class="flex items-center gap-2 text-sm text-red-300">
                <AlertCircle class="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{copy.invalidRule}</span>
              </div>
            {:else}
              {#if issue === 'invalidType'}
                <p class="mb-2 text-sm text-red-300">{copy.invalidType}</p>
              {/if}

              <div class="rule-flow">
                <!-- Left column: Match Pattern -->
                <div class="min-w-0 space-y-1.5">
                  <div class="flex min-h-[36px] flex-wrap items-center justify-between gap-2">
                    <label id={`${id}-pattern-label`} class="nx-field-label" for={`${id}-pattern`}>
                      {copy.pattern}
                    </label>
                    <span class="font-mono text-[10px] text-zinc-500">
                      {rule?.type === 'regex' ? copy.re2 : copy.literalHint}
                    </span>
                  </div>
                  <Textarea
                    id={`${id}-pattern`}
                    rows={2}
                    class="min-h-[66px] resize-y {issue === 'invalidPattern' ? 'border-red-500 focus-visible:border-red-400 focus-visible:ring-red-500/40' : ''}"
                    value={pattern}
                    placeholder={rule?.type === 'regex' ? copy.patternPlaceholderRegex : copy.patternPlaceholderLiteral}
                    spellcheck={false}
                    aria-required="true"
                    aria-invalid={issue === 'invalidPattern'}
                    aria-labelledby={`${id}-position ${id}-pattern-label`}
                    aria-describedby={issue === 'invalidPattern' ? `${id}-pattern-help` : undefined}
                    oninput={event => update(index, { pattern: (event.target as HTMLTextAreaElement).value })}
                  />
                  {#if issue === 'invalidPattern'}
                    <p id={`${id}-pattern-help`} class="flex items-center gap-1.5 text-xs text-red-300">
                      <AlertCircle class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {!pattern.length ? copy.required : pattern.length > MAX_REDACTION_FIELD_LENGTH ? copy.tooLong : copy.invalidPattern}
                      </span>
                    </p>
                  {/if}
                </div>

                <!-- Center connector arrow -->
                <div class="rule-arrow" aria-hidden="true">
                  <span class="rule-arrow-badge flex h-7 w-7 items-center justify-center border border-carbon-600 bg-carbon-900 text-nexus-400">
                    <ArrowRight class="h-3.5 w-3.5" />
                  </span>
                </div>

                <!-- Right column: Replacement Output -->
                <div class="min-w-0 space-y-1.5">
                  <div class="flex min-h-[36px] items-center justify-between gap-2">
                    <label
                      id={`${id}-replacement-label`}
                      class="nx-field-label"
                      for={custom ? `${id}-replacement` : `${id}-custom`}
                    >
                      {copy.replacement}
                    </label>
                    <div class="-mr-2 flex items-center gap-1">
                      <label for={`${id}-custom`} class="cursor-pointer font-mono text-[10px] uppercase tracking-command text-zinc-400">
                        {copy.custom}
                      </label>
                      <IndustrialToggle
                        id={`${id}-custom`}
                        label={copy.custom}
                        checked={custom}
                        onchange={enabled => setCustom(index, enabled)}
                      />
                    </div>
                  </div>

                  {#if custom}
                    <Textarea
                      id={`${id}-replacement`}
                      rows={2}
                      class="min-h-[66px] resize-y {issue === 'invalidReplacement' ? 'border-red-500 focus-visible:border-red-400 focus-visible:ring-red-500/40' : isDeleteMode ? 'border-amber-500/50' : ''}"
                      spellcheck={false}
                      placeholder={copy.replacementPlaceholder}
                      value={typeof replacement === 'string' ? replacement : ''}
                      aria-labelledby={`${id}-position ${id}-replacement-label`}
                      aria-invalid={issue === 'invalidReplacement'}
                      aria-describedby={`${id}-replacement-help`}
                      oninput={event => update(index, { replacement: (event.target as HTMLTextAreaElement).value })}
                    />
                    <p
                      id={`${id}-replacement-help`}
                      class="text-xs {issue === 'invalidReplacement' ? 'text-red-300' : isDeleteMode ? 'text-amber-300' : 'text-zinc-400'}"
                    >
                      {issue === 'invalidReplacement'
                        ? typeof replacement === 'string' && replacement.length > MAX_REDACTION_FIELD_LENGTH ? copy.tooLong : copy.invalidReplacement
                        : isDeleteMode ? copy.emptyModeHint : copy.customHint}
                    </p>
                  {:else}
                    <div class="flex min-h-[66px] flex-col justify-center gap-1 border border-dashed border-carbon-500 bg-carbon-950/70 px-3 py-2">
                      <div class="flex items-center gap-2">
                        <span class="border border-nexus-500/40 bg-nexus-500/10 px-2 py-0.5 font-mono text-xs font-medium text-nexus-300">
                          {DEFAULT_REDACTION_REPLACEMENT}
                        </span>
                      </div>
                      <p class="text-xs text-zinc-500">{copy.defaultCaption}</p>
                    </div>
                  {/if}
                </div>
              </div>
            {/if}
          </div>
        </PanelCard>
      {/each}
    </div>

    {#if rules.length >= MAX_REDACTION_RULES}
      <p class="text-xs {rules.length > MAX_REDACTION_RULES ? 'text-red-300' : 'text-zinc-400'}">
        {rules.length > MAX_REDACTION_RULES ? copy.overLimit : copy.limit}
      </p>
    {:else if rules.length >= 2}
      <button
        type="button"
        class="flex w-full items-center justify-center gap-2 border border-dashed border-carbon-500 bg-carbon-900/40 px-3 py-2.5 font-mono text-[11px] font-semibold uppercase tracking-command text-zinc-400 transition-colors hover:border-nexus-500 hover:bg-nexus-500/5 hover:text-nexus-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
        onclick={add}
      >
        <Plus class="h-3.5 w-3.5" aria-hidden="true" />
        {copy.add} ({rules.length} / {MAX_REDACTION_RULES})
      </button>
    {/if}
  {/if}
</section>

<style>
  .rule-flow {
    display: grid;
    min-width: 0;
    gap: 10px;
  }

  .rule-arrow {
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .rule-arrow-badge {
    transform: rotate(90deg);
  }

  @media (min-width: 768px) {
    .rule-flow {
      grid-template-columns: minmax(0, 1fr) 28px minmax(0, 1fr);
      gap: 12px;
      align-items: start;
    }

    .rule-arrow {
      padding-top: 60px;
    }

    .rule-arrow-badge {
      transform: none;
    }
  }
</style>
