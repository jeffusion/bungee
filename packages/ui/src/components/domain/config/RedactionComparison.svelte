<script lang="ts">
  import type { RedactionAction, RedactionCatalog } from '@jeffusion/bungee-types';
  import { previewRedactionJson, resolveRedactionActions } from '@jeffusion/bungee-types/redaction';
  import { _, isLoading } from '$i18n';

  let { before, after, actions, sample }: {
    before: RedactionCatalog; after: RedactionCatalog; actions?: readonly RedactionAction[]; sample: string;
  } = $props();

  function preview(catalog: RedactionCatalog) {
    const plan = actions ?? catalog.logRuleIds.map(ruleId => ({ ruleId }));
    if (!plan.length) return { ok: true, output: sample } as const;
    const rules = resolveRedactionActions(catalog, plan);
    if (!rules) return { ok: false, error: 'captureInvalid' } as const;
    const result = previewRedactionJson(JSON.stringify(sample), rules);
    return result.ok ? { ok: true, output: JSON.parse(result.output) as string } as const
      : { ok: false, error: `preview.${result.error}` } as const;
  }
</script>

{#if !$isLoading}
  <div class="grid gap-2 sm:grid-cols-2">
    {#each [before, after] as catalog, index}
      {@const result = preview(catalog)}
      <div class="min-w-0 space-y-1">
        <p class="nx-field-label">{$_(index ? 'redaction.after' : 'redaction.before')}</p>
        {#if result.ok}
          <pre class="max-h-40 overflow-auto whitespace-pre-wrap break-all border border-carbon-600 bg-carbon-950 p-3 font-mono text-sm text-zinc-200">{result.output}</pre>
        {:else}
          <p role="alert" class="text-sm text-red-400">{$_(`redaction.${result.error}`)}</p>
        {/if}
      </div>
    {/each}
  </div>
{/if}
