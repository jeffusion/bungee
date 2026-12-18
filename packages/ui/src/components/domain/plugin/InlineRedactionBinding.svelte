<script lang="ts">
  import type { RedactionAction, RedactionCatalog, RedactionRule } from '@jeffusion/bungee-types';
  import { MAX_REDACTION_FIELD_LENGTH, resolveRedactionActions } from '@jeffusion/bungee-types/redaction';
  import { _, isLoading } from '$i18n';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import FlaskConical from 'lucide-svelte/icons/flask-conical';
  import type { EditorPluginBinding } from '$api/config-adapters';
  import { bindingActions, outboundSample, withBindingActions } from '$api/redaction-commit';
  import { BSelect, IndustrialToggle } from '$components/industrial';
  import { Input } from '$components/ui/input';
  import RedactionPreviewPanel from '$components/domain/config/RedactionPreviewPanel.svelte';
  import RedactionBindingEditor from '$components/domain/config/RedactionBindingEditor.svelte';

  let { binding, catalog, pendingRules = $bindable([]), sample = $bindable(outboundSample), disabled, onchange }: {
    binding: EditorPluginBinding; catalog: RedactionCatalog; pendingRules?: RedactionRule[];
    sample?: string; disabled: boolean; onchange: (next: EditorPluginBinding) => void;
  } = $props();
  const t = (key: string) => $isLoading ? '' : $_(`outboundRedaction.${key}`);
  let escapedEdit = $state<{ index: number; text: string }>();
  let previewOpen = $state(false);
  const merged = $derived({ ...catalog, rules: [...catalog.rules, ...pendingRules] });
  const actions = $derived(bindingActions(binding));
  // A text input strips actual CR/LF. Escape only multiline values, leaving ordinary
  // replacements (including literal backslashes) untouched.
  function singleLine(value: string) {
    return value.replaceAll('\\', '\\\\').replaceAll('\r', '\\r').replaceAll('\n', '\\n');
  }
  function multiline(value: string) {
    return value.replace(/\\([\\rn])/g, (_, char) => char === 'r' ? '\r' : char === 'n' ? '\n' : '\\');
  }

  function update(next: RedactionAction[], enabled = !actions.length || binding.enabled !== false) {
    if (disabled) return;
    onchange(withBindingActions(binding, next, enabled));
  }
  function replace(index: number, replacement?: string) {
    update(actions.map((action, i) => i !== index ? action :
      replacement === undefined ? { ruleId: action.ruleId } : { ruleId: action.ruleId, replacement }));
  }
</script>

<div class="space-y-3" data-testid="inline-redaction-binding">
  <RedactionBindingEditor mode="outbound" {catalog} {actions} bind:pendingRules {sample} {disabled} onchange={update}>
    {#snippet header()}
      {#if actions.length}
        <div class="inline-flex items-center gap-1.5">
          <span class="text-xs text-zinc-400">{t('enabled')}</span>
          <IndustrialToggle checked={binding.enabled !== false} label={t('enabled')} {disabled} onchange={value => update(actions, value)} />
        </div>
      {/if}
    {/snippet}
    {#snippet fields(action, i, name)}
      {@const custom = action.replacement !== undefined}
      {@const escaped = escapedEdit?.index === i || /[\r\n]/.test(action.replacement ?? '')}
        <div class="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-2 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
          <div class="min-w-0">
            <BSelect size="small" {disabled} ariaLabel={`${name} · ${t('action')}`} value={custom ? 'custom' : 'mask'}
              options={[{ value: 'mask', label: t('mask') }, { value: 'custom', label: t('custom') }]}
              onchange={value => replace(i, value === 'mask' ? undefined : '')} />
          </div>
          {#if custom}
            <Input size="sm" class="min-w-0" {disabled} aria-label={`${name} · ${t('replacement')}`}
              maxlength={escaped ? MAX_REDACTION_FIELD_LENGTH * 2 : MAX_REDACTION_FIELD_LENGTH}
              placeholder={t('deleteMatch')} spellcheck={false} autocomplete="off"
              value={escapedEdit?.index === i ? escapedEdit.text : escaped ? singleLine(action.replacement ?? '') : action.replacement}
              onblur={() => { escapedEdit = undefined; }}
              oninput={event => {
                const text = event.currentTarget.value;
                if (escaped) escapedEdit = { index: i, text };
                replace(i, escaped ? multiline(text) : text);
              }} />
            {#if escaped}<p class="col-span-2 text-sm text-zinc-400">{t('escaped')}</p>{/if}
          {/if}
          {#if !resolveRedactionActions(merged, [action])}
            <p role="alert" class="col-span-2 text-sm text-red-400">{t('invalid')}</p>
          {/if}
        </div>
    {/snippet}
  </RedactionBindingEditor>
  <p class="text-sm text-zinc-400">{t('capture')}</p>
  <div class="border-t border-carbon-600 pt-3">
    <button type="button" data-testid="outbound-preview-toggle" aria-expanded={previewOpen} onclick={() => { previewOpen = !previewOpen; }}
      class="flex w-full cursor-pointer items-center justify-between gap-3 border border-carbon-600 bg-carbon-900 px-3 py-2 text-left transition-colors hover:border-nexus-500/70 hover:bg-carbon-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500">
      <span class="inline-flex min-w-0 items-center gap-2">
        <ChevronRight class={`h-3.5 w-3.5 shrink-0 transition-transform ${previewOpen ? 'rotate-90 text-nexus-400' : 'text-zinc-500'}`} aria-hidden="true" />
        <FlaskConical class="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
        <span class="text-sm font-medium text-zinc-200">{t('preview')}</span>
      </span>
      <span class="shrink-0 font-mono text-2xs uppercase tracking-command text-zinc-400">{previewOpen ? $_('plugin.collapse') : $_('plugin.expand')}</span>
    </button>
    {#if previewOpen}
      <div class="mt-3" data-testid="outbound-preview-panel">
        <RedactionPreviewPanel catalog={merged} {actions} enabled={binding.enabled !== false} bind:sample hideHeader />
      </div>
    {/if}
  </div>
</div>
