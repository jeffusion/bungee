<script lang="ts">
	import type { HTMLInputAttributes } from "svelte/elements";
	import type { InputEvents, InputSize } from "./index.js";
	import { inputVariants } from "./index.js";
	import { cn } from "$utils";

	type $$Props = Omit<HTMLInputAttributes, "size"> & { size?: InputSize; ref?: HTMLInputElement | null };
	type $$Events = InputEvents;

	let className: $$Props["class"] = undefined;
	export let value: $$Props["value"] = undefined;
	/** Visual height step. Not forwarded to the native input. */
	export let size: InputSize = "default";
	/** DOM reference for callers that need imperative focus or selection. */
	export let ref: HTMLInputElement | null = null;
	export { className as class };

	// Workaround for https://github.com/sveltejs/svelte/issues/9305
	// Fixed in Svelte 5, but not backported to 4.x.
	export let readonly: $$Props["readonly"] = undefined;
</script>

<input
	bind:this={ref}
	class={cn(
		inputVariants({ size }),
		className
	)}
	bind:value
	{readonly}
	on:blur
	on:change
	on:click
	on:focus
	on:focusin
	on:focusout
	on:keydown
	on:keypress
	on:keyup
	on:mouseover
	on:mouseenter
	on:mouseleave
	on:mousemove
	on:paste
	on:beforeinput
	on:compositionstart
	on:compositionend
	on:input
	on:wheel|passive
	{...$$restProps}
/>
