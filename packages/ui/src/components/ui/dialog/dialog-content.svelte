<script lang="ts">
	import { tick } from 'svelte';
	import { Dialog as DialogPrimitive } from "bits-ui";
	import X from "lucide-svelte/icons/x";
	import * as Dialog from "./index.js";
	import { cn, flyAndScale } from "$utils";

	type Props = DialogPrimitive.ContentProps & {
		showClose?: boolean;
		closeDisabled?: boolean;
		closeLabel?: string;
		closeClass?: string;
		children?: import('svelte').Snippet;
		onClosed?: () => void;
	};
	let {
		class: className = undefined,
		transition = flyAndScale,
		transitionConfig = { duration: 200 },
		showClose = true,
		closeDisabled = false,
		closeLabel = 'Close',
		closeClass,
		children,
		onClosed,
		el = $bindable<HTMLElement>(),
		...restProps
	}: Props = $props();
	$effect(() => {
		const node = el;
		if (!node) return;
		const closed = () => { void tick().then(() => { if (!node.isConnected) onClosed?.(); }); };
		node.addEventListener('outroend', closed);
		return () => node.removeEventListener('outroend', closed);
	});
</script>

<Dialog.Portal>
	<Dialog.Overlay />
	<DialogPrimitive.Content
		bind:el
		{transition}
		{transitionConfig}
		class={cn(
			"bg-carbon-900 fixed left-[50%] top-[50%] z-50 grid w-full max-w-lg translate-x-[-50%] translate-y-[-50%] gap-4 border p-6 shadow-lg sm:rounded-none md:w-full",
			className
		)}
		{...restProps}
	>
		{@render children?.()}
		{#if showClose}
			<DialogPrimitive.Close
				disabled={closeDisabled}
				class={cn("ring-offset-carbon-950 focus-visible:ring-nexus-500 data-[state=open]:bg-nexus-500/10 data-[state=open]:text-zinc-500 absolute right-4 top-4 rounded-none opacity-70 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:pointer-events-none", closeClass)}
			>
				<X class="h-4 w-4" />
				<span class="sr-only">{closeLabel}</span>
			</DialogPrimitive.Close>
		{/if}
	</DialogPrimitive.Content>
</Dialog.Portal>
