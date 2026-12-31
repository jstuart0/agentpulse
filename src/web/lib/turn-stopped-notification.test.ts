/**
 * The browser notification for a session that stopped working. It can't tell how the turn ended
 * (a failed Codex turn flips the same flag as a finished one), so the words claim only that the
 * session stopped: never "finished", never a task the agent reported.
 */
import { describe, expect, test } from "bun:test";
import {
	type HiddenTabMessage,
	hiddenTabNotification,
	turnStoppedNotification,
} from "./turn-stopped-notification.js";

describe("turnStoppedNotification", () => {
	test("the title is '<name> stopped' and the body is 'In <directory>', for any agent", () => {
		for (const agentType of ["claude_code", "codex_cli", "copilot_cli"]) {
			const session = {
				sessionId: "abcdef123456",
				displayName: "quiet-otter",
				cwd: "/work/projects/api",
				agentType,
				currentTask: "Done with the migration",
			};
			expect(turnStoppedNotification(session)).toEqual({
				title: "quiet-otter stopped",
				body: "In api",
			});
		}
	});

	test("it never says finished, and ignores the agent's reported current task", () => {
		const session = {
			sessionId: "abcdef123456",
			displayName: "quiet-otter",
			cwd: "/work/api",
			currentTask: "Finished everything",
		};
		const note = turnStoppedNotification(session);
		expect(`${note.title} ${note.body ?? ""}`.toLowerCase()).not.toContain("finished");
		expect(`${note.title} ${note.body ?? ""}`).not.toContain("Finished everything");
	});

	test("a missing directory leaves the body out; a missing name falls back to the short session id", () => {
		const note = turnStoppedNotification({
			sessionId: "abcdef123456",
			displayName: null,
			cwd: null,
		});
		expect(note).toEqual({ title: "abcdef12 stopped" });
		expect("body" in note).toBe(false);
		expect(turnStoppedNotification({ sessionId: "s", displayName: "x", cwd: "" })).toEqual({
			title: "x stopped",
		});
	});

	test("a trailing slash and a Windows path still give the last directory", () => {
		expect(turnStoppedNotification({ sessionId: "s", displayName: "n", cwd: "/a/b/" }).body).toBe(
			"In b",
		);
		expect(
			turnStoppedNotification({ sessionId: "s", displayName: "n", cwd: "C:\\work\\api" }).body,
		).toBe("In api");
	});

	test("bidi, zero-width and control characters are stripped from the name and directory, and each is capped", () => {
		const note = turnStoppedNotification({
			sessionId: "s",
			displayName: "ev\u202Eil\u200B\u0007name",
			cwd: "/work/\u202Ex\u200Dy",
		});
		expect(note).toEqual({ title: "evilname stopped", body: "In xy" });
		const long = "a".repeat(500);
		const capped = turnStoppedNotification({
			sessionId: "s",
			displayName: long,
			cwd: `/w/${long}`,
		});
		expect(capped.title.length).toBeLessThan(100);
		expect((capped.body ?? "").length).toBeLessThan(100);
	});
});

describe("hidden-tab decision", () => {
	const session = {
		sessionId: "abcdef123456",
		displayName: "otter",
		cwd: "/w/api",
		isWorking: false,
	};
	const frames = {
		turn_settled: { type: "turn_settled" } as HiddenTabMessage,
		session_updated: { type: "session_updated", session } as HiddenTabMessage,
	};
	const cases: Array<[boolean, boolean, keyof typeof frames, boolean, string | null]> = [];
	for (const hidden of [true, false])
		for (const everyTurn of [true, false])
			for (const frame of ["turn_settled", "session_updated"] as const)
				for (const inScope of [true, false]) {
					const speaks = hidden && inScope && (frame === "turn_settled" ? !everyTurn : everyTurn);
					cases.push([
						hidden,
						everyTurn,
						frame,
						inScope,
						speaks ? (frame === "turn_settled" ? "otter: your turn" : "otter stopped") : null,
					]);
				}

	test("the table has 16 cases", () => {
		expect(cases).toHaveLength(16);
	});

	for (const [hidden, everyTurn, frame, inScope, expected] of cases) {
		const name = `${hidden ? "hidden" : "visible"}, every-turn ${everyTurn ? "on" : "off"}, ${
			frame === "turn_settled" ? "turn_settled" : "working to idle"
		}, ${inScope ? "in" : "out of"} scope gives ${expected ?? "no notification"}`;
		test(name, () => {
			const note = hiddenTabNotification(
				frames[frame],
				{ hidden, inScope, stored: session, wasWorking: true },
				everyTurn,
			);
			expect(note?.title ?? null).toBe(expected);
		});
	}

	test("hidden, every-turn off, working to idle gives no notification", () => {
		expect(
			hiddenTabNotification(
				frames.session_updated,
				{ hidden: true, inScope: true, wasWorking: true },
				false,
			),
		).toBeNull();
	});

	test("a settled frame for a session not in the store gives nothing, and a session that wasn't working gives no stop", () => {
		expect(
			hiddenTabNotification(frames.turn_settled, { hidden: true, inScope: true }, false),
		).toBeNull();
		expect(
			hiddenTabNotification(
				frames.session_updated,
				{ hidden: true, inScope: true, wasWorking: false },
				true,
			),
		).toBeNull();
	});
});
