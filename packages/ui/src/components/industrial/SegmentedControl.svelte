<!--
  SegmentedControl — Recessed carbon track with inset keycaps and a selection LED.
  Use the default md in toolbars or sm in dense forms and sidebar filters.
  Options may include a count; a leading snippet replaces the LED.
-->
<script lang="ts">
  import { createEventDispatcher, type Snippet } from 'svelte';

  type Option = { value: string; label: string; count?: number };

  /** Available options, rendered left-to-right. */
  /** Currently selected value (controlled). */
  /** Accessible label / aria-label for the radiogroup. */
  /** Stretch each option to fill available space evenly. */
  let {
    options = [],
    value = $bindable(''),
    ariaLabel = '',
    stretch = false,
    size = 'md',
    class: extraClass = '',
    onchange,
    leading,
  }: {
    options: Option[];
    value?: string;
    ariaLabel?: string;
    stretch?: boolean;
    size?: 'md' | 'sm';
    class?: string;
    onchange?: (next: string) => void;
    leading?: Snippet<[string]>;
  } = $props();

  const dispatch = createEventDispatcher<{ change: string }>();
  let selectedIndex = $derived(options.findIndex((option) => option.value === value));

  function select(next: string) {
    if (next === value) return;
    value = next;
    dispatch('change', next);
    onchange?.(next);
  }

  function handleKeydown(event: KeyboardEvent, index: number) {
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown': nextIndex = (index + 1) % options.length; break;
      case 'ArrowLeft':
      case 'ArrowUp': nextIndex = (index - 1 + options.length) % options.length; break;
      case 'Home': nextIndex = 0; break;
      case 'End': nextIndex = options.length - 1; break;
      default: return;
    }
    event.preventDefault();
    select(options[nextIndex].value);
    ((event.currentTarget as HTMLButtonElement).parentElement?.children.item(nextIndex) as HTMLElement | null)?.focus();
  }
</script>

<div
  role="radiogroup"
  aria-label={ariaLabel}
  class="{stretch ? 'flex w-full' : 'inline-flex'} {size === 'sm' ? 'h-control-sm' : 'h-control-md'} items-stretch gap-0.5 border border-carbon-600 bg-carbon-950 p-0.5 shadow-[inset_0_1px_2px_rgba(0,0,0,0.65)] {extraClass}"
>
  {#each options as opt, index (opt.value)}
    {@const selected = value === opt.value}
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      tabindex={index === (selectedIndex < 0 ? 0 : selectedIndex) ? 0 : -1}
      class="group inline-flex items-center justify-center gap-1.5 whitespace-nowrap border font-mono text-label font-semibold uppercase tracking-industrial tabular-nums leading-4 transition-colors duration-150 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-nexus-500
        {size === 'sm' ? 'px-2' : 'px-3'} {stretch ? 'flex-auto' : ''}
        {selected ? 'border-carbon-500 border-t-zinc-500/50 bg-carbon-700 text-zinc-50 shadow-[0_1px_2px_rgba(0,0,0,0.45)]' : 'border-transparent bg-transparent text-zinc-400 hover:bg-carbon-800/70 hover:text-zinc-200'}"
      onclick={() => select(opt.value)}
      onkeydown={(event) => handleKeydown(event, index)}
    >
      {#if leading}
        {@render leading(opt.value)}
      {:else}
        <span aria-hidden="true" class="h-1 w-1 shrink-0 transition-colors duration-150 {selected ? 'bg-nexus-500 shadow-glow-orange' : 'bg-carbon-600/70 group-hover:bg-zinc-500'}"></span>
      {/if}
      <span>{opt.label}</span>{#if opt.count !== undefined}{' '}<span class={selected ? 'text-nexus-400' : 'text-zinc-500'}>{opt.count}</span>{/if}
    </button>
  {/each}
</div>
