<script lang="ts">
	import { Switch as SwitchPrimitive } from "bits-ui";
	import { cn } from "$utils";

	type $$Props = SwitchPrimitive.Props;
	type $$Events = SwitchPrimitive.Events;

	let className: $$Props["class"] = undefined;
	export let checked: $$Props["checked"] = undefined;
	/** When true, renders inner state glyphs (circle for checked, dash for unchecked). The glyphs are positioned in the free-side using fl//ex-centering, so they stay centered regardless of size. When false, pure slider. */
	export let showChildren = false;
	/** Size variant: large, default, or small */
	export let size: "large" | "default" | "small" = "default";
	/** Convenience callback prop mirroring bits-ui's onCheckedChange. Allows Svelte 5 B^ callers to use `onchange={...}` and have it routed through to the underlying SwitchPrimitive.onCheckedChange. Earlier the base only forwarded `on:click`, which is silently dropped when invoked from a Svelte 5 runes consumer via `onchange={fn}`. */
	export let onchange: ((checked: boolean) => void) | undefined = undefined;
	export { className as class };

	$: hasChildren = showChildren;

	// Size scale — each size declares its full rem contract against the 14px root.
	// inner-space = width - 2px border (1px each side)
	// checked translate-x = inner-space - thumb - right-gap (symmetric to left-gap)
	$: sizeToken = {
		large: {
			root: "h-[2rem] w-[3.5714rem]",
			thumb: "h-[1.5714rem] w-[1.5714rem] data-[state=unchecked]:translate-x-[0.1429rem] data-[state=checked]:translate-x-[1.7143rem]",
			glyph: "h-4 w-4",
		},
		default: {
			root: "h-[1.5714rem] w-[2.8571rem]",
			thumb: "h-[1.1429rem] w-[1.1429rem] data-[state=unchecked]:translate-x-[0.1429rem] data-[state=checked]:translate-x-[1.4286rem]",
			glyph: "h-2.5 w-2.5",
		},
		small: {
			root: "h-[1.1429rem] w-[2.1429rem]",
			thumb: "h-[0.8571rem] w-[0.8571rem] data-[state=unchecked]:translate-x-[0.0714rem] data-[state=checked]:translate-x-[1.0714rem]",
			glyph: "h-2 w-2",
		},
	}[size];
</script>

<SwitchPrimitive.Root
	bind:checked
	onCheckedChange={onchange}
	class={cn(
		"focus-visible:ring-nexus-500 data-[state=checked]:bg-carbon-900 data-[state=checked]:border-nexus-500 data-[state=unchecked]:bg-carbon-900 data-[state=unchecked]:border-carbon-600 peer relative inline-flex shrink-0 cursor-pointer items-center overflow-hidden border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-carbon-950 disabled:cursor-not-allowed disabled:opacity-50",
		sizeToken.root,
		className
	)}
	{...$$restProps}
	on:click
	on:keydown
>
	{#if hasChildren}
		<!-- Checked glyph (circle): shown when checked. Lives in left half, so when knob slides right, glyph is revealed. -->
		<div class="pointer-events-none absolute inset-y-0 left-0 flex w-1/2 items-center justify-center">
			<svg
				class={cn(
					"text-nexus-300 opacity-0 transition-opacity [.peer[data-state=checked]_&]:opacity-100",
					sizeToken.glyph
				)}
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="4"
			>
				<circle cx="12" cy="12" r="8" />
			</svg>
		</div>
		<!-- Unchecked glyph (dash): shown when unchecked. Lives in right half, so when knob stays left, glyph is revealed. -->
		<div class="pointer-events-none absolute inset-y-0 right-0 flex w-1/2 items-center justify-center">
			<svg
				class={cn(
					"text-zinc-500 opacity-100 transition-opacity [.peer[data-state=checked]_&]:opacity-0",
					sizeToken.glyph
				)}
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="4"
				stroke-linecap="round"
			>
				<line x1="3" y1="12" x2="21" y2="12" />
			</svg>
		</div>
	{/if}
	<SwitchPrimitive.Thumb
		class={cn(
			"pointer-events-none z-10 block transition-all data-[state=unchecked]:bg-carbon-500 data-[state=checked]:bg-nexus-500",
			sizeToken.thumb
		)}
	/>
</SwitchPrimitive.Root>
