import { Fragment, Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import brandIcon from "../assets/agentpulse-icon.svg";
import { useOwnershipUi } from "../hooks/useOwnershipUi.js";
import { useRestoredTabsCheck } from "../hooks/useRestoredTabsCheck.js";
import { useSignOut } from "../hooks/useSignOut.js";
import { useUpdateSync } from "../hooks/useUpdateSync.js";
import { isAiDisabledError } from "../lib/api-errors.js";
import { type InboxWorkItem, type LabsFlag, api } from "../lib/api.js";
import { isAnyDialogOpen } from "../lib/dialog-open.js";
import { WS_DOT_LABELS, WS_DOT_SHORT } from "../lib/display-text.js";
import { formatProviderLabel } from "../lib/formatProviderLabel.js";
import { readInboxViewed, writeInboxViewed } from "../lib/inbox-viewed.js";
import { drawerItems, navItemCurrent } from "../lib/nav-items.js";
import { cn } from "../lib/utils.js";
import { useConnectionStore } from "../stores/connection-store.js";
import { useLabsStore } from "../stores/labs-store.js";
import { listRailsSidebar, useSessionListStore } from "../stores/session-list-store.js";
import { useUiVariantStore } from "../stores/ui-variant-store.js";
import { useUserStore } from "../stores/user-store.js";
import { DbSplitWarningBanner } from "./DbSplitWarningBanner.js";
import { LabsBadge } from "./LabsBadge.js";
import { LayoutIntroSlot, LayoutSwitchDrawerSlot } from "./LayoutSwitchSlot.js";
import { SessionTabs } from "./SessionTabs.js";
import { TopBar } from "./TopBar.js";
import { UpdateBadge } from "./UpdateBadge.js";
import { UpdateNotices } from "./UpdateNotices.js";

// The Current layout's open-session row loads only for people who chose it.
const OpenSessionsRow = lazy(() =>
	import("./current/OpenSessionsRow.js").then((m) => ({ default: m.OpenSessionsRow })),
);

// The session list beside session pages (Current only): the button row and the list load on demand.
const SessionListBar = lazy(() =>
	import("./current/session-list/SessionListChrome.js").then((m) => ({
		default: m.SessionListBar,
	})),
);
const SessionListPane = lazy(() =>
	import("./current/session-list/SessionListChrome.js").then((m) => ({
		default: m.SessionListPane,
	})),
);

const SIDEBAR_STORAGE_KEY = "agentpulse.sidebarCollapsed";

function loadSidebarCollapsed(): boolean {
	if (typeof localStorage === "undefined") return false;
	return localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
}

type NavItem = {
	to: string;
	label: string;
	/** An SVG path. */
	icon: string;
	labsFlag?: LabsFlag;
};

/** Current layout (M1): one grouping, Work / Library / Setup, on the desktop sidebar and the phone drawer. */
const WORK_PATHS = ["/", "/inbox", "/ask", "/search"];
const LIBRARY_PATHS = ["/projects", "/templates", "/analysis", "/digest"];

const SETUP_ICONS = {
	hosts:
		"M5 12h14M5 12a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v4a2 2 0 01-2 2M5 12a2 2 0 00-2 2v4a2 2 0 002 2h14a2 2 0 002-2v-4a2 2 0 00-2-2",
	setup: "M13 10V3L4 14h7v7l9-11h-7z",
	settings:
		"M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065zM15 12a3 3 0 11-6 0 3 3 0 016 0z",
};

function setupIcon(to: string): string {
	return to === "/hosts"
		? SETUP_ICONS.hosts
		: to === "/setup"
			? SETUP_ICONS.setup
			: SETUP_ICONS.settings;
}

function NavIcon({
	item,
	className,
	decorative,
}: { item: NavItem; className: string; decorative?: boolean }) {
	return (
		<svg
			aria-hidden={decorative ? "true" : undefined}
			className={className}
			fill="none"
			viewBox="0 0 24 24"
			stroke="currentColor"
			strokeWidth={1.5}
		>
			<path strokeLinecap="round" strokeLinejoin="round" d={item.icon} />
		</svg>
	);
}

interface NavSection {
	label: string | null;
	items: NavItem[];
}

export const navItems: NavItem[] = [
	{
		to: "/",
		label: "Dashboard",
		icon: "M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6",
	},
	{
		to: "/search",
		label: "Search",
		icon: "M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z",
	},
	{
		to: "/inbox",
		label: "Inbox",
		icon: "M3 8l9 6 9-6m-18 0v10a2 2 0 002 2h14a2 2 0 002-2V8m-18 0V6a2 2 0 012-2h14a2 2 0 012 2v2",
		labsFlag: "inbox",
	},
	{
		to: "/digest",
		label: "Digest",
		icon: "M9 17v-6h13v6M9 17a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2h2a2 2 0 012 2v6zm3-4l2 2 4-4",
		labsFlag: "digest",
	},
	{
		to: "/ask",
		label: "Ask",
		icon: "M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z",
		labsFlag: "askAssistant",
	},
	{
		to: "/analysis",
		label: "Analysis",
		icon: "M5 20v-7m7 7V4m7 16v-10",
		labsFlag: "analysisReports",
	},
	{
		to: "/projects",
		label: "Projects",
		icon: "M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z",
	},
	{
		to: "/templates",
		label: "Templates",
		icon: "M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586A2 2 0 0114 3.586l3.414 3.414A2 2 0 0118 8.414V19a2 2 0 01-2 2z",
	},
	// Setup / Hosts / Settings used to live here. They moved into the
	// top-bar Admin / User dropdowns so the side nav stays focused on
	// content/workflow destinations.
];

export function Layout() {
	useUpdateSync();
	// Mounted here, not in either strip, so a restored tab for a deleted session closes whichever layout is shown.
	useRestoredTabsCheck();
	const currentLayout = useUiVariantStore((s) => s.variant === "current");
	const introPending = useUiVariantStore((s) => s.introPending);
	const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
	const [sidebarCollapsed, setSidebarCollapsed] = useState(loadSidebarCollapsed);
	const labsFlags = useLabsStore((s) => s.flags);
	const user = useUserStore((s) => s.user);
	const ownershipUi = useOwnershipUi();
	const drawer = drawerItems(ownershipUi, { isLocal: user?.source === "local" });
	const navigate = useNavigate();
	const { handleSignOut: signOut, signOutUrl } = useSignOut();
	const location = useLocation();
	const inboxIndicator = useInboxIndicator(
		labsFlags === null || labsFlags.inbox !== false,
		location.pathname === "/inbox",
	);

	// The Current layout's session list sits beside session pages; drawn inline it folds this sidebar to its icon rail.
	const onSessionPage = currentLayout && location.pathname.startsWith("/sessions/");
	const autoRailed = useSessionListStore((s) => onSessionPage && listRailsSidebar(s));
	const railed = sidebarCollapsed || autoRailed;

	const menuButtonRef = useRef<HTMLButtonElement>(null);
	const firstNavItemRef = useRef<HTMLAnchorElement>(null);
	const primaryNavRef = useRef<HTMLElement>(null);

	// Global search shortcut: `/` or `⌘K` navigates to /search (U-M3).
	// Guard: skip when focus is inside any text-entry element so typing
	// normal characters isn't hijacked, and while a modal dialog is open (a button
	// inside it would otherwise navigate the page away behind it).
	useEffect(() => {
		function onKeyDown(e: KeyboardEvent) {
			if (isAnyDialogOpen()) return;
			const tag = (e.target as HTMLElement).tagName;
			const isTyping =
				tag === "INPUT" ||
				tag === "TEXTAREA" ||
				tag === "SELECT" ||
				(e.target as HTMLElement).isContentEditable;
			if (isTyping) return;

			const isSlash = e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey;
			const isCmdK = e.key === "k" && (e.metaKey || e.ctrlKey) && !e.altKey;

			if (isSlash || isCmdK) {
				e.preventDefault();
				navigate("/search");
			}
		}
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [navigate]);

	// Focus management for mobile menu (C7 / S-9).
	// On open: move focus to the first nav item so keyboard users can tab
	// through without extra steps. Focus-restore on close is handled
	// synchronously in each close-trigger handler (Escape key, outside-click)
	// before the portal unmounts, so we only need the open-path here.
	useEffect(() => {
		if (!mobileMenuOpen) return;
		// Yield one tick so the portal renders before we try to focus.
		const id = requestAnimationFrame(() => {
			firstNavItemRef.current?.focus();
		});
		return () => cancelAnimationFrame(id);
	}, [mobileMenuOpen]);

	// Escape closes the mobile menu (C7 / S-9).
	useEffect(() => {
		if (!mobileMenuOpen) return;
		function onKeyDown(e: KeyboardEvent) {
			if (e.key === "Escape") {
				setMobileMenuOpen(false);
				menuButtonRef.current?.focus();
			}
		}
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [mobileMenuOpen]);

	async function handleSignOut() {
		setMobileMenuOpen(false);
		await signOut();
	}

	// Hide nav items whose labs flag is explicitly disabled. When flags
	// haven't loaded yet, show everything (flags === null).
	const visibleNavItems = navItems.filter(
		(item) => !item.labsFlag || labsFlags === null || labsFlags[item.labsFlag] !== false,
	);

	// One rule for Labs items in the Current layout: shown only while the flag is explicitly on (hidden while flags
	// load), and each carries the Labs badge. Classic keeps its older rule above.
	const inLabsOrCore = (item: NavItem) => !item.labsFlag || labsFlags?.[item.labsFlag] === true;
	const byPaths = (paths: string[]) =>
		paths
			.map((to) => navItems.find((item) => item.to === to))
			.filter((item): item is NavItem => item !== undefined && inLabsOrCore(item));
	const sections: NavSection[] = currentLayout
		? [
				{ label: "Work", items: byPaths(WORK_PATHS) },
				{ label: "Library", items: byPaths(LIBRARY_PATHS) },
				{
					label: "Setup",
					items: drawer.links.map((link) => ({ ...link, icon: setupIcon(link.to) })),
				},
			]
		: [{ label: null, items: visibleNavItems }];

	useEffect(() => {
		try {
			localStorage.setItem(SIDEBAR_STORAGE_KEY, sidebarCollapsed ? "1" : "0");
		} catch {
			// storage unavailable — ignore
		}
	}, [sidebarCollapsed]);

	return (
		<div className="flex h-dvh bg-background">
			{/* Mobile top bar (z-40: stays above the menu overlay and any
			    sticky page chrome at z-10/z-20 so the hamburger-close
			    button is always reachable). */}
			<div className="md:hidden fixed top-0 left-0 right-0 z-40 surface-glass border-b border-border px-3 h-14 flex items-center justify-between">
				<div className="flex items-center gap-2.5 min-w-0">
					<div className="w-8 h-8 rounded-lg flex items-center justify-center overflow-hidden glow-primary-sm">
						<img src={brandIcon} alt="" className="w-8 h-8" />
					</div>
					<div className="flex items-center gap-1.5">
						<span className="text-sm font-semibold tracking-tight text-foreground truncate">
							AgentPulse
						</span>
					</div>
				</div>
				{/* Mobile WS state dot — mirrors the desktop WsStatusChip color semantics */}
				<MobileWsDot />
				<UpdateBadge surface="mobile" />
				<button
					ref={menuButtonRef}
					type="button"
					onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
					aria-label={mobileMenuOpen ? "Close navigation menu" : "Open navigation menu"}
					aria-expanded={mobileMenuOpen}
					aria-controls="primary-navigation"
					className={cn(
						"text-muted-foreground p-1.5 hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded",
						currentLayout && "flex min-h-11 min-w-11 items-center justify-center",
					)}
				>
					<svg
						aria-hidden="true"
						className="w-5 h-5"
						fill="none"
						viewBox="0 0 24 24"
						stroke="currentColor"
						strokeWidth={1.5}
					>
						{mobileMenuOpen ? (
							<path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
						) : (
							<path
								strokeLinecap="round"
								strokeLinejoin="round"
								d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5"
							/>
						)}
					</svg>
				</button>
			</div>

			{/* Mobile menu overlay — rendered via portal to <body> so it
			    escapes the Layout stacking context. iOS Safari has a
			    known bug where `sticky` children of an inner scroll
			    container can paint above `fixed` elements from an outer
			    ancestor regardless of z-index; the portal avoids that
			    class of issues entirely. */}
			{mobileMenuOpen &&
				createPortal(
					<div
						className="md:hidden fixed inset-0 z-30 bg-black/60 backdrop-blur-sm animate-fade"
						onClick={() => {
							setMobileMenuOpen(false);
							menuButtonRef.current?.focus();
						}}
					>
						<nav
							ref={primaryNavRef}
							id="primary-navigation"
							className="absolute top-14 left-0 right-0 surface-glass border-b border-border p-2 space-y-0.5 animate-in max-h-[calc(100vh-3.5rem)] overflow-y-auto"
							onClick={(e) => e.stopPropagation()}
						>
							{user && (
								<div className="flex items-center gap-2 px-3 py-2 mb-1 border-b border-border/70">
									<span className="inline-flex items-center justify-center w-7 h-7 rounded-full bg-primary/15 text-primary text-xs font-bold">
										{user.name.charAt(0).toUpperCase()}
									</span>
									<div className="min-w-0 flex-1">
										<div className="text-sm text-foreground truncate">{user.name}</div>
										<div className="text-[10px] uppercase tracking-wider text-muted-foreground">
											{user.source === "forwardauth" || user.source === "authentik"
												? user.provider
													? formatProviderLabel(user.provider)
													: "Authentik"
												: user.source === "local"
													? "Local account"
													: "API key"}
										</div>
									</div>
								</div>
							)}

							{sections.map((section, sectionIndex) => (
								<Fragment key={section.label ?? "all"}>
									{section.label && (
										<div
											className={cn(
												"px-3 pb-1 text-[10px] uppercase tracking-wider text-muted-foreground",
												sectionIndex === 0 ? "pt-1" : "pt-3",
											)}
										>
											{section.label}
										</div>
									)}
									{section.items.map((item, index) => (
										<Link
											key={item.to}
											to={item.to}
											aria-current={navItemCurrent(item.to, location.pathname) ? "page" : undefined}
											ref={sectionIndex === 0 && index === 0 ? firstNavItemRef : undefined}
											onClick={() => setMobileMenuOpen(false)}
											className={cn(
												"flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-all",
												navItemCurrent(item.to, location.pathname)
													? "bg-primary/10 text-primary glow-primary-sm"
													: "text-muted-foreground hover:text-foreground hover:bg-accent/50",
											)}
										>
											<NavIcon item={item} className="w-4 h-4 flex-shrink-0" />
											<span className="flex-1">{item.label}</span>
											{item.to === "/inbox" && inboxIndicator && (
												<InboxNavPills
													total={inboxIndicator.total}
													hasNew={inboxIndicator.hasNew}
												/>
											)}
											{item.labsFlag && <LabsBadge />}
										</Link>
									))}
								</Fragment>
							))}

							<div className="mt-2 pt-2 border-t border-border/70 space-y-0.5">
								{!currentLayout && (
									<>
										<div className="px-3 py-1 text-[10px] uppercase tracking-wider text-muted-foreground">
											{drawer.heading}
										</div>
										{drawer.links.map((item) => (
											<NavLink
												key={item.to}
												to={item.to}
												onClick={() => setMobileMenuOpen(false)}
												className={({ isActive }) =>
													cn(
														"block rounded-lg px-3 py-2 text-sm transition-all",
														isActive
															? "bg-primary/10 text-primary"
															: "text-muted-foreground hover:text-foreground hover:bg-accent/50",
													)
												}
											>
												{item.label}
											</NavLink>
										))}
									</>
								)}
								<LayoutSwitchDrawerSlot onDone={() => setMobileMenuOpen(false)} />
								{user && (
									<button
										type="button"
										onClick={handleSignOut}
										className="block w-full text-left rounded-lg px-3 py-2 text-sm text-red-300 hover:bg-red-500/10"
									>
										Sign out
									</button>
								)}
							</div>
						</nav>
					</div>,
					document.body,
				)}

			{/* Desktop sidebar */}
			<aside
				className={cn(
					"hidden md:flex flex-shrink-0 border-r border-border bg-card/50 flex-col transition-[width] duration-200",
					railed ? "w-[56px]" : "w-[220px]",
				)}
			>
				{/* Brand + collapse toggle */}
				<div
					className={cn(
						"border-b border-border flex items-center",
						railed ? "px-2 py-4 justify-center" : "px-4 py-5 justify-between gap-2",
					)}
				>
					<div className={cn("flex items-center min-w-0", railed ? "" : "gap-2.5")}>
						<div
							className={cn(
								"rounded-xl flex items-center justify-center overflow-hidden glow-primary-sm flex-shrink-0",
								railed ? "w-8 h-8" : "w-9 h-9",
							)}
						>
							<img src={brandIcon} alt="" className={cn(railed ? "w-8 h-8" : "w-9 h-9")} />
						</div>
						{!railed && (
							<div className="min-w-0">
								<span className="text-[13px] font-bold tracking-tight text-foreground">
									AgentPulse
								</span>
								<div className="flex items-center gap-1 mt-0.5">
									<span className="text-[9px] font-mono text-primary/70 bg-primary/8 px-1 py-0.5 rounded leading-none">
										v{import.meta.env.VITE_APP_VERSION ?? "dev"}
									</span>
								</div>
							</div>
						)}
					</div>
					{!railed && (
						<button
							type="button"
							onClick={() => setSidebarCollapsed(true)}
							title="Collapse sidebar"
							aria-label="Collapse sidebar"
							className="text-muted-foreground hover:text-foreground hover:bg-accent/50 rounded p-1 flex-shrink-0 transition-colors"
						>
							<svg
								className="w-4 h-4"
								fill="none"
								viewBox="0 0 24 24"
								stroke="currentColor"
								strokeWidth={1.5}
							>
								<path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
							</svg>
						</button>
					)}
				</div>

				{railed && (
					<button
						type="button"
						onClick={() => {
							if (sidebarCollapsed) setSidebarCollapsed(false);
							else {
								// The session list folded the sidebar: expanding it puts the list away.
								const list = useSessionListStore.getState();
								if (list.mode === "inline") list.setInlineCollapsed(true);
								else list.setOpen(false);
							}
						}}
						title={
							autoRailed && !sidebarCollapsed
								? "Expand sidebar (hides the session list)"
								: "Expand sidebar"
						}
						aria-label={
							autoRailed && !sidebarCollapsed
								? "Expand sidebar and hide the session list"
								: "Expand sidebar"
						}
						className="mx-2 mt-2 text-muted-foreground hover:text-foreground hover:bg-accent/50 rounded p-1.5 flex items-center justify-center transition-colors"
					>
						<svg
							className="w-4 h-4"
							fill="none"
							viewBox="0 0 24 24"
							stroke="currentColor"
							strokeWidth={1.5}
						>
							<path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
						</svg>
					</button>
				)}

				{/* Navigation */}
				<nav className={cn("flex-1 py-3 space-y-0.5", railed ? "px-2" : "px-2")}>
					{sections.map((section, sectionIndex) => (
						<Fragment key={section.label ?? "all"}>
							{section.label &&
								(railed ? (
									sectionIndex > 0 && <div className="mx-2 my-2 border-t border-border/70" />
								) : (
									<div
										className={cn(
											"px-3 pb-1 text-[10px] uppercase tracking-wider text-muted-foreground",
											sectionIndex === 0 ? "pt-1" : "pt-3",
										)}
									>
										{section.label}
									</div>
								))}
							{section.items.map((item) => (
								<Link
									key={item.to}
									to={item.to}
									aria-current={navItemCurrent(item.to, location.pathname) ? "page" : undefined}
									title={railed ? item.label : undefined}
									aria-label={railed ? item.label : undefined}
									className={cn(
										"group flex items-center rounded-lg text-[13px] font-medium transition-all duration-200",
										railed ? "justify-center p-2" : "gap-3 px-3 py-2",
										navItemCurrent(item.to, location.pathname)
											? "bg-primary/10 text-primary border border-primary/15"
											: "text-muted-foreground hover:text-foreground hover:bg-accent/50 border border-transparent",
									)}
								>
									<NavIcon
										item={item}
										decorative={railed}
										className="w-[15px] h-[15px] flex-shrink-0 transition-colors"
									/>
									{!railed && (
										<>
											<span className="flex-1">{item.label}</span>
											{item.to === "/inbox" && inboxIndicator && (
												<InboxNavPills
													total={inboxIndicator.total}
													hasNew={inboxIndicator.hasNew}
												/>
											)}
											{item.labsFlag && <LabsBadge />}
										</>
									)}
								</Link>
							))}
						</Fragment>
					))}
				</nav>

				{/* Footer */}
				{!railed && (
					<div className="px-4 py-3 border-t border-border">
						<p className="text-[10px] font-mono text-muted-foreground/60 tracking-wide uppercase">
							Open Source &middot; MIT
						</p>
					</div>
				)}
			</aside>

			{onSessionPage && (
				<Suspense fallback={null}>
					<SessionListPane />
				</Suspense>
			)}

			{/* Main column: top bar (Admin + User) + tabs strip + scrollable content */}
			<div className="flex flex-col flex-1 min-w-0 mt-14 md:mt-0">
				<DbSplitWarningBanner />
				<UpdateNotices />
				<TopBar hideAdminMenu={currentLayout} />
				{currentLayout ? (
					<Suspense fallback={null}>
						<OpenSessionsRow />
					</Suspense>
				) : (
					<SessionTabs />
				)}
				{onSessionPage && (
					<Suspense fallback={null}>
						<SessionListBar />
					</Suspense>
				)}
				{/* On a session page the page scrolls itself to its content, which would hide a strip inside main: a fixed-height sibling above it instead. */}
				{introPending && onSessionPage && (
					<div className="flex-shrink-0">
						<LayoutIntroSlot />
					</div>
				)}
				<main className="flex-1 overflow-x-hidden overflow-y-auto bg-dots">
					{/* Inside main elsewhere, so keyboard focus meets it with the page content instead of skipping past it. */}
					{introPending && !onSessionPage && <LayoutIntroSlot />}
					<Outlet />
				</main>
			</div>
		</div>
	);
}

/**
 * 6px colored dot surfacing WS connection state on mobile (M5 / U-H1-mobile).
 * The state is also named (accessible name and tooltip), so it is not signalled by color alone.
 */
function MobileWsDot() {
	const wsState = useConnectionStore((s) => s.wsState);
	const colorClass =
		wsState === "connected"
			? "bg-emerald-400"
			: wsState === "reconnecting"
				? "bg-amber-400 ws-reconnect-pulse"
				: "bg-red-400/70";
	const short = WS_DOT_SHORT[wsState];
	return (
		<span className="ml-auto flex items-center gap-1.5">
			{short && (
				<span aria-hidden="true" className="text-[11px] text-muted-foreground">
					{short}
				</span>
			)}
			<span
				role="img"
				aria-label={WS_DOT_LABELS[wsState]}
				title={WS_DOT_LABELS[wsState]}
				className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${colorClass}`}
			/>
		</span>
	);
}

function InboxNavPills({ total, hasNew }: { total: number; hasNew: boolean }) {
	if (total <= 0 && !hasNew) return null;

	return (
		<span className="flex items-center gap-1">
			{total > 0 && (
				<span className="inline-flex min-w-5 items-center justify-center rounded-full border border-border bg-background px-1.5 py-0.5 text-[10px] font-mono leading-none text-foreground">
					{total > 99 ? "99+" : total}
				</span>
			)}
			{hasNew && (
				<span className="inline-flex items-center justify-center rounded-full border border-primary/30 bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase leading-none tracking-wide text-primary">
					New
				</span>
			)}
		</span>
	);
}

function timestampForInboxItem(item: InboxWorkItem): number {
	switch (item.kind) {
		case "hitl":
			return Date.parse(item.openedAt);
		case "stuck":
			return Date.parse(item.since);
		case "failed_proposal":
		case "watcher_report":
			return Date.parse(item.at);
		case "risky":
			return 0;
		default:
			return 0;
	}
}

function storageOrUndefined(): Storage | undefined {
	return typeof localStorage === "undefined" ? undefined : localStorage;
}

function useInboxIndicator(enabled: boolean, viewingInbox: boolean) {
	const [total, setTotal] = useState(0);
	const [latestItemAt, setLatestItemAt] = useState(0);
	const userId = useUserStore((s) => s.userId);
	const [viewed, setViewed] = useState(() => readInboxViewed(storageOrUndefined(), userId));
	const viewedFor = useRef(userId);
	if (viewedFor.current !== userId) {
		viewedFor.current = userId;
		setViewed(readInboxViewed(storageOrUndefined(), userId));
	}

	useEffect(() => {
		if (!enabled) {
			setTotal(0);
			setLatestItemAt(0);
			return;
		}

		let cancelled = false;

		async function load() {
			try {
				const inbox = await api.getAiInbox({ limit: 1 });
				if (cancelled) return;
				setTotal(inbox.total);
				setLatestItemAt(inbox.items[0] ? timestampForInboxItem(inbox.items[0]) : 0);
			} catch (err) {
				if (cancelled) return;
				// The feature is off: every later poll would be the same refusal.
				if (isAiDisabledError(err)) clearInterval(interval);
			}
		}

		const interval = setInterval(load, 15_000);
		void load();
		return () => {
			cancelled = true;
			clearInterval(interval);
		};
	}, [enabled]);

	useEffect(() => {
		if (!enabled || !viewingInbox) return;
		const nextViewedAt = Math.max(Date.now(), latestItemAt);
		const next = { at: nextViewedAt, total };
		writeInboxViewed(storageOrUndefined(), userId, next);
		setViewed(next);
	}, [enabled, viewingInbox, latestItemAt, total, userId]);

	return useMemo(
		() => ({
			total,
			hasNew: total > 0 && (latestItemAt > viewed.at || total > viewed.total),
		}),
		[total, latestItemAt, viewed],
	);
}
