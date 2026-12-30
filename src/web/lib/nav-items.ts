import type { OwnershipUi } from "./ownership-ui.js";

export interface NavLinkItem {
	to: string;
	label: string;
}

const SETTINGS: NavLinkItem = { to: "/settings", label: "Settings" };
const USERS: NavLinkItem = { to: "/settings?panel=team", label: "Users" };
const CHANGE_PASSWORD: NavLinkItem = { to: "/settings?panel=account", label: "Change password" };

/** Setup and Hosts: where a person wires up their own machines. */
export function machinesMenuItems(ui: OwnershipUi): NavLinkItem[] {
	return [
		{ to: "/setup", label: ui.showTeamCopy ? "Set up hooks" : "Setup" },
		{ to: "/hosts", label: "Hosts" },
	];
}

export function userMenuItems(ui: OwnershipUi, account: { isLocal: boolean }): NavLinkItem[] {
	return [
		SETTINGS,
		...(ui.showUsersLink ? [USERS] : []),
		...(account.isLocal ? [CHANGE_PASSWORD] : []),
	];
}

/** The mobile drawer's second group. Solo keeps today's three links; in team mode a local account also gets Change password, since a phone has no user menu to find it in. */
export function drawerItems(
	ui: OwnershipUi,
	account: { isLocal: boolean },
): { heading: string; links: NavLinkItem[] } {
	return {
		heading: ui.machinesMenuLabel,
		links: [
			...machinesMenuItems(ui),
			SETTINGS,
			...(ui.showUsersLink ? [USERS] : []),
			...(ui.showTeamCopy && account.isLocal ? [CHANGE_PASSWORD] : []),
		],
	};
}

/**
 * Whether a primary nav item is the current one. The Dashboard also owns the session pages (`/sessions/:id` is
 * where a dashboard card leads, and its back link says "Back to dashboard"); every other item is current on its
 * own path and below it. There is no Sessions item: `/sessions` was the dashboard under a second name.
 */
export function navItemCurrent(to: string, pathname: string): boolean {
	if (to === "/") return pathname === "/" || pathname.startsWith("/sessions/");
	return pathname === to || pathname.startsWith(`${to}/`);
}

/** Where the old `/sessions` address goes: the dashboard, keeping any query or fragment. */
export function sessionsRedirectTarget(location: { search: string; hash: string }) {
	return { pathname: "/", search: location.search, hash: location.hash };
}
