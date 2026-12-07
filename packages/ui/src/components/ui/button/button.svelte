<script lang="ts">
	import { Button as ButtonPrimitive } from "bits-ui";
	import { type Props, buttonVariants } from "./index.js";
	import { cn } from "$utils";

	let {
		class: className = undefined,
		variant = "default",
		size = "default",
		builders = [],
		children,
		onclick,
		onkeydown,
		...restProps
	}: Props & {
		children?: import("svelte").Snippet;
		onclick?: (e: MouseEvent) => void;
		onkeydown?: (e: KeyboardEvent) => void;
	} = $props();

	let isPressed = $state(false);
</script>

<!-- Bits UI 0.22 moves dialog content outside the app root. Forward component
     events so handlers also run for buttons in portalled dialogs and drawers. -->
<ButtonPrimitive.Root
	{builders}
	class={cn(
		buttonVariants({ variant, size, className }),
		isPressed && "translate-y-px shadow-inner"
	)}
	type={restProps.href ? undefined : (restProps.type ?? "button")}
	{...restProps}
	on:click={onclick}
	on:keydown={onkeydown}
	on:mousedown={() => isPressed = true}
	on:mouseup={() => isPressed = false}
	on:mouseleave={() => isPressed = false}
>
	{@render children?.()}
</ButtonPrimitive.Root>
