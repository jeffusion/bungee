<script lang="ts">
	import { Button as ButtonPrimitive } from "bits-ui";
	import { type Props, buttonVariants } from "./index.js";
	import { cn } from "$utils";
	import LoadingIndicator from "../../industrial/LoadingIndicator.svelte";

	let {
		class: className = undefined,
		variant = "default",
		size = "default",
		builders = [],
		icon,
		pending = false,
		pendingLabel,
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
	const actionPending = $derived(!restProps.href && pending);
	const pendingAttributes = $derived(actionPending ? { disabled: true, "aria-busy": true as const } : {});
</script>

<!-- Bits UI 0.22 moves dialog content outside the app root. Forward component
     events so handlers also run for buttons in portalled dialogs and drawers. -->
<ButtonPrimitive.Root
	{builders}
	class={cn(
		buttonVariants({ variant, size, className }),
		isPressed && !actionPending && "translate-y-px shadow-inner"
	)}
	type={restProps.href ? undefined : (restProps.type ?? "button")}
	{...restProps}
	{...pendingAttributes}
	on:click={onclick}
	on:keydown={onkeydown}
	on:mousedown={() => isPressed = true}
	on:mouseup={() => isPressed = false}
	on:mouseleave={() => isPressed = false}
>
	{#if actionPending}
		<span aria-hidden="true" class="inline-flex shrink-0">
			<LoadingIndicator label="" size="xs" tone={variant === "default" ? "dark" : "light"} centered={false} />
		</span>
	{:else}
		{@render icon?.()}
	{/if}
	{#if actionPending && pendingLabel !== undefined}
		{pendingLabel}
	{:else}
		{@render children?.()}
	{/if}
</ButtonPrimitive.Root>
