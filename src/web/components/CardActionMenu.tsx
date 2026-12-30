import { MoreHorizontal } from "lucide-react";

/**
 * The phone card's "⋯" disclosure (UI usability audit, Low): one 44px button in place of up to four icon buttons
 * that squeezed the session name. It opens a row of labelled buttons in the card's flow (the card clips overflow,
 * so a floating popover would be cut off). Escape or choosing an item closes it and returns focus to the button.
 */
export function cardMenuPanelId(sessionId: string): string {
	return `card-menu-${sessionId}`;
}

export function CardMenuButton({
	sessionId,
	name,
	open,
	onToggle,
	buttonRef,
}: {
	sessionId: string;
	name: string;
	open: boolean;
	onToggle: () => void;
	buttonRef: React.RefObject<HTMLButtonElement | null>;
}) {
	return (
		<button
			ref={buttonRef}
			type="button"
			aria-label={`More actions for ${name}`}
			aria-expanded={open}
			aria-controls={cardMenuPanelId(sessionId)}
			title="More actions"
			onClick={(e) => {
				e.stopPropagation();
				onToggle();
			}}
			className="md:hidden flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
		>
			<MoreHorizontal className="h-4 w-4" aria-hidden="true" />
		</button>
	);
}
