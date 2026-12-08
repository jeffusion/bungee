import { extendTailwindMerge } from "tailwind-merge";
import { clsx, type ClassValue } from "clsx";
import { createTV } from "tailwind-variants";
import { cubicOut } from "svelte/easing";
import type { TransitionConfig } from "svelte/transition";

// Tailwind only knows about the classes it generates. The theme adds custom
// tokens (`text-label`, `h-control-*`, `tracking-command`, `shadow-glow-*`),
// and tailwind-merge must be told about them: an unregistered `text-label` is
// taken for a text colour, so a later `text-black` would silently drop the
// font size and the control would fall back to the inherited size.
const controlSizes = ["control-sm", "control-md", "control-lg", "control-touch"];

export const twMergeConfig = {
  extend: {
    classGroups: {
      "font-size": [{ text: ["2xs", "label"] }],
      h: [{ h: controlSizes }],
      "min-h": [{ "min-h": controlSizes }],
      w: [{ w: controlSizes }],
      "min-w": [{ "min-w": ["control-touch"] }],
      tracking: [{ tracking: ["industrial", "command", "chiseled", "signage"] }],
      shadow: [{ shadow: ["industrial", "industrial-lg", "glow-orange", "glow-amber", "glow-red", "glow-emerald"] }],
    },
  },
};

const twMerge = extendTailwindMerge(twMergeConfig);

/** `tailwind-variants` factory sharing the same token knowledge as `cn`. */
export const tv = createTV({ twMergeConfig });

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export type WithElementRef<T, U extends HTMLElement = HTMLElement> = T & { ref?: U | null };

type FlyAndScaleParams = {
	y?: number;
	x?: number;
	start?: number;
	duration?: number;
};

const defaultFlyAndScaleParams = { y: -8, x: 0, start: 0.95, duration: 150 };

export const flyAndScale = (node: Element, params?: FlyAndScaleParams): TransitionConfig => {
	const style = getComputedStyle(node);
	const transform = style.transform === "none" ? "" : style.transform;
	const withDefaults = { ...defaultFlyAndScaleParams, ...params };

	const scaleConversion = (valueA: number, scaleA: [number, number], scaleB: [number, number]) => {
		const [minA, maxA] = scaleA;
		const [minB, maxB] = scaleB;

		const percentage = (valueA - minA) / (maxA - minA);
		const valueB = percentage * (maxB - minB) + minB;

		return valueB;
	};

	const styleToString = (style: Record<string, number | string | undefined>): string => {
		return Object.keys(style).reduce((str, key) => {
			if (style[key] === undefined) return str;
			return str + `${key}:${style[key]};`;
		}, "");
	};

	return {
		duration: withDefaults.duration,
		easing: cubicOut,
		delay: 0,
		css: (t) => {
			const y = scaleConversion(t, [0, 1], [withDefaults.y, 0]);
			const x = scaleConversion(t, [0, 1], [withDefaults.x, 0]);
			const scale = scaleConversion(t, [0, 1], [withDefaults.start, 1]);

			return styleToString({
				transform: `${transform} translate3d(${x}px, ${y}px, 0) scale(${scale})`,
				opacity: t
			});
		}
	};
};