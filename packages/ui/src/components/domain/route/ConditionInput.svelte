<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { _, isLoading } from '$i18n';
  import StatusDot from '$components/industrial/StatusDot.svelte';
  import { listRoutingConditions, type RoutingConditionItem } from '$api/routing-conditions';
  import { buildConditionSuggestions, composeFieldExpression, countUnclosedParens, expectedSlotKind, findMatchingParenIndex, formatFieldTokenValue, parseConditionTokens, serializeConditionTokens, tokenToExpression, unwrapTemplateExpression, validateConditionExpression, type ConditionStage, type ConditionSuggestion, type ConditionToken, type FieldOperator } from './condition-expression';

  let {
    value = $bindable(''), placeholder = '', testid = 'upstream-condition-input', ariaLabelledBy, onchange,
  }: { value?: string; placeholder?: string; testid?: string; ariaLabelledBy?: string; onchange?: (next: string) => void } = $props();

  let tokens = $state<ConditionToken[]>(parseConditionTokens(untrack(() => value)));
  let conditions = $state<RoutingConditionItem[]>([]);
  let sourceMode = $state(false);
  let draft = $state('');
  let editing = $state<number | null>(null);
  let editingOriginal = $state<ConditionToken | null>(null);
  let activeIndex = $state(0);
  let menuOpen = $state(false);
  let stage = $state<ConditionStage>('condition');
  let fieldDraft = $state('');
  let operatorDraft = $state<FieldOperator>('===');
  let error = $state(validateConditionExpression(untrack(() => value)).code);
  let navigated = $state(false);
  let hoveredParen = $state<number | null>(null);
  const buildingField = $derived(editing === null && (stage === 'operator' || stage === 'value'));
  const contentPresent = $derived(sourceMode ? draft.trim().length > 0 : tokens.length > 0 || buildingField || draft.trim().length > 0);
  const activeOption = $derived(menuOpen && suggestions[activeIndex] ? `${editorId}-option-${activeIndex}` : undefined);
  let tailInput = $state<HTMLInputElement>();
  let editInput = $state<HTMLInputElement>();
  let sourceInput = $state<HTMLInputElement>();
  let actions = $state<HTMLDivElement>();
  let menuRoot = $state<HTMLDivElement>();
  let lastEmitted = untrack(() => value);
  const editorId = $props.id();

  const suggestions = $derived.by(() => buildConditionSuggestions({
    stage, query: stage === 'operator' && draft === fieldDraft ? '' : draft, field: fieldDraft, conditions,
    unclosedParens: countUnclosedParens(tokens),
  }));
  const customValue = $derived(stage === 'value' && draft.trim() && !suggestions.some(item => item.value === draft.trim()) ? draft.trim() : '');
  const errorMessage = $derived(error && !$isLoading ? $_(`conditionEditor.${error}`) : undefined);
  const sourceValue = $derived(serializeConditionTokens(tokens));

  $effect(() => {
    const incoming = value ?? '';
    if (incoming !== lastEmitted) {
      lastEmitted = incoming; tokens = parseConditionTokens(incoming); draft = sourceMode ? incoming : '';
      editing = null; editingOriginal = null; stage = expectedSlotKind(tokens); menuOpen = false;
      error = validateConditionExpression(incoming).code;
    }
  });
  function emit(nextTokens: ConditionToken[]) {
    tokens = nextTokens;
    const next = serializeConditionTokens(nextTokens);
    lastEmitted = next; value = next; onchange?.(next);
    const result = validateConditionExpression(next); error = result.code;
  }
  function focusTail() {
    editing = null; menuOpen = true; stage = expectedSlotKind(tokens); draft = '';
    requestAnimationFrame(() => tailInput?.focus());
  }
  async function clearExpression() {
    draft = '';
    editing = null;
    editingOriginal = null;
    stage = 'condition';
    fieldDraft = '';
    operatorDraft = '===';
    menuOpen = false;
    navigated = false;
    emit([]);
    await tick();
    if (sourceMode) sourceInput?.focus();
    else { tailInput?.focus(); menuOpen = false; }
  }

  async function toggleSourceMode() {
    if (sourceMode) {
      const source = draft;
      draft = ''; sourceMode = false;
      emit(parseConditionTokens(source));
      stage = expectedSlotKind(tokens);
      return;
    }

    if (editing !== null) closeEdit(draft);
    if (buildingField || draft.trim()) {
      const fragment = buildingField
        ? stage === 'value' && draft.trim()
          ? composeFieldExpression(fieldDraft, operatorDraft, draft)
          : [fieldDraft, stage === 'value' ? operatorDraft : '', draft === fieldDraft ? '' : draft.trim()].filter(Boolean).join(' ')
        : unwrapTemplateExpression(draft);
      draft = serializeConditionTokens([...tokens, ...parseConditionTokens(fragment)]);
    } else draft = sourceValue;
    error = validateConditionExpression(draft).code;
    stage = 'condition'; fieldDraft = ''; operatorDraft = '===';
    sourceMode = true; menuOpen = false;
    await tick();
    sourceInput?.focus();
  }

  function startEdit(index: number) {
    editingOriginal = tokens[index] ?? null; editing = index; draft = tokenToExpression(tokens[index]!);
    stage = 'condition'; activeIndex = 0; menuOpen = true;
    requestAnimationFrame(() => { editInput?.focus(); editInput?.select(); });
  }
  function cancelEdit() {
    if (editing === null || !editingOriginal) return;
    const next = [...tokens]; next[editing] = editingOriginal; tokens = next;
    editing = null; editingOriginal = null; draft = ''; menuOpen = false;
    error = validateConditionExpression(serializeConditionTokens(next)).code;
  }
  function closeEdit(raw: string) {
    if (editing === null) return;
    const before = tokens.slice(0, editing), after = tokens.slice(editing + 1);
    const parsed = raw.trim() ? parseConditionTokens(raw) : [];
    editing = null; editingOriginal = null; draft = ''; menuOpen = false; emit([...before, ...parsed, ...after]);
  }
  function append(next: ConditionToken[]) {
    draft = ''; emit([...tokens, ...next]); menuOpen = true; stage = expectedSlotKind(tokens);
    requestAnimationFrame(() => tailInput?.focus());
  }
  function acceptSuggestion(item: ConditionSuggestion) {
    navigated = false; activeIndex = 0;
    if (editing !== null) { closeEdit(item.value); return; }
    if (item.kind === 'paren') { append([{ kind: 'paren', value: item.value as '(' | ')', depth: countUnclosedParens(tokens) }]); return; }
    if (item.kind === 'logic') { append([{ kind: 'logic', op: item.value as '&&' | '||' }]); return; }
    if (item.kind === 'plugin') { append(parseConditionTokens(item.value)); return; }
    if (item.kind === 'field') {
      fieldDraft = item.value;
      stage = 'operator'; draft = ''; menuOpen = true; requestAnimationFrame(() => tailInput?.focus()); return;
    }
    if (stage === 'operator') {
      if (item.value === '!= null') { append(parseConditionTokens(`${fieldDraft} != null`)); return; }
      if (item.value === '=== true' || item.value === '=== false') { append(parseConditionTokens(`${fieldDraft} ${item.value}`)); return; }
      operatorDraft = item.value as FieldOperator; stage = 'value'; draft = ''; menuOpen = true;
      requestAnimationFrame(() => tailInput?.focus()); return;
    }
    if (stage === 'value') append(parseConditionTokens(composeFieldExpression(fieldDraft, operatorDraft, item.value)));
  }
  function commitDraft(raw: string) {
    if (!raw.trim()) { menuOpen = false; return; }
    if (stage === 'operator') {
      const operator = raw.trim() as FieldOperator;
      if (operator === 'exists') { append(parseConditionTokens(`${fieldDraft} != null`)); return; }
      if (operator === '===' || operator === '!==' || operator === 'startsWith' || operator === 'includes') {
        operatorDraft = operator; stage = 'value'; draft = ''; menuOpen = true; return;
      }
    }
    if (stage === 'value') { append(parseConditionTokens(composeFieldExpression(fieldDraft, operatorDraft, raw))); return; }
    emit([...tokens, ...parseConditionTokens(raw)]); draft = ''; menuOpen = false;
  }
  function onInput(next: string) {
    draft = next; navigated = false; activeIndex = 0;
    if (stage === 'operator') {
      const operator = next.trim();
      if (/\s$/.test(next) && (operator === '===' || operator === '!==' || operator === 'startsWith' || operator === 'includes')) {
        operatorDraft = operator; stage = 'value'; draft = ''; menuOpen = true;
      }
      return;
    }
    if (stage === 'value') return;
    if (next === '(' || next === ')' || next === '&&' || next === '||') {
      append(next === '&&' || next === '||' ? [{ kind: 'logic', op: next }] : [{ kind: 'paren', value: next, depth: countUnclosedParens(tokens) }]); return;
    }
    if (/^(?:&&|\|\|)\s+$/.test(next)) { append(parseConditionTokens(next)); return; }
    const looksLikeField = /\s$/.test(next) && /^(?:body\.[\w$.]+|url\.[\w$.]+|method|stream|request\.[\w$.]+|headers\[["'][^"']*["']\]|env\[["'][^"']*["']\])$/.test(next.trim());
    if (looksLikeField && stage === 'condition') { fieldDraft = next.trim(); stage = 'operator'; draft = ''; }
    menuOpen = true;
  }
  function onKeydown(event: KeyboardEvent, editingInput = false) {
    if (event.isComposing) return;
    const stepped = stage === 'operator' || stage === 'value';
    if (!editingInput && stepped && (event.key === 'Escape' || (event.key === 'Backspace' && !draft))) {
      event.preventDefault(); event.stopPropagation();
      stage = stage === 'value' ? 'operator' : expectedSlotKind(tokens);
      navigated = false; activeIndex = 0; draft = ''; return;
    }
    if (event.key === 'Escape') {
      if (editingInput || menuOpen) event.stopPropagation();
      if (editingInput) { cancelEdit(); requestAnimationFrame(() => tailInput?.focus()); }
      else menuOpen = false;
      return;
    }
    if (event.key === 'Backspace' && !editingInput && !draft && tokens.length) {
      event.preventDefault(); startEdit(tokens.length - 1); return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!suggestions.length) return;
      event.preventDefault(); menuOpen = true;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      activeIndex = (navigated ? activeIndex + delta + suggestions.length : delta === 1 ? 0 : suggestions.length - 1) % suggestions.length;
      navigated = true;
      requestAnimationFrame(() => document.getElementById(`${editorId}-option-${activeIndex}`)?.scrollIntoView({ block: 'nearest' }));
      return;
    }
    const candidate = menuOpen ? suggestions[activeIndex] : undefined;
    if (event.key === 'Tab' && !event.shiftKey && candidate) {
      event.preventDefault(); acceptSuggestion(candidate); return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (navigated && candidate) { acceptSuggestion(candidate); return; }
    if (editingInput) { closeEdit(draft); requestAnimationFrame(() => tailInput?.focus()); return; }
    const parsed = parseConditionTokens(draft);
    if (candidate && (!draft.trim() || (!stepped && parsed.length === 1 && parsed[0]?.kind === 'raw' && !validateConditionExpression(draft).valid))) {
      acceptSuggestion(candidate); return;
    }
    commitDraft(draft);
  }
  function removeToken(index: number) { emit(tokens.filter((_, itemIndex) => itemIndex !== index)); }
  function toggleLogic(index: number) {
    emit(tokens.map((token, itemIndex) => itemIndex === index && token.kind === 'logic'
      ? { kind: 'logic' as const, op: token.op === '&&' ? '||' as const : '&&' as const } : token));
  }
  function onBlurTail(event: FocusEvent) {
    if (sourceMode) return;
    const next = event.relatedTarget as Node | null;
    if (next && menuRoot?.contains(next)) return;
    if (next && actions?.contains(next)) { menuOpen = false; return; }
    if (editing !== null) return;
    if (draft.trim()) commitDraft(draft);
    menuOpen = false;
  }
  onMount(() => {
    const controller = new AbortController();
    void listRoutingConditions(controller.signal).then(items => { if (!controller.signal.aborted) conditions = items; })
      .catch(() => { if (!controller.signal.aborted) conditions = []; });
    return () => controller.abort();
  });
  function onTailPointerDown(event: PointerEvent) {
    if (event.target === event.currentTarget && !sourceMode) {
      event.preventDefault();
      tailInput?.focus();
    }
  }
  function stageLabelKey() {
    return stage === 'operator' ? 'stageOperator' : stage === 'value' ? 'stageValue' : stage === 'logic' ? 'stageLogic' : 'stageCondition';
  }
  function tokenTone(token: ConditionToken, partner: number | null, parenActive: boolean): string {
    if (token.kind === 'logic') return token.op === '&&'
      ? 'border-nexus-500/50 bg-nexus-500/15 text-nexus-300 hover:border-nexus-400 hover:bg-nexus-500/25'
      : 'border-carbon-500 bg-carbon-800 text-zinc-100 hover:border-nexus-400 hover:text-nexus-200';
    if (token.kind === 'paren') return partner === null ? 'border-amber-500/70 bg-amber-500/15 text-amber-300'
      : parenActive ? 'border-nexus-500/70 bg-nexus-500/20 text-nexus-200'
        : 'border-carbon-500 bg-carbon-800 text-nexus-300 hover:border-nexus-500/60 hover:bg-carbon-700/80';
    if (token.kind === 'raw') return 'border-dashed border-carbon-500 bg-carbon-950/70 text-zinc-200 hover:border-nexus-400/70 hover:bg-carbon-800/80';
    if (token.kind === 'field') return 'border-carbon-600 bg-carbon-800/90 text-zinc-100 hover:border-carbon-400 hover:bg-carbon-800';
    const item = conditions.find(condition => condition.plugin === token.plugin && condition.key === token.key);
    const stripe = !item || !item.enabled ? 'border-l-zinc-500' : item.status === 'active' ? 'border-l-emerald-500' : item.status === 'exhausted' ? 'border-l-red-500' : item.status === 'unknown' ? 'border-l-amber-500' : 'border-l-zinc-500';
    return `border-carbon-500/80 border-l-2 ${stripe} bg-carbon-800/95 text-zinc-100 hover:border-carbon-400 hover:bg-carbon-700/85`;
  }
  function statusWord(status: string | undefined, enabled: boolean): string {
    if ($isLoading) return '';
    if (!enabled) return $_('conditionEditor.disabled');
    return status === 'active' ? $_('conditionEditor.available') : status === 'exhausted' ? $_('conditionEditor.exhausted') : $_('conditionEditor.unknown');
  }
</script>

<div class="relative" data-testid={`${testid}-editor`}>
  <div title={errorMessage} class="group/input flex min-h-control-md items-center gap-1 overflow-visible border bg-carbon-900 pr-1 transition-colors duration-150 focus-within:ring-1 {error ? 'border-red-500 focus-within:border-red-500 focus-within:ring-red-500' : 'border-carbon-500 focus-within:border-nexus-500 focus-within:ring-nexus-500'}">
    {#if !sourceMode}
      <div class="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 py-1 pr-1 {tokens.length || buildingField ? 'pl-1.5' : 'pl-3'}" onpointerdown={onTailPointerDown} role="group" aria-labelledby={ariaLabelledBy}>
        {#each tokens as token, index (index)}
          {@const partner = token.kind === 'paren' ? findMatchingParenIndex(tokens, index) : null}
          {@const parenActive = token.kind === 'paren' && (hoveredParen === index || partner === hoveredParen)}
          {#if editing === index}
            <input bind:this={editInput} class="condition-inline-input h-6 min-w-10 max-w-full border border-nexus-500 bg-carbon-950 px-1.5 font-mono text-xs text-zinc-50 outline-none focus-visible:ring-0" value={draft}
              aria-label={$isLoading ? '' : $_('conditionEditor.edit', { values: { value: tokenToExpression(token) } })} role="combobox" aria-invalid={!!error} aria-describedby={errorMessage ? `${editorId}-error` : undefined} aria-expanded={menuOpen} aria-controls={`${editorId}-suggestions`} aria-activedescendant={activeOption} spellcheck="false" autocomplete="off" autocapitalize="none" autocorrect="off"
              oninput={(event) => { draft = event.currentTarget.value; navigated = false; activeIndex = 0; menuOpen = true; }} onkeydown={(event) => onKeydown(event, true)} onblur={(event) => {
                if (sourceMode) return;
                const next = event.relatedTarget as Node | null;
                if (next && (menuRoot?.contains(next) || actions?.contains(next))) return;
                closeEdit(draft);
              }} />
          {:else}
            {@const removeLabel = $isLoading ? '' : $_('conditionEditor.delete', { values: { value: tokenToExpression(token) } })}
            <span role="group" class="group relative inline-flex h-6 max-w-full items-center border transition-colors duration-150 {tokenTone(token, partner, parenActive)}" onmouseenter={() => { if (token.kind === 'paren') hoveredParen = index; }} onmouseleave={() => { if (token.kind === 'paren') hoveredParen = null; }}>
              <button type="button" class="inline-flex h-full max-w-full items-center gap-1.5 border-0 bg-transparent text-current focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-nexus-500 {token.kind === 'logic' || token.kind === 'paren' ? 'min-w-6 justify-center px-1.5 font-mono text-xs font-semibold' : token.kind === 'raw' || token.kind === 'field' ? 'min-w-0 px-2 font-mono text-xs' : 'min-w-0 px-2 font-sans text-xs font-medium'} leading-none" title={token.kind === 'logic' && !$isLoading ? $_('conditionEditor.toggleLogicHint') : tokenToExpression(token)} onclick={() => token.kind === 'logic' ? toggleLogic(index) : startEdit(index)} aria-label={$isLoading ? '' : token.kind === 'logic' ? $_('conditionEditor.toggleLogic', { values: { value: token.op } }) : $_('conditionEditor.edit', { values: { value: tokenToExpression(token) } })}>
                {#if token.kind === 'plugin'}
                  {@const item = conditions.find(condition => condition.plugin === token.plugin && condition.key === token.key)}
                  <StatusDot status={!item || !item.enabled ? 'idle' : item.status === 'active' ? 'ok' : item.status === 'exhausted' ? 'danger' : item.status === 'unknown' ? 'warn' : 'idle'} />
                  {#if token.negated}<span class="inline-flex shrink-0 items-center border border-amber-500/40 bg-amber-500/15 px-1 py-0.5 font-mono text-2xs leading-none text-amber-300">{$_('conditionEditor.negated')}</span>{/if}
                  <span class="truncate text-zinc-100">{item?.label ?? token.plugin + ':' + token.key}</span>
                {:else if token.kind === 'field'}
                  {#if token.negated}<span class="font-semibold text-amber-300">!</span>{/if}
                  <span class="font-mono text-xs truncate text-zinc-300">{token.field}</span>
                  <span class="inline-flex shrink-0 items-center border border-carbon-600/80 bg-carbon-950/90 px-1 py-0.5 font-mono text-2xs leading-none text-nexus-300">{token.op === 'startsWith' ? $_('conditionEditor.opPrefixShort') : token.op === 'includes' ? $_('conditionEditor.opIncludesShort') : token.op === 'exists' ? $_('conditionEditor.opExistsShort') : token.op}</span>
                  {#if token.op !== 'exists'}<span class="font-mono text-xs font-medium truncate text-zinc-50">{formatFieldTokenValue(token)}</span>{/if}
                {:else if token.kind === 'logic'}
                  {token.op}
                {:else if token.kind === 'paren'}
                  {token.value}
                {:else}
                  <span class="font-mono text-2xs uppercase tracking-industrial text-zinc-500">{$_('conditionEditor.rawTag')}</span>
                  <span class="font-mono text-xs truncate text-zinc-200">{token.text}</span>
                {/if}
              </button>
              <button type="button" class="pointer-events-none absolute -right-1.5 -top-1.5 z-10 inline-flex size-4 items-center justify-center rounded-full border border-carbon-500 bg-carbon-900 text-zinc-300 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 hover:bg-carbon-600 hover:text-zinc-50 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-nexus-500" aria-label={removeLabel} title={removeLabel} onmousedown={(event) => event.preventDefault()} onclick={() => removeToken(index)}>
                <svg viewBox="0 0 12 12" class="h-2.5 w-2.5" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path stroke-linecap="round" d="m3 3 6 6m0-6L3 9" /></svg>
              </button>
            </span>
          {/if}
        {/each}
        <span class="inline-flex min-h-6 min-w-0 max-w-full items-center gap-1 {buildingField ? 'flex-wrap border border-nexus-500/70 bg-carbon-950/70 px-1.5' : 'flex-1'}">
          {#if buildingField}
            <span class="font-mono text-xs text-zinc-300">{fieldDraft}</span>
            {#if stage === 'value'}<span class="inline-flex shrink-0 items-center border border-carbon-600/80 bg-carbon-950/90 px-1 py-0.5 font-mono text-2xs leading-none text-nexus-300">{operatorDraft === 'startsWith' ? $_('conditionEditor.opPrefixShort') : operatorDraft === 'includes' ? $_('conditionEditor.opIncludesShort') : operatorDraft}</span>{/if}
          {/if}
          <input bind:this={tailInput} type="text" class="condition-inline-input h-6 min-w-10 max-w-full flex-1 border-0 bg-transparent px-0 font-mono text-sm font-normal text-zinc-200 placeholder:text-zinc-400 placeholder:font-normal outline-none focus-visible:ring-0" data-testid={testid} aria-labelledby={ariaLabelledBy} aria-label={$isLoading ? '' : $_('conditionEditor.input')} placeholder={buildingField ? '…' : tokens.length === 0 ? placeholder || ($isLoading ? '' : $_('conditionEditor.placeholder')) : ''} value={editing === null ? draft : ''} role="combobox" aria-invalid={!!error} aria-describedby={errorMessage ? `${editorId}-error` : undefined} aria-expanded={menuOpen} aria-controls={`${editorId}-suggestions`} aria-activedescendant={activeOption} spellcheck="false" autocomplete="off" autocapitalize="none" autocorrect="off" onfocus={() => { if (!menuOpen) { stage = expectedSlotKind(tokens); menuOpen = true; } }} oninput={(event) => onInput(event.currentTarget.value)} onkeydown={(event) => onKeydown(event)} onblur={onBlurTail} />
        </span>
      </div>
    {:else}
      <input bind:this={sourceInput} type="text" bind:value={draft} data-testid={testid} aria-labelledby={ariaLabelledBy} aria-label={$isLoading ? '' : $_('conditionEditor.input')} aria-invalid={!!error} aria-describedby={errorMessage ? `${editorId}-error` : undefined} placeholder={placeholder || ($isLoading ? '' : $_('conditionEditor.placeholder'))} spellcheck="false" autocomplete="off" autocapitalize="none" autocorrect="off" class="h-6 min-w-0 flex-1 border-0 bg-transparent pl-3 pr-1 py-0 font-mono text-sm font-normal text-zinc-200 placeholder:text-zinc-400 placeholder:font-normal outline-none focus-visible:ring-0"
        oninput={(event) => { error = validateConditionExpression(event.currentTarget.value).code; }}
        onkeydown={(event) => {
          if (event.key === 'Enter' && !event.isComposing) {
            event.preventDefault();
            if (validateConditionExpression(draft).valid) emit(parseConditionTokens(draft));
          }
        }}
        onblur={(event) => {
          const next = event.relatedTarget as Node | null;
          if (next && actions?.contains(next)) return;
          if (sourceMode && validateConditionExpression(draft).valid) emit(parseConditionTokens(draft));
        }} />
    {/if}
    <div bind:this={actions} class="flex shrink-0 items-center gap-0.5">
      {#if contentPresent}
        <button type="button" data-testid={`${testid}-clear`} aria-label={$isLoading ? '' : $_('conditionEditor.clear')} title={$isLoading ? '' : $_('conditionEditor.clear')} class="pointer-events-none inline-flex size-6 items-center justify-center text-zinc-400 opacity-0 group-hover/input:pointer-events-auto group-hover/input:opacity-100 group-focus-within/input:pointer-events-auto group-focus-within/input:opacity-100 hover:bg-carbon-800 hover:text-zinc-100 focus-visible:outline focus-visible:outline-1 focus-visible:outline-nexus-500" onmousedown={(event) => event.preventDefault()} onclick={clearExpression}>
          <svg viewBox="0 0 24 24" class="size-3.5" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path stroke-linecap="round" d="m9.5 9.5 5 5m0-5-5 5"/></svg>
        </button>
      {/if}
      <button type="button" data-testid={`${testid}-mode-toggle`} aria-label={$isLoading ? '' : $_('conditionEditor.source')} title={$isLoading ? '' : $_('conditionEditor.source')} aria-pressed={sourceMode} class="inline-flex size-6 items-center justify-center border focus-visible:outline focus-visible:outline-1 focus-visible:outline-nexus-500 {sourceMode ? 'border-nexus-500/60 bg-nexus-500/15 text-nexus-300' : 'border-transparent text-zinc-400 hover:bg-carbon-800 hover:text-zinc-100'}" onmousedown={(event) => event.preventDefault()} onclick={toggleSourceMode}>
        <svg viewBox="0 0 24 24" class="size-3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m8 7-5 5 5 5m8-10 5 5-5 5m-2-12-4 14"/></svg>
      </button>
    </div>
  </div>
  <span class="sr-only" role="status" id={`${editorId}-error`}>{errorMessage ?? ''}</span>
  {#if menuOpen && !sourceMode && (suggestions.length || customValue)}
    <div bind:this={menuRoot} id={`${editorId}-suggestions`} role="listbox" class="absolute left-0 top-full z-50 mt-1.5 w-full overflow-hidden border border-carbon-500 bg-carbon-900 shadow-industrial">
      <div class="flex items-center justify-between gap-3 border-b border-carbon-700 bg-carbon-950/90 px-2.5 py-1.5 font-mono text-2xs uppercase tracking-command text-zinc-400"><span>{$_(`conditionEditor.${stageLabelKey()}`)}{(stage === 'operator' || stage === 'value') ? ` · ${fieldDraft}` : ''}</span><span class="text-zinc-500">{suggestions.length}</span></div>
      <div class="max-h-60 overflow-y-auto p-1">
        {#each suggestions as item, index (`${item.kind}:${item.value}:${index}`)}
          {@const previous = suggestions[index - 1]}
          {@const sectionKey = item.kind === 'paren' ? 'sectionLogic' : item.kind === 'field' ? 'sectionField' : item.kind === 'plugin' ? 'sectionPlugin' : ''}
          {@const previousKey = previous?.kind === 'paren' ? 'sectionLogic' : previous?.kind === 'field' ? 'sectionField' : previous?.kind === 'plugin' ? 'sectionPlugin' : ''}
          {#if stage === 'condition' && sectionKey && sectionKey !== previousKey}<div role="presentation" class="px-2.5 pt-2 pb-1 font-mono text-2xs uppercase tracking-command text-zinc-500">{$_(`conditionEditor.${sectionKey}`)}</div>{/if}
          <button type="button" role="option" tabindex="-1" id={`${editorId}-option-${index}`} aria-selected={activeIndex === index} class="group flex w-full items-center justify-between gap-3 border-l-2 px-2.5 py-2 text-left transition-colors duration-150 {activeIndex === index ? 'border-l-nexus-500 bg-carbon-700 text-zinc-50' : 'border-l-transparent bg-transparent text-zinc-300 hover:bg-carbon-800 hover:text-zinc-100'} focus-visible:outline focus-visible:outline-1 focus-visible:outline-nexus-500" onmousedown={(event) => event.preventDefault()} onclick={() => acceptSuggestion(item)}>
            {#if item.kind === 'plugin'}
              <span class="flex min-w-0 items-center gap-2">{#if item.enabled && item.status === 'active'}<StatusDot status="ok" />{:else if item.enabled && item.status === 'exhausted'}<StatusDot status="danger" />{:else if item.enabled && item.status === 'unknown'}<StatusDot status="warn" />{:else}<StatusDot status="idle" />{/if}{#if item.negated}<span class="font-mono text-2xs text-amber-300">!</span>{/if}<span class="truncate text-sm">{item.negated ? item.label.replace(/^!\s*/, '') : item.label}</span><span class="shrink-0 font-mono text-2xs text-zinc-500">{statusWord(item.status, item.enabled ?? false)}</span></span>
              <span class="min-w-0 truncate font-mono text-2xs text-zinc-400">{item.plugin} · {item.key}</span>
            {:else if item.kind === 'field'}
              <span class="min-w-0 truncate font-mono text-xs text-zinc-100">{item.value}</span><span class="shrink-0 text-xs text-zinc-400">{item.descriptionKey ? $_(`conditionEditor.${item.descriptionKey}`) : ''}</span>
            {:else if item.kind === 'logic'}
              <span class="inline-flex items-center gap-2 font-mono text-xs font-semibold text-zinc-100">{item.value}<span class="font-sans text-xs font-normal text-zinc-400">{item.labelKey && !$isLoading ? $_(`conditionEditor.${item.labelKey}`) : item.label}</span></span><span class="text-xs text-zinc-400">{$_(item.value === '&&' ? 'conditionEditor.logicAndDesc' : 'conditionEditor.logicOrDesc')}</span>
            {:else if item.kind === 'paren'}
              <span class="font-mono text-sm font-semibold text-nexus-300">{item.value}</span><span class="text-xs text-zinc-400">{item.value === '(' ? $_('conditionEditor.groupStart') : $_('conditionEditor.groupEnd')}</span>
            {:else}
              <span class="min-w-0 truncate font-mono text-xs text-zinc-100">{item.labelKey && !$isLoading ? $_(`conditionEditor.${item.labelKey}`) : item.label || item.value}</span><span class="shrink-0 font-mono text-2xs text-zinc-500">{item.kind === 'value' ? $_('conditionEditor.presetValue') : item.value}</span>
            {/if}
          </button>
        {/each}
        {#if customValue}
          <button type="button" role="option" aria-selected={false} tabindex="-1" class="flex w-full items-center justify-between gap-3 px-2.5 py-2 text-left text-sm text-zinc-200 hover:bg-carbon-800" onmousedown={(event) => event.preventDefault()} onclick={() => commitDraft(draft)}>
            <span class="min-w-0 truncate font-mono">{customValue}</span><span class="shrink-0 text-xs text-zinc-400">{$_('conditionEditor.useCustomValue')}</span>
          </button>
        {/if}
      </div>
      <div class="border-t border-carbon-700 bg-carbon-950/90 px-2.5 py-1 font-mono text-2xs text-zinc-500">{$_('conditionEditor.hintMenu')}</div>
    </div>
  {/if}
</div>
