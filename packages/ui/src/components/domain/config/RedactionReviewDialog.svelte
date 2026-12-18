<script lang="ts">
  import { ArrowLeft, Save } from 'lucide-svelte';
  import type { RedactionCatalog, RedactionRule } from '@jeffusion/bungee-types';
  import { MAX_REDACTION_FIELD_LENGTH } from '@jeffusion/bungee-types/redaction';
  import { _, isLoading } from '$i18n';
  import { IndustrialDialog, StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Textarea } from '$components/ui/textarea';
  import { outboundSample, type OutboundBindings } from '$api/redaction-commit';
  import RedactionPreviewPanel from './RedactionPreviewPanel.svelte';

  let { open = $bindable(false), targetLabel, before, after, catalog, pendingRules, sample = $bindable(outboundSample), busy, onconfirm, oncancel }: {
    open: boolean; targetLabel: string; before: OutboundBindings; after: OutboundBindings;
    catalog: RedactionCatalog; pendingRules: RedactionRule[]; sample?: string; busy: boolean;
    onconfirm: () => void; oncancel: () => void;
  } = $props();
  const uid = $props.id();
  const t = (key: string) => $isLoading ? '' : $_(`outboundRedaction.${key}`);
  const merged = $derived({ ...catalog, rules: [...catalog.rules, ...pendingRules] });
  const names = $derived(new Map(merged.rules.map(rule => [rule.id, rule.name])));
  const used = $derived(new Set(after.flatMap(binding => binding.actions.map(item => item.ruleId))));
  const created = $derived(pendingRules.filter(rule => used.has(rule.id)));
  const plugins = $derived([...new Set([...before, ...after].map(binding => binding.name))]);
</script>

<IndustrialDialog bind:open title={t('review')} description={t('reviewHint')}
  {busy} width="56rem" scrollBody closeLabel={$_('common.close')} onOpenChange={next => { if (!next) oncancel(); }}>
  {#snippet body()}
    <div class="space-y-3" data-testid="redaction-publish-review">
      <p class="break-all border border-carbon-600 bg-carbon-900 px-3 py-1.5 font-mono text-sm normal-case text-zinc-100">{targetLabel}</p>
      <div class="space-y-1.5">
        <label for={`${uid}-sample`} class="nx-field-label block">{t('input')}</label>
        <Textarea id={`${uid}-sample`} rows={2} class="min-h-16" maxlength={MAX_REDACTION_FIELD_LENGTH} bind:value={sample} spellcheck={false} />
        <p class="text-xs text-zinc-400">{t('sampleHint')}</p>
      </div>
      {#each created as rule (rule.id)}
        <div class="space-y-1 border-l-2 border-nexus-500 bg-carbon-900 p-3 text-sm">
          <p class="break-all">{t('creates')} · <strong>{rule.name}</strong> · {$_(`redaction.${rule.type}`)}</p>
          <pre class="whitespace-pre-wrap break-all text-zinc-300">{rule.pattern}</pre>
        </div>
      {/each}
      {#each plugins as plugin}
        {#if plugins.length > 1}<h4 class="nx-field-label">{plugin}</h4>{/if}
        <div class="grid gap-3 sm:grid-cols-2">
          {#each [before, after] as bindings, index}
            {@const binding = bindings.find(item => item.name === plugin)}
            <div class="flex min-w-0 flex-col gap-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <strong class="nx-field-label">{t(index ? 'after' : 'before')}</strong>
                <StatusBadge variant={binding?.enabled ? 'active' : 'muted'}>{t(!binding ? 'unbound' : !binding.actions.length ? 'pending' : binding.enabled ? 'on' : 'off')}</StatusBadge>
              </div>
              <ol class="flex-1 divide-y divide-carbon-600 border border-carbon-600 bg-carbon-900">
                {#each binding?.actions ?? [] as item, i}
                  <li class="break-all px-3 py-1.5 text-sm">
                    <strong>{i + 1}. {names.get(item.ruleId) ?? item.ruleId}</strong>
                    <span class="whitespace-pre-wrap font-mono text-zinc-300"> · {item.replacement === undefined ? t('mask') : item.replacement === '' ? t('deleteMatch') : `${t('custom')} → ${JSON.stringify(item.replacement)}`}</span>
                  </li>
                {:else}
                  <li class="p-3 text-sm text-zinc-400">{t('unchanged')}</li>
                {/each}
              </ol>
              <p class="nx-field-label">{t('preview')}</p>
              <RedactionPreviewPanel catalog={merged} actions={binding?.actions ?? []} enabled={!!binding?.enabled} {sample} outputOnly />
            </div>
          {/each}
        </div>
      {/each}
    </div>
  {/snippet}
  {#snippet footer()}
    <Button variant="ghost" size="sm" disabled={busy} onclick={oncancel} data-testid="redaction-review-cancel">
      {#snippet icon()}<ArrowLeft class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}
      {t('back')}
    </Button>
    <Button size="sm" pending={busy} onclick={onconfirm} data-testid="redaction-review-confirm">
      {#snippet icon()}<Save class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}
      {t('confirm')}
    </Button>
  {/snippet}
</IndustrialDialog>
