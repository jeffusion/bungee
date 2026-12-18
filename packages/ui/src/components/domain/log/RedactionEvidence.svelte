<script lang="ts">
  import { _, isLoading } from '$i18n';
  import type { RedactionEvidence } from '$api/logs';
  import { isRedactionRuleId, isSafeRedactionPath } from '@jeffusion/bungee-types/redaction';

  type HitWithOptionalName = RedactionEvidence['hits'][number] & { ruleName?: unknown };
  type ValidatedEvidence = Omit<RedactionEvidence, 'hits'> & { hits: HitWithOptionalName[] };
  type OpenPanel = 'none' | 'outbound' | 'log' | 'both';

  let {
    evidence,
    outboundEvidence,
    dual = false,
    title,
    note,
    logLoading = false,
  }: {
    evidence?: RedactionEvidence;
    outboundEvidence?: RedactionEvidence;
    dual?: boolean;
    title?: string;
    note?: string;
    logLoading?: boolean;
  } = $props();

  const t = (key: string, values?: Record<string, string | number>) =>
    $isLoading ? '' : $_(`redaction.${key}`, values ? { values } : undefined);

  const MAX_RULE_NAME_LENGTH = 128;
  const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

  function validateEvidence(raw: RedactionEvidence | undefined): ValidatedEvidence | undefined {
    if (!raw || typeof raw.truncated !== 'boolean' || !Array.isArray(raw.hits)) return undefined;
    const valid = raw.hits.every((hit) => {
      const candidate = hit as HitWithOptionalName;
      return (
        typeof candidate?.ruleId === 'string' &&
        isRedactionRuleId(candidate.ruleId) &&
        typeof candidate.path === 'string' &&
        isSafeRedactionPath(candidate.path) &&
        Number.isSafeInteger(candidate.matches) &&
        candidate.matches > 0 &&
        Number.isSafeInteger(candidate.replacements) &&
        candidate.replacements >= 0 &&
        candidate.replacements <= candidate.matches
      );
    });
    return valid ? (raw as ValidatedEvidence) : undefined;
  }

  function summarize(recorded: ValidatedEvidence | undefined, loading = false) {
    if (loading) {
      return { state: 'loading' as const, replacements: 0, matches: 0, revision: undefined };
    }
    if (!recorded) {
      return { state: 'missing' as const, replacements: 0, matches: 0, revision: undefined };
    }
    const replacements = recorded.hits.reduce((sum, hit) => sum + hit.replacements, 0);
    const matches = recorded.hits.reduce((sum, hit) => sum + hit.matches, 0);
    const revision = Number.isSafeInteger(recorded.revision) ? recorded.revision : undefined;
    if (recorded.truncated) {
      return { state: 'truncated' as const, replacements, matches, revision };
    }
    if (recorded.hits.length === 0) {
      return { state: 'zero' as const, replacements: 0, matches: 0, revision };
    }
    return { state: 'hits' as const, replacements, matches, revision };
  }

  function chipSummaryText(summary: ReturnType<typeof summarize>): string {
    if (summary.state === 'loading') return t('loading');
    if (summary.state === 'missing') return t('notRecordedShort');
    if (summary.state === 'zero') return t('noHits');
    if (summary.state === 'truncated') {
      if (summary.replacements > 0) {
        return `${t('truncatedShort')} · ${t('replacementsCount', { count: summary.replacements })}`;
      }
      return t('truncatedShort');
    }
    if (summary.replacements > 0) {
      return t('replacementsCount', { count: summary.replacements });
    }
    return t('matchesCount', { count: summary.matches });
  }

  const validOutbound = $derived(dual ? validateEvidence(outboundEvidence) : undefined);
  const validLog = $derived(validateEvidence(evidence));

  const outboundSummary = $derived(summarize(validOutbound, false));
  const logSummary = $derived(summarize(validLog, dual && logLoading));

  let openPanel = $state<OpenPanel>('none');

  const showOutbound = $derived(dual && (openPanel === 'outbound' || openPanel === 'both'));
  const showLog = $derived(dual ? (openPanel === 'log' || openPanel === 'both') : openPanel !== 'none');

  function togglePanel(target: 'outbound' | 'log' | 'both') {
    if (!dual) {
      openPanel = openPanel === 'none' ? 'log' : 'none';
      return;
    }
    openPanel = openPanel === target ? 'none' : target;
  }

  function ruleDisplayName(hit: HitWithOptionalName): string | undefined {
    if (typeof hit.ruleName !== 'string') return undefined;
    const name = hit.ruleName.trim();
    if (!name || name.length > MAX_RULE_NAME_LENGTH || CONTROL_CHAR_RE.test(name)) return undefined;
    return name;
  }

  const chipBase =
    'inline-flex items-center gap-1.5 border px-2 py-1 font-mono text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500';
</script>

{#snippet evidenceTable(
  heading: string,
  stageLabel: string,
  stageNote: string,
  recorded: ValidatedEvidence | undefined,
  isOutbound: boolean,
  loading: boolean
)}
  <div class="border border-carbon-600 bg-carbon-900 text-sm text-zinc-300">
    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-carbon-600 px-3 py-2">
      <div class="flex flex-wrap items-center gap-2">
        <span class={isOutbound ? 'nx-stripe' : 'nx-stripe-zinc'} aria-hidden="true"></span>
        <strong class="font-mono text-xs uppercase tracking-command text-zinc-100">{heading}</strong>
        <span class="border border-carbon-500 bg-carbon-950 px-1.5 py-0.5 font-mono text-2xs text-zinc-300">
          {stageLabel}{#if recorded && Number.isSafeInteger(recorded.revision)} · r{recorded.revision}{/if}
        </span>
      </div>
      <span class="text-xs text-zinc-400">{stageNote}</span>
    </div>

    {#if loading}
      <div class="px-3 py-2.5 font-mono text-xs text-zinc-400">{t('loading')}</div>
    {:else if !recorded}
      <div class="px-3 py-2.5 text-xs text-zinc-400">{t('notRecorded')}</div>
    {:else}
      {#if recorded.truncated}
        <div class="border-b border-amber-500/40 bg-amber-500/10 px-3 py-1.5 font-mono text-xs text-amber-300">
          {t('truncated')}
        </div>
      {/if}
      {#if recorded.hits.length === 0}
        {#if !recorded.truncated}
          <div class="px-3 py-2.5 font-mono text-xs text-zinc-400">{t('noHits')}</div>
        {/if}
      {:else}
        <ul class="max-h-80 divide-y divide-carbon-600/80 overflow-y-auto sm:hidden">
          {#each recorded.hits as hit}
            {@const name = ruleDisplayName(hit)}
            <li class="space-y-1 px-3 py-2">
              <div class="min-w-0 break-all">
                {#if name}
                  <span class="block font-sans text-xs font-semibold text-zinc-100">{name}</span>
                  <span class="block font-mono text-2xs text-zinc-400">{hit.ruleId}</span>
                {:else}
                  <span class="font-mono text-xs text-zinc-200">{hit.ruleId}</span>
                {/if}
              </div>
              <code class="block break-all font-mono text-xs text-zinc-200">{hit.path}</code>
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-2xs tabular-nums text-zinc-400">
                <span>{Number.isSafeInteger(recorded.revision) ? `r${recorded.revision}` : '—'}</span>
                <span>{t('matches')} {hit.matches}</span>
                <span>{t('changes')} {hit.replacements}</span>
              </div>
            </li>
          {/each}
        </ul>
        <div class="hidden max-h-80 overflow-auto sm:block">
          <table class="w-full min-w-[36rem] table-fixed text-left text-xs">
            <thead>
              <tr class="border-b border-carbon-600 font-mono text-2xs uppercase tracking-command text-zinc-400">
                <th class="w-[34%] px-3 py-1.5">{t('ruleNameOrId')}</th>
                <th class="px-3 py-1.5">{t('path')}</th>
                <th class="w-16 px-3 py-1.5 text-right">{t('revision')}</th>
                <th class="w-16 px-3 py-1.5 text-right">{t('matches')}</th>
                <th class="w-16 px-3 py-1.5 text-right">{t('changes')}</th>
              </tr>
            </thead>
            <tbody>
              {#each recorded.hits as hit}
                {@const name = ruleDisplayName(hit)}
                <tr class="border-t border-carbon-600/80 font-mono text-zinc-200">
                  <td class="break-all px-3 py-1.5 align-top">
                    {#if name}
                      <span class="block font-sans font-semibold text-zinc-100">{name}</span>
                      <span class="block text-2xs text-zinc-400">{hit.ruleId}</span>
                    {:else}
                      <span>{hit.ruleId}</span>
                    {/if}
                  </td>
                  <td class="break-all px-3 py-1.5 align-top text-zinc-200">{hit.path}</td>
                  <td class="px-3 py-1.5 text-right align-top tabular-nums text-zinc-400">
                    {Number.isSafeInteger(recorded.revision) ? `r${recorded.revision}` : '—'}
                  </td>
                  <td class="px-3 py-1.5 text-right align-top tabular-nums">{hit.matches}</td>
                  <td class="px-3 py-1.5 text-right align-top tabular-nums">{hit.replacements}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    {/if}
  </div>
{/snippet}

<div class="mb-3 min-w-0 space-y-2">
  <div class="flex flex-wrap items-center justify-between gap-2 border border-carbon-600 bg-carbon-900 px-3 py-2">
    <div class="min-w-0">
      <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <strong class="font-mono text-xs font-semibold text-zinc-100">
          {title ?? t('logEvidence')}
        </strong>
        {#if note}
          <span class="text-xs text-zinc-400">{note}</span>
        {/if}
      </div>
    </div>

    <div class="flex flex-wrap items-center gap-2">
      {#if dual}
        <button
          type="button"
          class={`${chipBase} ${showOutbound ? 'border-nexus-500 bg-carbon-950 text-nexus-300' : 'border-carbon-500 bg-carbon-950 text-zinc-200 hover:border-nexus-500 hover:text-nexus-300'}`}
          aria-expanded={showOutbound}
          onclick={() => togglePanel('outbound')}
        >
          <span class="text-zinc-400">{t('outboundStageShort')}:</span>
          <strong class={outboundSummary.state === 'truncated' ? 'text-amber-300' : outboundSummary.state === 'missing' ? 'text-zinc-400' : 'text-zinc-100'}>
            {chipSummaryText(outboundSummary)}
          </strong>
          {#if outboundSummary.revision !== undefined}
            <span class="text-zinc-400">(r{outboundSummary.revision})</span>
          {/if}
        </button>

        <button
          type="button"
          class={`${chipBase} ${showLog ? 'border-nexus-500 bg-carbon-950 text-nexus-300' : 'border-carbon-500 bg-carbon-950 text-zinc-200 hover:border-nexus-500 hover:text-nexus-300'}`}
          aria-expanded={showLog}
          onclick={() => togglePanel('log')}
        >
          <span class="text-zinc-400">{t('logStageShort')}:</span>
          <strong class={logSummary.state === 'truncated' ? 'text-amber-300' : logSummary.state === 'missing' ? 'text-zinc-400' : 'text-zinc-100'}>
            {chipSummaryText(logSummary)}
          </strong>
          {#if logSummary.revision !== undefined}
            <span class="text-zinc-400">(r{logSummary.revision})</span>
          {/if}
        </button>

        <button
          type="button"
          class={`${chipBase} ${openPanel === 'both' ? 'border-nexus-500 bg-carbon-950 text-nexus-300' : 'border-carbon-500 bg-carbon-950 text-zinc-300 hover:border-nexus-500 hover:text-nexus-300'}`}
          aria-expanded={openPanel === 'both'}
          onclick={() => togglePanel('both')}
        >
          {openPanel === 'both' ? t('collapseEvidence') : t('expandBothStages')}
        </button>
      {:else}
        <button
          type="button"
          class={`${chipBase} ${showLog ? 'border-nexus-500 bg-carbon-950 text-nexus-300' : 'border-carbon-500 bg-carbon-950 text-zinc-200 hover:border-nexus-500 hover:text-nexus-300'}`}
          aria-expanded={showLog}
          onclick={() => togglePanel('log')}
        >
          <strong class={logSummary.state === 'truncated' ? 'text-amber-300' : logSummary.state === 'missing' ? 'text-zinc-400' : 'text-zinc-100'}>
            {chipSummaryText(logSummary)}
          </strong>
          {#if logSummary.revision !== undefined}
            <span class="text-zinc-400">(r{logSummary.revision})</span>
          {/if}
        </button>
      {/if}
    </div>
  </div>

  {#if showOutbound}
    {@render evidenceTable(
      t('outboundEvidence'),
      t('outboundStage'),
      t('outboundStageNote'),
      validOutbound,
      true,
      false
    )}
  {/if}

  {#if showLog}
    {@render evidenceTable(
      t(dual ? 'logCopyEvidence' : 'logEvidence'),
      t('logStage'),
      t('logStageNote'),
      validLog,
      false,
      dual && logLoading
    )}
  {/if}
</div>
