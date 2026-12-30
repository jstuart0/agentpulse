import type { ComponentPropsWithRef, ReactNode } from "react";
import { type PageKey, currentHeadingClass } from "../lib/page-registry.js";
import { useUiVariantStore } from "../stores/ui-variant-store.js";

/**
 * A page's h1 (UI usability audit M5). Classic draws it exactly as it always was. The Current layout keeps it for
 * screen readers but doesn't draw it when it only repeats the nav tab's name (`page-registry.ts` decides).
 * One of the few files that read the layout (`ui-variant-guard.test.ts`).
 */
export function PageHeading({
	page,
	className,
	children,
	...rest
}: {
	page: PageKey;
	className: string;
	children: ReactNode;
} & Omit<ComponentPropsWithRef<"h1">, "className" | "children">) {
	const variant = useUiVariantStore((s) => s.variant);
	return (
		<h1
			{...rest}
			className={variant === "classic" ? className : currentHeadingClass(page, className)}
		>
			{children}
		</h1>
	);
}
