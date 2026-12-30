import type { SessionActionAccess } from "./session-action-access.js";

export type CardMenuItemId = "rename" | "pin" | "archive" | "delete";
export interface CardMenuItem {
	id: CardMenuItemId;
	label: string;
	danger?: true;
}

/**
 * What the phone card's "⋯" menu offers, from the same rules the desktop hover buttons follow: Rename, Pin and
 * (for an inactive session) Archive and Delete, each only where the viewer may. Order is fixed.
 */
export function cardMenuItems(
	access: Pick<SessionActionAccess, "canRename" | "canPin" | "canArchive" | "canDelete">,
	session: { isPinned: boolean; isArchived: boolean },
	isManageable: boolean,
): CardMenuItem[] {
	const items: CardMenuItem[] = [];
	if (access.canRename) items.push({ id: "rename", label: "Rename" });
	if (access.canPin) items.push({ id: "pin", label: session.isPinned ? "Unpin" : "Pin" });
	if (isManageable && access.canArchive && !session.isArchived)
		items.push({ id: "archive", label: "Archive" });
	if (isManageable && access.canDelete) items.push({ id: "delete", label: "Delete", danger: true });
	return items;
}
