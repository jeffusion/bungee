import type { Snippet } from "svelte";
import type { VariantProps } from "tailwind-variants";
import { tv } from "$utils";
import type { Button as ButtonPrimitive } from "bits-ui";
import Root from "./button.svelte";

const buttonVariants = tv({
  base: "inline-flex items-center justify-center whitespace-nowrap border-2 rounded-none font-sans text-label font-bold uppercase tracking-command transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500 focus-visible:ring-offset-2 focus-visible:ring-offset-carbon-950 disabled:pointer-events-none disabled:opacity-50",
	variants: {
		variant: {
			default: "border-nexus-400 bg-nexus-500 text-black hover:border-nexus-300 hover:bg-nexus-400",
			warn: "border-amber-500 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20 hover:text-amber-200",
			destructive: "border-red-500 bg-red-500/10 text-red-300 hover:bg-red-500/20",
			outline: "border-zinc-300 bg-transparent text-zinc-100 hover:bg-zinc-100/10",
			secondary: "border-carbon-600 bg-carbon-800 text-zinc-100 hover:border-carbon-500 hover:bg-carbon-700",
			ghost: "border-carbon-500 bg-transparent text-zinc-300 hover:border-nexus-500 hover:text-nexus-300",
			link: "border-transparent bg-transparent px-0 text-nexus-400 underline-offset-4 hover:text-nexus-300 hover:underline",
		},
		size: {
		default: "h-control-md gap-2 px-3.5",
		sm: "h-control-sm gap-1.5 px-2.5 text-2xs",
		lg: "h-control-lg gap-2 px-5 text-sm",
		icon: "h-control-md w-control-md",
		'icon-sm': "h-control-sm w-control-sm",
		},
	},
	defaultVariants: {
		variant: "default",
		size: "default",
	},
});

type Variant = VariantProps<typeof buttonVariants>["variant"];
type Size = VariantProps<typeof buttonVariants>["size"];

type Props = ButtonPrimitive.Props & {
	variant?: Variant;
	size?: Size;
	icon?: Snippet;
	pending?: boolean;
	pendingLabel?: string;
};

type Events = ButtonPrimitive.Events;

export {
	Root,
	type Props,
	type Events,
	//
	Root as Button,
	type Props as ButtonProps,
	type Events as ButtonEvents,
	buttonVariants,
};
