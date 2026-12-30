import { ChevronRight, PanelLeftClose, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link, useMatch } from "react-router-dom";
import { api } from "../../../lib/api.js";
import { projectFilterPath } from "../../../lib/project-filter.js";
import { formatTimeAgo } from "../../../lib/utils.js";
import { useDashboardScopeStore } from "../../../stores/dashboard-scope-store.js";
import { noteOpenedFromList } from "../../../stores/forget-gone-sessions.js";
import { StatusBadge } from "../../StatusBadge.js";
import { statusOf } from "../session-list/session-list-model.js";
import type { SessionTreeController, TreeSnapshot } from "./session-tree-controller.js";
import {
	type NodeView,
	TREE_KEYS,
	type TreeItem,
	type TreeKey,
	type TypeAheadBuffer,
	buildItems,
	extendBuffer,
	isTypeAheadKey,
	keyboardStep,
	orderLike,
	tabStopId,
	typeAheadTarget,
} from "./session-tree-model.js";
import { useSessionTree } from "./useSessionTree.js";

interface PanelProps {
	headingId: string;
	onPick: () => void;
	onClose: () => void;
	closeLabel: string;
}

/** The same row the By status list draws (its gap and heights), so the two arrangements line up. */
const SESSION_ROW_CLASS =
	"flex min-h-11 w-full flex-col justify-center gap-0.5 py-1 pl-8 pr-3 text-left text-sm focus:outline-none focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:min-h-9";

const OUTSIDE_PROJECT_NOTE = "Sessions outside a project are listed under By status.";

const ROW_CLASS =
	"flex min-h-11 w-full items-center gap-2 px-3 text-left text-sm focus:outline-none focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:min-h-9";

/** The project tree, loaded as its own chunk when the viewer picks "Project tree". */
export default function SessionTreePanel({ headingId, onPick, onClose, closeLabel }: PanelProps) {
	const { snapshot, controller } = useSessionTree(true);
	const match = useMatch("/sessions/:sessionId");
	const currentId = match?.params.sessionId ?? null;

	useEffect(() => {
		controller.setCurrent(
			currentId,
			currentId ? async (id) => (await api.getSession(id)).session : null,
		);
	}, [controller, currentId]);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex-shrink-0 border-b border-border/60 px-3 py-2">
				<div className="flex items-center justify-between gap-2">
					<h2 id={headingId} className="text-sm font-semibold text-foreground">
						Sessions
					</h2>
					<button
						type="button"
						onClick={onClose}
						aria-label={closeLabel}
						title={closeLabel}
						className={`flex min-h-11 min-w-11 items-center justify-center rounded text-muted-foreground hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${closeLabel === "Hide sessions" ? "xl:min-h-8 xl:min-w-8" : ""}`}
					>
						{closeLabel === "Hide sessions" ? (
							<PanelLeftClose className="h-4 w-4" aria-hidden="true" />
						) : (
							<X className="h-4 w-4" aria-hidden="true" />
						)}
					</button>
				</div>
				<p className="mt-0.5 text-xs text-muted-foreground">By project</p>
			</div>
			<TreeBody snapshot={snapshot} controller={controller} currentId={currentId} onPick={onPick} />
		</div>
	);
}

function TreeBody(props: {
	snapshot: TreeSnapshot;
	controller: SessionTreeController;
	currentId: string | null;
	onPick: () => void;
}) {
	const { snapshot, controller, currentId, onPick } = props;
	const { projects } = snapshot;
	if (projects.status === "loading" && projects.value === null) {
		return (
			<output className="block space-y-2 px-3 py-3" aria-label="Loading projects">
				{[0, 1, 2, 3].map((i) => (
					<div key={i} className="h-8 animate-pulse rounded bg-muted/50" />
				))}
			</output>
		);
	}
	if (projects.status === "failed" || projects.value === null) {
		return (
			<p className="px-3 py-4 text-sm text-muted-foreground" role="alert">
				Couldn't load projects.{" "}
				<button
					type="button"
					onClick={() => controller.refresh()}
					className="min-h-11 text-primary underline-offset-2 hover:underline md:min-h-6"
				>
					Retry
				</button>
			</p>
		);
	}
	if (projects.value.length === 0) {
		return (
			<p className="px-3 py-4 text-sm text-muted-foreground">
				No projects yet.{" "}
				<Link
					to="/projects"
					onClick={onPick}
					className="text-primary underline-offset-2 hover:underline"
				>
					Create one
				</Link>{" "}
				to group sessions by working directory, or switch the list back to By status in Settings.
			</p>
		);
	}
	return (
		<Tree
			projects={projects.value}
			snapshot={snapshot}
			controller={controller}
			currentId={currentId}
			onPick={onPick}
		/>
	);
}

function Tree(props: {
	projects: NonNullable<TreeSnapshot["projects"]["value"]>;
	snapshot: TreeSnapshot;
	controller: SessionTreeController;
	currentId: string | null;
	onPick: () => void;
}) {
	const { projects, snapshot, controller, currentId, onPick } = props;
	const setSearch = useDashboardScopeStore((s) => s.setSearch);
	const setStatusFilter = useDashboardScopeStore((s) => s.setStatusFilter);
	const setTab = useDashboardScopeStore((s) => s.setTab);
	const containerRef = useRef<HTMLDivElement>(null);
	const [focusedId, setFocusedId] = useState<string | null>(null);
	const [held, setHeld] = useState(false);
	const typed = useRef<TypeAheadBuffer>({ text: "", at: 0 });
	const rendered = useRef<{ generation: number; order: Record<string, string[]> }>({
		generation: snapshot.generation,
		order: {},
	});
	// A new scope or viewer starts the held order afresh.
	if (rendered.current.generation !== snapshot.generation) {
		rendered.current = { generation: snapshot.generation, order: {} };
	}

	// Rows hold their order while the pointer or focus is on the list; everything else (text, state) stays live.
	const nodes = useMemo(() => {
		const out: Record<string, NodeView | undefined> = {};
		for (const [id, node] of Object.entries(snapshot.nodes)) {
			if (!node) continue;
			const rows =
				held && node.rows && rendered.current.order[id]
					? orderLike(node.rows, rendered.current.order[id])
					: node.rows;
			out[id] = { status: node.status, rows, total: node.total };
		}
		return out;
	}, [snapshot.nodes, held]);
	if (!held) {
		for (const [id, node] of Object.entries(nodes)) {
			if (node?.rows) rendered.current.order[id] = node.rows.map((r) => r.sessionId);
		}
	}

	const expanded = useMemo(
		() =>
			new Set(
				snapshot.autoOpened ? [...snapshot.expanded, snapshot.autoOpened] : snapshot.expanded,
			),
		[snapshot.expanded, snapshot.autoOpened],
	);
	const items = useMemo(
		() => buildItems(projects, expanded, nodes, snapshot.current),
		[projects, expanded, nodes, snapshot.current],
	);
	const stop = tabStopId(items, focusedId, currentId);
	const scrolledTo = useRef<string | null>(null);

	// The page's own row comes into view once per session, as soon as its row exists (as the By status list does).
	// biome-ignore lint/correctness/useExhaustiveDependencies: `items` changing is what says a row appeared
	useEffect(() => {
		if (currentId === null || scrolledTo.current === currentId) return;
		const el = containerRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
		if (!el) return;
		scrolledTo.current = currentId;
		el.scrollIntoView({ block: "nearest" });
	}, [currentId, items]);

	function focusItem(id: string) {
		setFocusedId(id);
		const el = containerRef.current?.querySelector<HTMLElement>(
			`[data-tree-item="${CSS.escape(id)}"]`,
		);
		el?.focus();
	}

	function press(item: TreeItem) {
		if (item.kind === "retry") controller.refreshNode(item.projectId);
		if (item.kind === "seeAll") {
			// The link opens the dashboard on this project (`/?project=<id>`) across every state but archived.
			setStatusFilter(null);
			setSearch("");
			setTab("all");
		}
	}

	function onKeyDown(e: KeyboardEvent<HTMLElement>) {
		const target = (e.target as HTMLElement).closest<HTMLElement>("[data-tree-item]");
		if (!target || e.ctrlKey || e.metaKey || e.altKey) return;
		const id = target.dataset.treeItem ?? null;
		const now = Date.now();
		if (TREE_KEYS.has(e.key) && !(e.key === " " && isTypeAheadKey(e, typed.current, now))) {
			const result = keyboardStep(items, id, e.key as TreeKey);
			e.preventDefault();
			if (result.focus) focusItem(result.focus);
			if (result.expand) controller.expand(result.expand);
			if (result.collapse) controller.collapse(result.collapse);
			if (result.activate) {
				// Every activatable item has its own click behaviour (open, press, retry).
				target.click();
			}
			return;
		}
		if (isTypeAheadKey(e, typed.current, now)) {
			e.preventDefault();
			typed.current = extendBuffer(typed.current, e.key, now);
			const hit = typeAheadTarget(items, id, typed.current.text);
			if (hit) focusItem(hit);
		}
	}

	return (
		<div
			ref={containerRef}
			className="min-h-0 flex-1 overflow-y-auto py-1"
			onPointerMove={() => !held && setHeld(true)}
			onPointerLeave={() => setHeld(false)}
			onFocus={(e) => {
				setHeld(true);
				const id = (e.target as HTMLElement).closest<HTMLElement>("[data-tree-item]")?.dataset
					.treeItem;
				if (id) setFocusedId(id);
			}}
			onBlur={(e) => {
				if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHeld(false);
			}}
		>
			<ul role="tree" aria-label="Sessions by project" onKeyDown={onKeyDown}>
				{renderLevel(items, {
					stop,
					currentId,
					toggle: (projectId, open) =>
						open ? controller.collapse(projectId) : controller.expand(projectId),
					onPick,
					press,
					focusItem,
				})}
			</ul>
			<p className="px-3 py-2 text-xs text-muted-foreground">{OUTSIDE_PROJECT_NOTE}</p>
		</div>
	);
}

export interface RenderCtx {
	stop: string | null;
	currentId: string | null;
	toggle: (projectId: string, open: boolean) => void;
	onPick: () => void;
	press: (item: TreeItem) => void;
	focusItem: (id: string) => void;
}

/** The items as nested tree markup: each project, then its children in a group. */
export function renderLevel(items: readonly TreeItem[], ctx: RenderCtx): ReactNode {
	const out: ReactNode[] = [];
	for (let i = 0; i < items.length; i++) {
		const item = items[i] as TreeItem;
		if (item.kind !== "project") continue;
		const children: TreeItem[] = [];
		while (items[i + 1] && items[i + 1]?.kind !== "project") children.push(items[++i] as TreeItem);
		out.push(
			<li key={item.id} role="presentation">
				{/* biome-ignore lint/a11y/useKeyWithClickEvents: the tree's own key handler (Enter, Space, arrows) covers every item. */}
				<div
					role="treeitem"
					tabIndex={ctx.stop === item.id ? 0 : -1}
					data-tree-item={item.id}
					aria-level={item.level}
					aria-setsize={item.setSize}
					aria-posinset={item.posInSet}
					aria-expanded={item.expanded}
					aria-owns={item.expanded ? item.groupId : undefined}
					onClick={() => {
						ctx.focusItem(item.id);
						ctx.toggle(item.projectId, item.expanded);
					}}
					className={`${ROW_CLASS} cursor-pointer font-medium text-foreground hover:bg-accent/50`}
				>
					<ChevronRight
						className={`h-3.5 w-3.5 flex-shrink-0 text-muted-foreground transition-transform ${item.expanded ? "rotate-90" : ""}`}
						aria-hidden="true"
					/>
					<span className="truncate">{item.label}</span>
				</div>
				{item.expanded && (
					// biome-ignore lint/a11y/useSemanticElements: the ARIA tree's child container is a list with role=group, not a fieldset.
					<ul role="group" id={item.groupId}>
						{children.map((child) => (
							<li key={child.id} role="presentation">
								<ChildItem item={child} ctx={ctx} />
							</li>
						))}
					</ul>
				)}
			</li>,
		);
	}
	return out;
}

function ChildItem({ item, ctx }: { item: TreeItem; ctx: RenderCtx }) {
	const common = {
		role: "treeitem" as const,
		tabIndex: ctx.stop === item.id ? 0 : -1,
		"data-tree-item": item.id,
		"aria-level": 2,
		"aria-setsize": item.setSize,
		"aria-posinset": item.posInSet,
	};
	const indent = "pl-8";
	if (item.kind === "session") {
		const { session } = item;
		const current = session.sessionId === ctx.currentId;
		return (
			<Link
				{...common}
				to={`/sessions/${session.sessionId}`}
				onClick={() => {
					noteOpenedFromList(session.sessionId);
					ctx.onPick();
				}}
				aria-current={current ? "page" : undefined}
				className={`${SESSION_ROW_CLASS} hover:bg-accent/50 ${current ? "bg-primary/10" : ""}`}
			>
				<span className="flex items-center justify-between gap-2">
					<span className="truncate text-sm text-foreground">{item.label}</span>
					<StatusBadge status={statusOf(session)} />
				</span>
				<span className="truncate text-[11px] text-muted-foreground">
					{[
						item.outsideRows ? "You are here" : null,
						session.machine,
						formatTimeAgo(session.lastActivityAt),
					]
						.filter(Boolean)
						.join(" · ")}
				</span>
			</Link>
		);
	}
	if (item.kind === "seeAll") {
		return (
			<Link
				{...common}
				to={projectFilterPath(item.projectId)}
				onClick={() => {
					ctx.press(item);
					ctx.onPick();
				}}
				className={`${ROW_CLASS} ${indent} text-primary underline-offset-2 hover:underline`}
			>
				{item.label}
			</Link>
		);
	}
	if (item.kind === "retry") {
		return (
			<div
				{...common}
				onClick={() => ctx.press(item)}
				className={`${ROW_CLASS} ${indent} cursor-pointer text-primary underline-offset-2 hover:underline`}
			>
				{item.label}
			</div>
		);
	}
	return (
		<div
			{...common}
			aria-disabled="true"
			className={`${ROW_CLASS} ${indent} text-xs text-muted-foreground`}
		>
			{item.label}
		</div>
	);
}
