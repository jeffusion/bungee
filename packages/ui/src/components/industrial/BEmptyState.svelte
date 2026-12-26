<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    title,
    description = '',
    size = 'md',
    framed = true,
    icon,
    actions,
    class: extraClass = '',
    dataTestId,
  }: {
    title: string;
    description?: string;
    size?: 'sm' | 'md';
    framed?: boolean;
    icon?: Snippet;
    actions?: Snippet;
    class?: string;
    dataTestId?: string;
  } = $props();
</script>

<div
  class="flex min-w-0 flex-col items-center justify-center text-center {size === 'md' ? 'px-6 py-10' : 'px-4 py-6'} {framed ? 'border border-dashed border-carbon-600 bg-carbon-900/35' : ''} {extraClass}"
  data-testid={dataTestId}
>
  {#if icon}
    <div class="mb-3 border border-carbon-600 bg-carbon-800 {size === 'md' ? 'p-2.5' : 'p-2'} text-zinc-400" aria-hidden="true">
      {@render icon()}
    </div>
  {/if}
  <h3 class="font-mono text-sm font-semibold uppercase tracking-command text-zinc-200">{title}</h3>
  {#if description}<p class="mx-auto mt-1.5 max-w-md text-sm text-zinc-400">{description}</p>{/if}
  {#if actions}<div class="flex flex-wrap items-center justify-center gap-2 {size === 'md' ? 'mt-4' : 'mt-3'}">{@render actions()}</div>{/if}
</div>
