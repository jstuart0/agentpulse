import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "../../../db/__test_db.js";

const { initializeDatabase } = await import("../../../db/client.js");
const store = await import("./runs-store.js");
const fx = await import("../../../test-utils/analysis-runs-fixture.js");
const { resetIdentityState } = await import("../../../test-utils/identity-reset.js");

beforeAll(() => initializeDatabase());
beforeEach(async () => {
	await fx.cleanupFixture();
	await resetIdentityState();
});
afterEach(async () => {
	await fx.cleanupFixture();
});

const viewer = (over: Partial<import("./runs-store.js").RunViewer> = {}) => ({
	userId: null,
	keyId: null,
	role: "member" as const,
	mode: "team" as const,
	...over,
});

describe("ownsRun", () => {
	test("ownsRun parity: user requester", async () => {
		const run = { requestedByUserId: "u1", requestedByKeyId: null };
		const cases = [
			viewer({ userId: "u1" }),
			viewer({ userId: "u2" }),
			viewer({ userId: "u2", role: "admin" }),
			viewer({ userId: "u1", role: "none" }),
			viewer({ mode: "solo" }),
		];
		for (const v of cases) {
			const { id } = await seed(run);
			expect(await listedFor(v, id)).toBe(store.ownsRun(v, run));
		}
	});

	test("ownsRun parity: key requester", async () => {
		const run = { requestedByUserId: null, requestedByKeyId: "k1" };
		const cases = [
			viewer({ keyId: "k1" }),
			viewer({ keyId: "k2" }),
			viewer({ userId: "u9", keyId: null }),
			viewer({ role: "admin" }),
			viewer({ mode: "solo" }),
		];
		for (const v of cases) {
			const { id } = await seed(run);
			expect(await listedFor(v, id)).toBe(store.ownsRun(v, run));
		}
	});

	test("ownsRun parity: neither", async () => {
		const run = { requestedByUserId: null, requestedByKeyId: null };
		const cases = [
			viewer({ userId: "u1", keyId: "k1" }),
			viewer({ role: "admin" }),
			viewer({ mode: "solo" }),
		];
		for (const v of cases) {
			const { id } = await seed(run);
			expect(await listedFor(v, id)).toBe(store.ownsRun(v, run));
		}
	});
});

async function seed(owner: { requestedByUserId: string | null; requestedByKeyId: string | null }) {
	await fx.cleanupFixture();
	const subject = `s-${crypto.randomUUID().slice(0, 8)}`;
	const made = await fx.newRun({
		subject,
		userId: owner.requestedByUserId,
		keyId: owner.requestedByKeyId,
	});
	if (!made.result.ok) throw new Error("seed failed");
	return { id: made.result.id };
}

async function listedFor(v: import("./runs-store.js").RunViewer, id: string): Promise<boolean> {
	const list = await store.listRunsForViewer(v);
	return list.some((r) => r.id === id);
}

describe("leases and ending", () => {
	test("stale lease token write matches no rows", async () => {
		const made = await fx.newRun();
		if (!made.result.ok) throw new Error("create failed");
		const claim = await store.claimNextRun(900);
		expect(claim?.row.id).toBe(made.result.id);
		const stale = crypto.randomUUID();
		expect(await store.renewLease(made.result.id, stale, 900)).toBe(false);
		expect(await store.markSpendReserved(made.result.id, stale)).toBe(false);
		expect(await store.failRun(made.result.id, stale, "provider_error")).toBe(false);
		expect((await fx.runRow(made.result.id))?.status).toBe("running");
		expect(await store.renewLease(made.result.id, claim?.leaseToken ?? "", 900)).toBe(true);
	});

	test("terminal write clears the active slot", async () => {
		const made = await fx.newRun();
		if (!made.result.ok) throw new Error("create failed");
		expect((await fx.runRow(made.result.id))?.activeSubject).toBe(made.subject);
		const claim = await store.claimNextRun(900);
		expect(await store.failRun(made.result.id, claim?.leaseToken ?? "", "provider_error")).toBe(
			true,
		);
		const row = await fx.runRow(made.result.id);
		expect(row?.activeSubject).toBeNull();
		expect(row?.leaseToken).toBeNull();
		const again = await fx.newRun({ subject: made.subject });
		expect(again.result.ok).toBe(true);
	});

	test("run ending before reservation gives its quota unit back", async () => {
		const made = await fx.newRun();
		if (!made.result.ok) throw new Error("create failed");
		const capDate = store.capDateOf(new Date());
		expect(await fx.quotaUsed(made.subject, capDate)).toBe(1);
		const claim = await store.claimNextRun(900);
		await store.failRun(made.result.id, claim?.leaseToken ?? "", "no_provider");
		expect(await fx.quotaUsed(made.subject, capDate)).toBe(0);
		const reserved = await fx.newRun({ subject: made.subject });
		if (!reserved.result.ok) throw new Error("create failed");
		const claim2 = await store.claimNextRun(900);
		await store.markSpendReserved(reserved.result.id, claim2?.leaseToken ?? "");
		await store.failRun(reserved.result.id, claim2?.leaseToken ?? "", "provider_error");
		expect(await fx.quotaUsed(made.subject, capDate)).toBe(1);
	});
});
