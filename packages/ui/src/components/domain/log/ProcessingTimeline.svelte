<script lang="ts">
  import { _, isLoading } from '$i18n';
  import type { LogDiagnosticEntry, LogEntry } from '$api/logs';

  let { log }: { log: LogEntry | LogDiagnosticEntry } = $props();

  const t = (key: string, values?: any) => ($isLoading ? key : $_(key, values));
  const origin = $derived('startedAt' in log ? log.startedAt : log.timestamp);
  const steps = $derived(log.processingSteps ?? []);

  function stepName(name: string): string {
    const key = `logs.steps.${name}`;
    const label = t(key);
    return label === key ? name.replaceAll('_', ' ') : label;
  }

  function formatMs(ms: number): string {
    return `${Number(ms.toFixed(2))} ms`;
  }
</script>

{#if steps.length}
  <details class="border border-carbon-600 bg-carbon-900/60">
    <summary class="cursor-pointer px-3 py-2.5 font-mono text-xs text-zinc-200 hover:bg-carbon-700/40 focus-visible:outline-2 focus-visible:outline-nexus-500">
      <span class="font-bold uppercase tracking-command">{t('logs.detail.processingSteps')}</span>
      <span class="ml-2 text-zinc-400">{t('logs.detail.totalSteps', { values: { count: steps.length } })}</span>
    </summary>
    <table class="w-full table-fixed border-t border-carbon-600 text-left">
      <thead class="border-b border-carbon-600 font-mono text-xs text-zinc-400">
        <tr>
          <th scope="col" class="px-3 py-2 font-normal">{t('logs.detail.step')}</th>
          <th scope="col" class="w-24 px-3 py-2 text-right font-normal">{t('logs.detail.stepOffset')}</th>
          <th scope="col" class="w-20 px-3 py-2 text-right font-normal">{t('logs.duration')}</th>
        </tr>
      </thead>
      <tbody class="divide-y divide-carbon-700">
        {#each steps as step}
          {@const offset = step.timestamp - origin}
          <tr>
            <td class="min-w-0 px-3 py-2 break-words text-sm text-zinc-200">
              {stepName(step.step)}
              {#if step.detail != null}
                <details class="mt-1">
                  <summary class="cursor-pointer text-xs text-zinc-400 hover:text-zinc-200 focus-visible:outline-2 focus-visible:outline-nexus-500">{t('logs.viewDetail')}</summary>
                  <pre class="mt-1 whitespace-pre-wrap break-all border border-carbon-600 bg-carbon-950 p-2 text-xs text-zinc-300">{JSON.stringify(step.detail, null, 2)}</pre>
                </details>
              {/if}
            </td>
            <td class="whitespace-nowrap px-3 py-2 text-right align-top font-mono text-xs tabular-nums text-zinc-400">{offset > 0 ? '+' : ''}{formatMs(offset)}</td>
            <td class="whitespace-nowrap px-3 py-2 text-right align-top font-mono text-xs tabular-nums text-zinc-300">{step.duration != null && step.duration >= 0 ? formatMs(step.duration) : '—'}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </details>
{/if}
