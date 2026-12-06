<script lang="ts">
  import { _, isLoading } from 'svelte-i18n';
  import FlaskConical from 'lucide-svelte/icons/flask-conical';
  import X from 'lucide-svelte/icons/x';
  import { Button } from '$components/ui/button';
  import { Textarea } from '$components/ui/textarea';
  import { getPluginText } from '$utils/plugin-i18n';
  import { previewRedactionJson } from '../rules';

  const uid = $props.id();
  let { id, pluginName = 'request-body-redaction', rules, disabled = false, onclose }: {
    id?: string;
    pluginName?: string;
    rules: unknown;
    disabled?: boolean;
    onclose: () => void;
  } = $props();
  const panelId = $derived(id ?? uid);
  const t = (key: string, values?: Record<string, string | number>) =>
    $isLoading ? '' : getPluginText(key, pluginName, (id, options) => $_(id, { ...options, values }));

  const sample = JSON.stringify({ model: 'example-model', messages: [{ role: 'user', content: 'Example account: acct-1234' }] }, null, 2);
  let input = $state(sample);
  const result = $derived(previewRedactionJson(input, rules));
</script>

<section id={panelId} aria-labelledby={`${uid}-title`} class="min-w-0 border border-carbon-600 bg-carbon-900/60">
  <div class="flex flex-wrap items-center justify-between gap-2 border-b border-carbon-600 px-3 py-2">
    <h3 id={`${uid}-title`} class="nx-field-label">
      <FlaskConical class="mr-2 inline-block h-4 w-4 align-text-bottom text-zinc-400" aria-hidden="true" />{t('preview.title')}
    </h3>
    <Button type="button" variant="ghost" size="icon" class="h-7 w-7" aria-label={t('preview.close')} title={t('preview.close')} onclick={onclose}>
      <X class="h-4 w-4" aria-hidden="true" />
    </Button>
  </div>
  <p class="border-b border-carbon-600 px-3 py-2 text-sm text-zinc-400">{t('preview.scope')}</p>
  <div class="grid gap-3 p-3 md:grid-cols-2">
    <div class="min-w-0 space-y-2">
      <div class="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <label for={`${uid}-sample`} class="nx-field-label">{t('preview.sample')}</label>
        <Button variant="ghost" size="sm" disabled={disabled || input === sample} onclick={() => { input = sample; }}>{t('preview.reset')}</Button>
      </div>
      <Textarea id={`${uid}-sample`} rows={7} class="resize-y" value={input} {disabled} spellcheck={false}
        aria-invalid={!result.ok && result.error === 'invalid_json'}
        aria-describedby={!result.ok && result.error === 'invalid_json' ? `${uid}-result` : undefined}
        oninput={event => { input = (event.target as HTMLTextAreaElement).value; }} />
    </div>
    <div class="min-w-0 space-y-2">
      <div class="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h4 id={`${uid}-output`} class="nx-field-label">{t('preview.output')}</h4>
        {#if result.ok}
          <p role="status" class="text-sm text-zinc-400">{result.replacements ? t('preview.replacements', { count: result.replacements }) : t('preview.noMatch')}</p>
        {/if}
      </div>
      {#if result.ok}
        <pre aria-labelledby={`${uid}-output`} class="max-h-72 min-h-[96px] overflow-auto whitespace-pre-wrap break-words border border-carbon-600 bg-carbon-950 p-3 font-mono text-sm text-zinc-200">{result.output}</pre>
      {:else}
        <p id={`${uid}-result`} role="status" class="border-l-2 border-amber-500 bg-amber-500/5 p-3 text-sm text-amber-300">{t(`preview.${result.error}`)}</p>
      {/if}
    </div>
  </div>
</section>
