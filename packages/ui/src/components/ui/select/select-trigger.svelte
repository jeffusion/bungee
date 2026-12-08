<script lang="ts">
	import { Select as SelectPrimitive } from "bits-ui";
	import ChevronDown from "lucide-svelte/icons/chevron-down";
	import { cn } from "$utils";

	let {
		class: className = "",
		hideIcon = false,
		size = "default",
		children,
		...restProps
	}: SelectPrimitive.TriggerProps & { hideIcon?: boolean; size?: 'sm' | 'default' | 'lg' } = $props();

	const sizeClass = $derived(({
		sm: "h-control-sm px-2.5 text-xs",
		default: "h-control-md px-3 text-xs",
		lg: "h-control-lg px-3.5 text-sm",
	})[size]);
</script>

<SelectPrimitive.Trigger
	class={cn(
		"border-carbon-500 bg-carbon-900 focus-visible:ring-nexus-500 aria-[invalid]:border-red-500 data-[placeholder]:[&>span]:text-zinc-400 data-[placeholder]:[&>span]:font-normal flex w-full items-center justify-between border text-left font-normal text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-carbon-950 disabled:cursor-not-allowed disabled:opacity-50 [&>span]:line-clamp-1",
		sizeClass,
		className
	)}
	{...restProps}
>
	{@render children?.()}
	{#if !hideIcon}
		<div>
			<ChevronDown class="h-4 w-4 opacity-50" />
		</div>
	{/if}
</SelectPrimitive.Trigger>
