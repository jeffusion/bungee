<script lang="ts">
  import type { Snippet } from 'svelte';
  import SegmentedControl from './SegmentedControl.svelte';

  type Option = { value: string; label: string; count?: number };

  let {
    options = [],
    value = $bindable(""),
    ariaLabel = "",
    stretch = false,
    size = 'md',
    class: className = "",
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
</script>

<SegmentedControl {options} bind:value {ariaLabel} {stretch} {size} class={className} {onchange} {leading} />
