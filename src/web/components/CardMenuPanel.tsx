import { useEffect, useRef } from "react";
import { type CardMenuItem, type CardMenuItemId, focusAfterChoice } from "../lib/card-menu.js";
import { cardMenuPanelId } from "./CardActionMenu.js";

/** The opened row of a phone card's menu. Its own chunk: nobody pays for it until a card's "..." is pressed. */
export function CardMenuPanel({
	sessionId,
	items,
	onChoose,
	onClose,
	returnFocusTo,
}: {
	sessionId: string;
	items: CardMenuItem[];
	onChoose: (id: CardMenuItemId, e: React.MouseEvent) => void;
	onClose: () => void;
	returnFocusTo: React.RefObject<HTMLButtonElement | null>;
}) {
	const first = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		first.current?.focus();
	}, []);
	return (
		<div
			id={cardMenuPanelId(sessionId)}
			className="md:hidden mb-2 flex flex-wrap items-center gap-1.5"
			onClick={(e) => e.stopPropagation()}
			onKeyDown={(e) => {
				if (e.key !== "Escape") return;
				e.stopPropagation();
				onClose();
				returnFocusTo.current?.focus();
			}}
		>
			{items.map((item, index) => (
				<button
					key={item.id}
					ref={index === 0 ? first : undefined}
					type="button"
					onClick={(e) => {
						onChoose(item.id, e);
						onClose();
						if (focusAfterChoice(item.id) === "menu_button") returnFocusTo.current?.focus();
					}}
					className={`min-h-[44px] rounded-md border px-3 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
						item.danger
							? "border-red-500/30 text-red-600 hover:bg-red-500/10 dark:text-red-400"
							: "border-border text-foreground hover:bg-muted"
					}`}
				>
					{item.label}
				</button>
			))}
		</div>
	);
}
