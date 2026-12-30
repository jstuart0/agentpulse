import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { SessionListPanel, applyHeldOrder } from "./SessionListPanel.js";
import type { ListSnapshot, ReadState } from "./session-list-controller.js";
import { buildModel } from "./session-list-model.js";
import { row } from "./session-list-test-utils.js";

const empty = {
	waiting: [],
	error: [],
	recent: [],
	current: null,
	statusFilter: null,
	statsTruncated: false,
};

describe("the held order (H-1)", () => {
	const at = (id: string, hour: number) =>
		row(id, "idle", `2026-12-30 ${String(hour).padStart(2, "0")}:00:00`);
	const idsOf = (m: ReturnType<typeof buildModel>) =>
		m.groups.flatMap((g) => g.rows.map((r) => r.sessionId));

	test("while held, rows keep the order they had on screen but the contents are live", () => {
		const memory = { generation: 1, order: [] as string[] };
		const first = buildModel({ ...empty, recent: [at("a", 10), at("b", 9), at("c", 8)] });
		expect(idsOf(applyHeldOrder(first, false, 1, memory))).toEqual(["a", "b", "c"]);
		// c becomes the newest and b is deleted: held, c stays last, b is gone.
		const next = buildModel({ ...empty, recent: [at("a", 10), at("c", 12), at("d", 7)] });
		expect(idsOf(applyHeldOrder(next, true, 1, memory))).toEqual(["a", "c", "d"]);
		expect(idsOf(next)).toEqual(["c", "a", "d"]);
	});

	test("a row that changed state shows its new badge while held", () => {
		const memory = { generation: 1, order: [] as string[] };
		applyHeldOrder(buildModel({ ...empty, recent: [row("a", "idle")] }), false, 1, memory);
		const held = applyHeldOrder(
			buildModel({ ...empty, waiting: [row("a", "waiting")] }),
			true,
			1,
			memory,
		);
		expect(held.groups.find((g) => g.id === "needs")?.rows.map((r) => r.sessionId)).toEqual(["a"]);
	});

	test("an empty held list is never frozen as empty, and a new generation starts the order afresh", () => {
		const memory = { generation: 1, order: [] as string[] };
		applyHeldOrder(buildModel(empty), true, 1, memory);
		const filled = buildModel({ ...empty, recent: [at("x", 9), at("y", 10)] });
		expect(idsOf(applyHeldOrder(filled, true, 1, memory))).toEqual(["y", "x"]);
		applyHeldOrder(buildModel({ ...empty, recent: [at("x", 9), at("y", 10)] }), false, 1, memory);
		const afresh = applyHeldOrder(
			buildModel({ ...empty, recent: [at("y", 10), at("x", 9)] }),
			true,
			2,
			memory,
		);
		expect(idsOf(afresh)).toEqual(["y", "x"]);
	});
});

const ready = <T,>(value: T): ReadState<T> => ({ status: "ready", value, error: null });
const loading = <T,>(): ReadState<T> => ({ status: "loading", value: null, error: null });
function snapshot(over: Partial<ListSnapshot>): ListSnapshot {
	return {
		key: "k",
		generation: 1,
		waiting: loading(),
		error: loading(),
		recent: loading(),
		stats: loading(),
		current: loading(),
		...over,
	};
}
function panel(snap: ListSnapshot, closeLabel: string) {
	return renderToStaticMarkup(
		<MemoryRouter>
			<SessionListPanel
				snapshot={snap}
				search=""
				statusFilter={null}
				currentId={null}
				onClear={() => {}}
				onRetry={() => {}}
				onPick={() => {}}
				headingId="h"
				generation={snap.generation}
				typedSearch="deploy"
				onSearch={() => {}}
				onClose={() => {}}
				closeLabel={closeLabel}
			/>
		</MemoryRouter>,
	);
}

describe("the panel's header", () => {
	const snap = snapshot({ recent: ready([row("a")]), waiting: ready([]), error: ready([]) });
	test("a sheet or overlay has a Close sessions button, inline has Hide sessions", () => {
		expect(panel(snap, "Close sessions")).toContain('aria-label="Close sessions"');
		expect(panel(snap, "Hide sessions")).toContain('aria-label="Hide sessions"');
		expect(panel(snap, "Close sessions")).toMatch(/min-h-11 min-w-11/);
	});
	test("a search box holds the shared text", () => {
		const out = panel(snap, "Close sessions");
		expect(out).toContain('type="search"');
		expect(out).toContain('value="deploy"');
		expect(out).toContain('aria-label="Search sessions"');
	});
	test("while the reads are loading the list says loading, never 'No sessions match'", () => {
		const out = panel(snapshot({}), "Close sessions");
		expect(out).toContain("Loading sessions");
		expect(out).not.toContain("No sessions match");
	});
});
