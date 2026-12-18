<script lang="ts">
  import type { RedactionCatalog, RedactionAction } from '@jeffusion/bungee-types';
  import { previewRedactionJson, resolveRedactionActions, MAX_REDACTION_FIELD_LENGTH } from '@jeffusion/bungee-types/redaction';
  import { _, isLoading } from '$i18n';
  import { Textarea } from '$components/ui/textarea';

  let { catalog, actions, enabled, sample = $bindable(''), outputOnly = false, mode = 'outbound', hideHeader = false }: {
    catalog: RedactionCatalog; actions: RedactionAction[]; enabled: boolean; sample: string; outputOnly?: boolean; mode?: 'outbound' | 'log'; hideHeader?: boolean;
  } = $props();
  const uid = $props.id();
  const t = (key: string) => $isLoading ? '' : $_(`outboundRedaction.${key}`);
  const heading = $derived(mode === 'log' ? ($isLoading ? '' : $_('redaction.logPreviewTitle')) : t('preview'));
  const hint = $derived(mode === 'log' ? ($isLoading ? '' : $_('redaction.logPreviewHint')) : t('sampleHint'));
  const result = $derived.by(() => {
    if (!enabled || !actions.length) return { ok: true, output: sample } as const;
    const rules = resolveRedactionActions(catalog, actions);
    if (!rules) return { ok: false, error: 'invalid' } as const;
    const preview = previewRedactionJson(JSON.stringify(sample), rules);
    return preview.ok ? { ok: true, output: JSON.parse(preview.output) as string } as const
      : { ok: false, error: preview.error === 'redaction_output_too_large' ? 'tooLarge' : 'invalid' } as const;
  });
</script>

{#snippet output()}
  {#if result.ok}
    <pre data-testid="outbound-preview-result" class="min-h-20 overflow-auto whitespace-pre-wrap break-all border border-carbon-600 bg-carbon-950 font-mono text-sm text-zinc-200 {outputOnly ? 'max-h-64 p-3' : 'h-20 px-3 py-2'}">{result.output}</pre>
  {:else}
    <p role="alert" class="text-sm text-red-400">{t(result.error)}</p>
  {/if}
{/snippet}
{#if outputOnly}
  {@render output()}
{:else}
  <section class={hideHeader ? 'space-y-2' : 'space-y-2 border-t border-carbon-600 pt-3'}>
    {#if !hideHeader}<h4 class="nx-field-label">{heading}</h4>{/if}
    <div class="grid gap-3 sm:grid-cols-2">
      <div class="min-w-0 space-y-2">
        <label for={uid} class="nx-field-label block">{t('input')}</label>
        <Textarea id={uid} data-testid="outbound-preview-input" class="h-20 min-h-20 resize-none" rows={3} maxlength={MAX_REDACTION_FIELD_LENGTH} bind:value={sample} spellcheck={false} />
      </div>
      <div class="min-w-0 space-y-2">
        <p class="nx-field-label">{t('output')}</p>
        {@render output()}
      </div>
    </div>
    <p class="text-sm text-zinc-400">{hint}</p>
  </section>
{/if}
