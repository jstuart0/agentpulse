import { useEffect, useState } from "react";
import { NavLink } from "react-router-dom";
import { useDropdownClose } from "../hooks/useDropdownClose.js";
import { useOwnershipUi } from "../hooks/useOwnershipUi.js";
import { useSignOut } from "../hooks/useSignOut.js";
import { formatProviderLabel } from "../lib/formatProviderLabel.js";
import { machinesMenuItems, userMenuItems } from "../lib/nav-items.js";
import { useUserStore } from "../stores/user-store.js";
import { UpdateBadge } from "./UpdateBadge.js";
import { WsStatusChip } from "./WsStatusChip.js";

/**
 * Persistent top bar. Desktop: right-aligned Admin + User dropdowns
 * (side nav carries workflow-focused links only). Mobile users still
 * see the hamburger top bar from Layout; this bar renders *below* it
 * and shows the same Admin + User chips compactly so phone users can
 * still reach Setup / Settings / Sign out without opening the drawer.
 * `hideAdminMenu`: the Current layout's sidebar groups Setup and Hosts, so the bar doesn't repeat them.
 */
export function TopBar({ hideAdminMenu = false }: { hideAdminMenu?: boolean }) {
	const user = useUserStore((s) => s.user);
	const signOutUrl = useUserStore((s) => s.signOutUrl);
	const disableAuth = useUserStore((s) => s.disableAuth);

	// relative + z-30 lifts TopBar above SessionTabs (z-20 below it in
	// DOM order) so the dropdown menus aren't painted under the tab strip.
	return (
		<div className="hidden md:flex relative z-30 items-center justify-end gap-2 px-6 py-2 border-b border-border bg-background/90 backdrop-blur-sm flex-shrink-0">
			{/* WS connection state — left-aligned so it doesn't crowd the menus */}
			<span className="mr-auto">
				<WsStatusChip />
			</span>
			<UpdateBadge surface="desktop" />
			{!hideAdminMenu && <AdminMenu />}
			<UserMenu user={user} signOutUrl={signOutUrl} disableAuth={disableAuth} />
		</div>
	);
}

function AdminMenu() {
	const [open, setOpen] = useState(false);
	const ref = useDropdownClose(() => setOpen(false));
	const ui = useOwnershipUi();
	return (
		<div className="relative" ref={ref}>
			<button
				type="button"
				aria-expanded={open}
				aria-haspopup="menu"
				onClick={() => setOpen((v) => !v)}
				className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted"
			>
				<svg
					className="w-3.5 h-3.5"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth={2}
				>
					<path
						strokeLinecap="round"
						strokeLinejoin="round"
						d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
					/>
				</svg>
				{ui.machinesMenuLabel}
				<svg
					className="w-3 h-3 opacity-70"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth={2}
				>
					<path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
				</svg>
			</button>
			{open && (
				<MenuPanel onClose={() => setOpen(false)}>
					{machinesMenuItems(ui).map((item) => (
						<MenuLink
							key={item.to}
							to={item.to}
							label={item.label}
							onClick={() => setOpen(false)}
						/>
					))}
				</MenuPanel>
			)}
		</div>
	);
}

function UserMenu({
	user,
	signOutUrl: _signOutUrl,
	disableAuth,
}: {
	// "authentik" retained for one release to tolerate cached responses from a
	// pre-Phase-1 backend. New responses emit "forwardauth".
	user: {
		name: string;
		source: "forwardauth" | "authentik" | "api_key" | "local";
		provider?: string | null;
	} | null;
	signOutUrl: string | null;
	disableAuth: boolean;
}) {
	const [open, setOpen] = useState(false);
	const ref = useDropdownClose(() => setOpen(false));
	const { handleSignOut: signOut, signOutUrl } = useSignOut();
	const label = user?.name ?? (disableAuth ? "anonymous" : "signed out");
	const initial = label.charAt(0).toUpperCase();
	// Prefer provider (Phase 1+) for the display label; fall back to "Authentik"
	// for cached responses that still carry source === "authentik" (no provider field).
	const isForwardauth = user?.source === "forwardauth" || user?.source === "authentik";
	const sourceLabel = isForwardauth
		? user?.provider
			? formatProviderLabel(user.provider)
			: "Authentik"
		: user?.source === "local"
			? "Local account"
			: "API key";
	const isLocal = user?.source === "local";
	const ui = useOwnershipUi();

	async function handleSignOut() {
		setOpen(false);
		await signOut();
	}

	return (
		<div className="relative" ref={ref}>
			<button
				type="button"
				aria-expanded={open}
				aria-haspopup="menu"
				onClick={() => setOpen((v) => !v)}
				className="inline-flex items-center gap-2 rounded-md border border-border bg-background px-2 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
				title={user ? `${user.name} (${user.source})` : undefined}
			>
				<span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-primary/15 text-primary text-[10px] font-bold">
					{initial}
				</span>
				<span className="max-w-[10rem] truncate">{label}</span>
				<svg
					className="w-3 h-3 opacity-70"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth={2}
				>
					<path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
				</svg>
			</button>
			{open && (
				<MenuPanel onClose={() => setOpen(false)} align="right">
					{user && (
						<div className="px-3 pt-2 pb-1 text-[10px] uppercase tracking-wider text-muted-foreground">
							Signed in · {sourceLabel}
						</div>
					)}
					{userMenuItems(ui, { isLocal }).map((item) => (
						<MenuLink
							key={item.to}
							to={item.to}
							label={item.label}
							onClick={() => setOpen(false)}
						/>
					))}
					{user && (
						<button
							type="button"
							onClick={handleSignOut}
							className="block w-full text-left px-3 py-2 text-xs text-red-300 hover:bg-red-500/10"
						>
							Sign out
						</button>
					)}
					{disableAuth && (
						<div className="px-3 py-2 text-[10px] text-muted-foreground">
							DISABLE_AUTH is on — no sign-out applies.
						</div>
					)}
				</MenuPanel>
			)}
		</div>
	);
}

function MenuPanel({
	children,
	onClose,
	align = "right",
}: {
	children: React.ReactNode;
	onClose: () => void;
	align?: "left" | "right";
}) {
	useEffect(() => {
		function onKey(e: KeyboardEvent) {
			if (e.key === "Escape") onClose();
		}
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose]);
	return (
		<div
			role="menu"
			className={`absolute top-full mt-1 z-30 min-w-[12rem] rounded-md border border-border bg-card shadow-lg py-1 ${
				align === "right" ? "right-0" : "left-0"
			}`}
		>
			{children}
		</div>
	);
}

function MenuLink({
	to,
	label,
	onClick,
}: {
	to: string;
	label: string;
	onClick: () => void;
}) {
	return (
		<NavLink
			to={to}
			onClick={onClick}
			className={({ isActive }) =>
				`block px-3 py-2 text-xs hover:bg-muted ${
					isActive ? "text-primary font-medium" : "text-foreground"
				}`
			}
		>
			{label}
		</NavLink>
	);
}
