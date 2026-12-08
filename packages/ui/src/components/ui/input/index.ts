import type { VariantProps } from "tailwind-variants";
import { tv } from "$utils";
import Root from "./input.svelte";

export const inputVariants = tv({
	base: "flex w-full border border-carbon-500 bg-carbon-900 py-0 font-mono font-normal text-zinc-200 placeholder:text-zinc-400 placeholder:font-normal file:border-0 file:bg-transparent file:text-sm file:font-medium focus-visible:border-nexus-500 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-nexus-500 disabled:cursor-not-allowed disabled:opacity-50",
	variants: {
		size: {
			sm: "h-control-sm px-2.5 text-label",
			default: "h-control-md px-3 text-sm",
			lg: "h-control-lg px-3.5 text-base",
		},
	},
	defaultVariants: {
		size: "default",
	},
});

export type InputSize = VariantProps<typeof inputVariants>["size"];

export type FormInputEvent<T extends Event = Event> = T & {
	currentTarget: EventTarget & HTMLInputElement;
};
export type InputEvents = {
	blur: FormInputEvent<FocusEvent>;
	change: FormInputEvent<Event>;
	click: FormInputEvent<MouseEvent>;
	focus: FormInputEvent<FocusEvent>;
	focusin: FormInputEvent<FocusEvent>;
	focusout: FormInputEvent<FocusEvent>;
	keydown: FormInputEvent<KeyboardEvent>;
	keypress: FormInputEvent<KeyboardEvent>;
	keyup: FormInputEvent<KeyboardEvent>;
	mouseover: FormInputEvent<MouseEvent>;
	mouseenter: FormInputEvent<MouseEvent>;
	mouseleave: FormInputEvent<MouseEvent>;
	mousemove: FormInputEvent<MouseEvent>;
	paste: FormInputEvent<ClipboardEvent>;
	beforeinput: FormInputEvent<InputEvent>;
	compositionstart: FormInputEvent<CompositionEvent>;
	compositionend: FormInputEvent<CompositionEvent>;
	input: FormInputEvent<InputEvent>;
	wheel: FormInputEvent<WheelEvent>;
};

export {
	Root,
	//
	Root as Input,
};
