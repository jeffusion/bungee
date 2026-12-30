<!--
  MetricBar — Compact horizontal allocation bar with leading label and
  trailing value. Used for load, utilisation, capacity and segmented breakdowns.
  Colour automatically shifts (ok → warn → danger) when the value crosses
  warn/danger thresholds; pass an explicit `tone` to override.
-->
<script lang="ts">
  type Tone = 'ok' | 'warn' | 'danger' | 'accent' | 'neutral';
  type Segment = {
    value: number;
    tone: Tone;
    label: string;
    valueLabel?: string;
  };

  let {
    label = 'LOAD',
    value = 0,
    max = 100,
    valueLabel = '',
    valueTitle = '',
    tone = 'auto',
    warnAt = 70,
    dangerAt = 90,
    headless = false,
    size = 'sm',
    class: extraClass = '',
    segments = [],
  }: {
    label?: string;
    value?: number;
    max?: number;
    valueLabel?: string;
    valueTitle?: string;
    tone?: 'auto' | Tone;
    warnAt?: number;
    dangerAt?: number;
    headless?: boolean;
    size?: 'sm' | 'md';
    class?: string;
    segments?: Segment[];
  } = $props();

  const percent = $derived(max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0);
  const text = $derived(valueLabel || `${percent.toFixed(0)}%`);
  const resolvedTone = $derived(
    tone !== 'auto' ? tone : percent >= dangerAt ? 'danger' : percent >= warnAt ? 'warn' : 'ok',
  );
  const activeSegments = $derived(
    segments.filter(segment => Number.isFinite(segment.value) && segment.value > 0),
  );
  const segmentTotal = $derived(activeSegments.reduce((sum, segment) => sum + segment.value, 0));
  const segmentFillPercent = $derived(
    max > 0 ? Math.max(0, Math.min(100, (segmentTotal / max) * 100)) : 0,
  );

  const fillCls = {
    ok: 'metric-bar-fill-ok',
    warn: 'metric-bar-fill-warn',
    danger: 'metric-bar-fill-danger',
    accent: 'metric-bar-fill-accent',
    neutral: 'metric-bar-fill-neutral',
  } as const;

  const textCls = {
    ok: 'text-zinc-300',
    warn: 'text-amber-300',
    danger: 'text-red-300',
    accent: 'text-nexus-300',
    neutral: 'text-zinc-400',
  } as const;
</script>

<div class="metric-bar {extraClass}">
  {#if !headless}
    <div class="metric-bar-head">
      <span class="metric-bar-label" title={label}>{label}</span>
      <span class="metric-bar-value {textCls[resolvedTone]}" title={valueTitle || undefined}>{text}</span>
    </div>
  {/if}
  <div
    class="metric-bar-track"
    class:metric-bar-track-md={size === 'md'}
    role="meter"
    aria-label={label}
    aria-valuemin="0"
    aria-valuemax={max}
    aria-valuenow={Math.max(0, Math.min(max, value))}
    aria-valuetext={text}
  >
    {#if segments.length}
      {#if activeSegments.length && segmentFillPercent > 0}
        <div class="metric-bar-segments" style:width="{segmentFillPercent}%">
          {#each activeSegments as segment}
            <div
              class="metric-bar-segment {fillCls[segment.tone]}"
              style:flex="{segment.value} 1 0%"
              title="{segment.label}: {segment.valueLabel ?? segment.value}"
            ></div>
          {/each}
        </div>
      {/if}
    {:else if percent > 0}
      <div class="metric-bar-fill {fillCls[resolvedTone]}" style:width="{percent}%"></div>
    {/if}
  </div>
</div>

<style>
  .metric-bar {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .metric-bar-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.2rem 0.75rem;
  }

  .metric-bar-label {
    max-width: 100%;
    font-family: 'DM Mono', monospace;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--nx-text-dim);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .metric-bar-value {
    flex: none;
    max-width: 100%;
    overflow-wrap: anywhere;
    font-family: 'DM Mono', monospace;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    font-variant-numeric: tabular-nums;
  }

  .metric-bar-track {
    position: relative;
    height: 10px;
    overflow: hidden;
    border: 1px solid var(--nx-edge-strong);
    background-color: var(--nx-bg);
    background-image: repeating-linear-gradient(
      -45deg,
      rgb(55 61 74 / 0.22) 0 5px,
      transparent 5px 10px
    );
  }

  .metric-bar-track-md {
    height: 12px;
  }

  .metric-bar-fill,
  .metric-bar-segments {
    position: absolute;
    inset-block: 0;
    left: 0;
    min-width: 2px;
    max-width: 100%;
    transition: width 150ms ease-out;
  }

  .metric-bar-segments {
    display: flex;
    overflow: hidden;
  }

  .metric-bar-segment {
    height: 100%;
    min-width: 2px;
    box-sizing: border-box;
  }

  .metric-bar-segment + .metric-bar-segment {
    border-left: 1px solid var(--nx-bg);
  }

  .metric-bar-fill-ok {
    background: var(--nx-text);
  }

  .metric-bar-fill-warn {
    background-image:
      repeating-linear-gradient(-45deg, rgb(0 0 0 / 0.14) 0 4px, transparent 4px 8px),
      linear-gradient(90deg, var(--nx-warn), var(--nx-warn));
  }

  .metric-bar-fill-danger {
    background-image:
      repeating-linear-gradient(-45deg, rgb(0 0 0 / 0.16) 0 4px, transparent 4px 8px),
      linear-gradient(90deg, var(--nx-danger), var(--nx-danger));
  }

  .metric-bar-fill-accent {
    background: var(--nx-accent);
  }

  .metric-bar-fill-neutral {
    background: var(--nx-text-mute);
  }

  @media (prefers-reduced-motion: reduce) {
    .metric-bar-fill,
    .metric-bar-segments {
      transition: none;
    }
  }
</style>
