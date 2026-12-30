<script lang="ts">
  import { Ban, Check, CircleHelp, Clock, Merge, TriangleAlert, X } from 'lucide-svelte';
  import { _, isLoading } from '$i18n';
  import type { ChainEntry, ResultState } from '$api/logs';
  import { resultStateTone, type EntryResultPresentation } from './outcomes';

  let { chain, presentation }: { chain: ChainEntry; presentation: EntryResultPresentation } = $props();
  const resultIcons = {
    succeeded: Check, failed: X, running: Clock, cancelled: Ban, incomplete: TriangleAlert, unconfirmed: CircleHelp,
  } satisfies Record<ResultState, typeof Check>;

  const merged = $derived(chain.result.state === 'succeeded' && chain.hasRetry);
  const Icon = $derived(merged ? Merge : resultIcons[chain.result.state]);
  const attempts = $derived(!$isLoading && chain.hasRetry
    ? $_('logs.chain.attemptsSummary', { values: { count: chain.chainAttempts } }) : '');
</script>

<span class={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap align-middle border px-2 py-0.5 font-mono text-label ${resultStateTone(chain.result.state)}`}
  title={[presentation.title, attempts].filter(Boolean).join(' · ') || undefined}>
  <Icon class="size-4 shrink-0 {merged ? 'rotate-90' : ''}" aria-hidden="true" />
  {presentation.text}
  {#if attempts}<span class="sr-only"> · {attempts}</span>{/if}
</span>
