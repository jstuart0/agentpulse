/**
 * Tests for the centralized operator route-scope policy (AGEN-12 Phase 1, D1).
 *
 * Covers:
 *  - classifyRoute(): pure matcher unit tests (no HTTP) — test contract section A.
 *  - Route x caller-class integration matrix (real app.request()) — section B.
 *  - Pre-swap characterization / regression baseline (M2), captured from the
 *    actual pre-Phase-1 app at 9d4d030 and pinned as literal expected values
 *    below (not assumed) — proves "no bleed" rather than asserting it.
 *  - Session-detail controlActions embed conditional (C1).
 *  - Route-drift guard (M5): every GET/HEAD route in the swapped bundle must
 *    be classified in OBSERVE_READ_PATHS or INTENTIONALLY_MANAGE_ONLY.
 *
 * DEVIATION from the Phase 1 test contract (documented, not silent): the
 * contract's matrix rows for `GET /templates`, `GET /launches`, and
 * `GET /ai/inbox` list `observeKey -> 200`. The plan's D1 decision (the C1
 * correction, revision r2 -- the single most emphasized decision in the plan)
 * explicitly moves these three routes to manage-only because their REST DTOs
 * carry `env` / `launchSpec` / `claimToken` / injected-prompt payloads (plan
 * lines 43-50, "Removed from observe under C1"). The task brief calls the D1
 * matcher spec "non-negotiable" and instructs a fail-closed choice on any
 * plan/contract conflict. This file asserts the fail-closed D1 behavior
 * (403 for observeKey on these three routes) instead of the contract's
 * stale 200 expectation. Flagged for mid-build review (tessa/xander).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import "../db/__test_db.js";

const { config } = await import("../config.js");
const { initializeDatabase, getDb } = await import("../db/client.js");
const { app } = await import("../app.js");
const { controlActions, launchRequests, projects, sessionTemplates, sessions } = await import(
	"../db/schema/index.js"
);
const { createApiKey, SCOPE_INGEST, SCOPE_MANAGE, SCOPE_OBSERVE, SCOPE_RESPOND } = await import(
	"./api-key.js"
);
const {
	classifyRoute,
	OBSERVE_READ_PATHS,
	INTENTIONALLY_MANAGE_ONLY,
	INGEST_WRITABLE_ROUTES,
	ALWAYS_ADMIN_ROUTES,
	TEAM_ADMIN_ROUTES,
	SCOPE_GRANTS,
	isIngestWritable,
	resolveEffectiveRole,
	scopeGrantAllows,
} = await import("./route-scope-policy.js");

const TEST_SECRET = "rsp-test-secret-32-characters!!!";
const TEST_USERNAME = "rsp-forwardauth-user";
const TEST_UID = "rsp-forwardauth-subject";

function forwardauthHeaders(extra: Record<string, string> = {}): Headers {
	return new Headers({
		"X-Authentik-Username": TEST_USERNAME,
		"X-Authentik-Uid": TEST_UID,
		"X-Authentik-Verify": TEST_SECRET,
		...extra,
	});
}

function authBearer(key: string): Headers {
	return new Headers({ Authorization: `Bearer ${key}` });
}

const MOUNTS = ["/api/v1", "/app-api/v1"] as const;

async function requestAllMounts(
	method: string,
	path: string,
	headers: Headers,
): Promise<Response[]> {
	return Promise.all(MOUNTS.map((mount) => app.request(`${mount}${path}`, { method, headers })));
}

const originalDisableAuth = config.disableAuth;
const originalSecret = process.env.FORWARDAUTH_TRUST_SECRET;
const originalProvider = process.env.FORWARDAUTH_PROVIDER;

let observeKey: string;
let manageKey: string;
let dualKey: string;
let ingestKey: string;

beforeAll(async () => {
	await initializeDatabase();
	// The regression sweep below assumes the AI runtime flag is off (AI routes answer
	// 409). Other test files switch it on and leave it, and the flag is cached
	// for a few seconds, so clear both the rows and the cache here.
	{
		const { settings } = await import("../db/schema/index.js");
		const { AI_KILL_SWITCH_KEY, AI_RUNTIME_ENABLED_KEY, invalidateAiFlagsCache } = await import(
			"../services/ai/feature.js"
		);
		await getDb()
			.delete(settings)
			.where(inArray(settings.key, [AI_RUNTIME_ENABLED_KEY, AI_KILL_SWITCH_KEY]))
			.execute();
		invalidateAiFlagsCache();
	}
	process.env.FORWARDAUTH_TRUST_SECRET = TEST_SECRET;
	process.env.FORWARDAUTH_PROVIDER = "authentik";
	(config as Record<string, unknown>).disableAuth = false;
	// biome-ignore lint/performance/noDelete: clear memoised trust-secret so env var takes effect
	delete (config as Record<string, unknown>)._forwardauthTrustSecret;

	observeKey = (await createApiKey("rsp-observe-key", [SCOPE_OBSERVE])).key;
	manageKey = (await createApiKey("rsp-manage-key", [SCOPE_MANAGE])).key;
	dualKey = (await createApiKey("rsp-dual-key", [SCOPE_OBSERVE, SCOPE_MANAGE])).key;
	ingestKey = (await createApiKey("rsp-ingest-key", [SCOPE_INGEST])).key;
});

afterAll(() => {
	(config as Record<string, unknown>).disableAuth = originalDisableAuth;
	if (originalSecret === undefined) {
		process.env.FORWARDAUTH_TRUST_SECRET = undefined;
	} else {
		process.env.FORWARDAUTH_TRUST_SECRET = originalSecret;
	}
	if (originalProvider === undefined) {
		process.env.FORWARDAUTH_PROVIDER = undefined;
	} else {
		process.env.FORWARDAUTH_PROVIDER = originalProvider;
	}
	// biome-ignore lint/performance/noDelete: clear memo for teardown parity
	delete (config as Record<string, unknown>)._forwardauthTrustSecret;
});

// ─── A. Policy-matcher unit tests (no HTTP) ─────────────────────────────────

describe("classifyRoute — pure matcher (test contract section A)", () => {
	test("A.1 fresh/un-allowlisted route → manage (fail-closed default)", () => {
		expect(classifyRoute("GET", "/some-brand-new-route-never-allowlisted")).toBe(SCOPE_MANAGE);
	});

	test("A.2 POST on an otherwise-observe-eligible path → manage (method-gated)", () => {
		expect(classifyRoute("POST", "/sessions")).toBe(SCOPE_MANAGE);
	});

	test("A.3 HEAD on an observe-eligible path → observe (HEAD treated as GET)", () => {
		expect(classifyRoute("HEAD", "/sessions")).toBe(SCOPE_OBSERVE);
	});

	test("A.4 path-param matching on real ids", () => {
		expect(classifyRoute("GET", "/sessions/abc123")).toBe(SCOPE_OBSERVE);
		expect(classifyRoute("GET", "/sessions/abc123/timeline")).toBe(SCOPE_OBSERVE);
		expect(classifyRoute("GET", "/sessions/abc123/claude-md")).toBe(SCOPE_OBSERVE);
	});

	test("A.4b hypothetical /sessions/:id/prompt does not structurally match any observe template (route-aware, not naive-prefix)", () => {
		expect(classifyRoute("GET", "/sessions/abc123/prompt")).toBe(SCOPE_MANAGE);
	});

	test("A.4c path-traversal-shaped raw strings do not bypass the policy", () => {
		expect(classifyRoute("GET", "/sessions/../settings")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/../settings")).toBe(SCOPE_MANAGE);
	});

	// tessa M-2 / xander MB5: A.4c's literal "../" only proves Bun's own URL
	// parsing collapses unencoded traversal before Hono ever dispatches to our
	// middleware — it does not prove classifyRoute's OWN matching logic is
	// safe if some future decode-timing change fed it a still-encoded or
	// malformed string. These tests pin classifyRoute's behavior directly,
	// independent of runtime decode/normalize behavior, against every shape
	// named in the mid-build gate: percent-encoded traversal, an embedded
	// %2f standing in for a path separator, double-slash, and trailing-slash
	// — all targeting /settings (INTENTIONALLY_MANAGE_ONLY), all pinned to
	// MANAGE. Guards against a future Bun/Hono upgrade silently reopening
	// this surface by changing how/when encoded segments get decoded.
	test("A.4d percent-encoded traversal targeting /settings stays manage", () => {
		expect(classifyRoute("GET", "/%2e%2e%2fsettings")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/sessions/%2e%2e/settings")).toBe(SCOPE_MANAGE);
	});

	test("A.4e embedded-%2f path-separator smuggling targeting /settings stays manage", () => {
		expect(classifyRoute("GET", "/sessions%2F..%2Fsettings")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/settings%2f")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/%2fsettings")).toBe(SCOPE_MANAGE);
	});

	test("A.4f double-slash //settings stays manage", () => {
		expect(classifyRoute("GET", "//settings")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/api/v1//settings")).toBe(SCOPE_MANAGE);
	});

	test("A.4g trailing-slash /settings/ stays manage", () => {
		expect(classifyRoute("GET", "/settings/")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/api/v1/settings/")).toBe(SCOPE_MANAGE);
	});

	test("A.5 explicit D1 exclusion list — one assertion per route (no loop)", () => {
		expect(classifyRoute("GET", "/settings")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/api-keys")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/channels")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/ai/providers")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/labs")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/ai/risk-classes")).toBe(SCOPE_MANAGE);
	});

	test("A.5b C1 exclusions — launches/templates/inbox/control-actions stay manage despite being GETs (D1 correction)", () => {
		expect(classifyRoute("GET", "/launches")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/launches/abc")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/templates")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/templates/abc")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/ai/inbox")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/ai/action-requests")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/sessions/abc/control-actions")).toBe(SCOPE_MANAGE);
	});

	test("A.5c F23 exclusion — /projects stays manage despite being a GET (mapProject() carries arbitrary notes/metadata + githubRepoUrl userinfo)", () => {
		expect(classifyRoute("GET", "/projects")).toBe(SCOPE_MANAGE);
	});

	test("A.5d AIMR-214 Phase A — /projects/summary is observe-eligible (the narrower, redacted sibling DTO; /projects and /projects/:id stay manage)", () => {
		expect(classifyRoute("GET", "/projects/summary")).toBe(SCOPE_OBSERVE);
		expect(classifyRoute("GET", "/projects")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/projects/abc123")).toBe(SCOPE_MANAGE);
	});

	test("A.6 read-like POSTs stay manage (regression-proofs a future 'simplify to include POSTs' refactor)", () => {
		expect(classifyRoute("POST", "/launches/recommendation")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("POST", "/templates/preview")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("POST", "/ai/intelligence/batch")).toBe(SCOPE_MANAGE);
	});

	test("dual-mount prefix stripping normalizes identically under /api/v1 and /app-api/v1", () => {
		expect(classifyRoute("GET", "/api/v1/sessions")).toBe(SCOPE_OBSERVE);
		expect(classifyRoute("GET", "/app-api/v1/sessions")).toBe(SCOPE_OBSERVE);
	});

	test("synthetic sibling route /sessions-admin does NOT match the /sessions observe entry", () => {
		expect(classifyRoute("GET", "/sessions-admin")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/api/v1/sessions-admin")).toBe(SCOPE_MANAGE);
	});
});

// ─── B. Route × caller-class integration matrix (real app.request()) ───────

describe("GET /sessions — caller-class matrix (rows 1-6)", () => {
	test("row 1: observeKey → 200", async () => {
		const [a, b] = await requestAllMounts("GET", "/sessions", authBearer(observeKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 2: manageKey → 200", async () => {
		const [a, b] = await requestAllMounts("GET", "/sessions", authBearer(manageKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 3: dualKey (observe+manage) → 200, identical to manageKey", async () => {
		const [a, b] = await requestAllMounts("GET", "/sessions", authBearer(dualKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 4: ingestKey → 403 { error: insufficient_scope, required: manage } (not 'observe')", async () => {
		const [a, b] = await requestAllMounts("GET", "/sessions", authBearer(ingestKey));
		expect(a.status).toBe(403);
		expect(await a.json()).toEqual({ error: "insufficient_scope", required: "manage" });
		expect(b.status).toBe(403);
		expect(await b.json()).toEqual({ error: "insufficient_scope", required: "manage" });
	});

	test("row 5: forwardauthSession → 200 (non-api_key callers pass unconditionally, unchanged)", async () => {
		const [a, b] = await Promise.all(
			MOUNTS.map((mount) => app.request(`${mount}/sessions`, { headers: forwardauthHeaders() })),
		);
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 6: DISABLE_AUTH=true → 200", async () => {
		(config as Record<string, unknown>).disableAuth = true;
		try {
			const [a, b] = await Promise.all(MOUNTS.map((mount) => app.request(`${mount}/sessions`)));
			expect(a.status).toBe(200);
			expect(b.status).toBe(200);
		} finally {
			(config as Record<string, unknown>).disableAuth = false;
		}
	});
});

describe("Security-critical negatives (rows 7, 9, 10) — exact body shape", () => {
	test("row 7: GET /settings with observeKey → 403 { error: insufficient_scope, required: manage }", async () => {
		const [a, b] = await requestAllMounts("GET", "/settings", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(await a.json()).toEqual({ error: "insufficient_scope", required: "manage" });
		expect(b.status).toBe(403);
		expect(await b.json()).toEqual({ error: "insufficient_scope", required: "manage" });
	});

	test("row 8: GET /settings with manageKey → 200", async () => {
		const [a, b] = await requestAllMounts("GET", "/settings", authBearer(manageKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 9: GET /api-keys with observeKey → 403 { error: insufficient_scope, required: manage }", async () => {
		const [a, b] = await requestAllMounts("GET", "/api-keys", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(await a.json()).toEqual({ error: "insufficient_scope", required: "manage" });
		expect(b.status).toBe(403);
		expect(await b.json()).toEqual({ error: "insufficient_scope", required: "manage" });
	});

	test("row 10: POST /sessions/:id/prompt with observeKey → 403 (sharpest method-gating test — path prefix is otherwise observe-eligible)", async () => {
		const [a, b] = await requestAllMounts(
			"POST",
			"/sessions/fake-id/prompt",
			authBearer(observeKey),
		);
		expect(a.status).toBe(403);
		expect(await a.json()).toEqual({ error: "insufficient_scope", required: "manage" });
		expect(b.status).toBe(403);
		expect(await b.json()).toEqual({ error: "insufficient_scope", required: "manage" });
	});
});

// tessa M-2 / xander MB5 bonus: real app.request() pin (not just classifyRoute
// unit tests) for the encoded/malformed shapes targeting /settings, through
// Bun's actual URL parsing and Hono's actual dispatch — values below were
// verified empirically against the real mounted app before being asserted,
// not assumed. Whatever a given shape decodes/normalizes to at the runtime
// layer, the end-to-end result for an observe-scoped caller must never be
// anything but a rejection.
describe("tessa M-2 / xander MB5 — encoded/malformed path shapes never bypass observe→manage-only gating (real app.request())", () => {
	test("percent-encoded traversal /sessions/%2e%2e/settings with observeKey → 403 (Bun normalizes this to /settings before dispatch)", async () => {
		const res = await app.request("/api/v1/sessions/%2e%2e/settings", {
			headers: authBearer(observeKey),
		});
		expect(res.status).toBe(403);
	});

	test("embedded-%2f smuggling /sessions%2F..%2Fsettings with observeKey → 403", async () => {
		const res = await app.request("/api/v1/sessions%2F..%2Fsettings", {
			headers: authBearer(observeKey),
		});
		expect(res.status).toBe(403);
	});

	test("double-slash //settings with observeKey → 403", async () => {
		const res = await app.request("/api/v1//settings", { headers: authBearer(observeKey) });
		expect(res.status).toBe(403);
	});

	test("trailing-slash /settings/ with observeKey → 403", async () => {
		const res = await app.request("/api/v1/settings/", { headers: authBearer(observeKey) });
		expect(res.status).toBe(403);
	});
});

describe("Further mutating-route negatives (rows 11-13)", () => {
	test("row 11: POST /sessions/:id/stop with observeKey → 403", async () => {
		const [a, b] = await requestAllMounts("POST", "/sessions/fake-id/stop", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 12: PUT /sessions/:id/rename with observeKey → 403", async () => {
		const [a, b] = await requestAllMounts(
			"PUT",
			"/sessions/fake-id/rename",
			authBearer(observeKey),
		);
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 13: DELETE /sessions/:id with observeKey → 403", async () => {
		const [a, b] = await requestAllMounts("DELETE", "/sessions/fake-id", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});
});

describe("/v1/admin no-bleed proof (rows 14-16)", () => {
	test("row 14: GET /admin/supervisors with observeKey → 403 (no bleed into the untouched admin mount)", async () => {
		const [a, b] = await requestAllMounts("GET", "/admin/supervisors", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 15: GET /admin/supervisors with manageKey → 200 (supervisors.ts:47 untouched, still strict manage)", async () => {
		const [a, b] = await requestAllMounts("GET", "/admin/supervisors", authBearer(manageKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 16: POST /admin/supervisors/enroll with manageKey → 201 (regression, matches existing M-2d)", async () => {
		const res = await app.request("/api/v1/admin/supervisors/enroll", {
			method: "POST",
			headers: new Headers({
				Authorization: `Bearer ${manageKey}`,
				"Content-Type": "application/json",
			}),
			body: JSON.stringify({ name: "rsp-row16-supervisor" }),
		});
		expect(res.status).toBe(201);
	});
});

describe("Observe-eligible reads (rows 17, 24, 26-28)", () => {
	test("row 17: GET /search?q=x with observeKey → 200", async () => {
		const [a, b] = await requestAllMounts("GET", "/search?q=x", authBearer(observeKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 24: GET /ai/digest with observeKey → 200", async () => {
		const [a, b] = await requestAllMounts("GET", "/ai/digest", authBearer(observeKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 26: GET /ai/spend with observeKey → 200", async () => {
		const [a, b] = await requestAllMounts("GET", "/ai/spend", authBearer(observeKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 27: GET /ai/status with observeKey → 200", async () => {
		const [a, b] = await requestAllMounts("GET", "/ai/status", authBearer(observeKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 28: GET /ai/diagnostics with observeKey → 200", async () => {
		const [a, b] = await requestAllMounts("GET", "/ai/diagnostics", authBearer(observeKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});
});

describe("C1/F23 deviation — manage-only reads (rows 18, 19, 22, 23; contract said 200, D1/F23 say 403)", () => {
	test("row 18 (deviated): GET /templates with observeKey → 403 — env in DTO (templates-service.ts:26)", async () => {
		const [a, b] = await requestAllMounts("GET", "/templates", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 18 regression: GET /templates with manageKey → 200 (unchanged)", async () => {
		const [a, b] = await requestAllMounts("GET", "/templates", authBearer(manageKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 19 (deviated): GET /launches with observeKey → 403 — env/launchSpec/claimToken in DTO (launch-validator.ts:28-36)", async () => {
		const [a, b] = await requestAllMounts("GET", "/launches", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 19 regression: GET /launches with manageKey → 200 (unchanged)", async () => {
		const [a, b] = await requestAllMounts("GET", "/launches", authBearer(manageKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 23 (deviated): GET /ai/inbox with observeKey → 403 — action_* items can embed launch payloads", async () => {
		const [a, b] = await requestAllMounts("GET", "/ai/inbox", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 23 regression: GET /ai/inbox with manageKey → 200 (unchanged)", async () => {
		const [a, b] = await requestAllMounts("GET", "/ai/inbox", authBearer(manageKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("row 22 (deviated, F23 — codex r2): GET /projects with observeKey → 403 — mapProject() carries arbitrary notes/metadata + githubRepoUrl userinfo", async () => {
		const [a, b] = await requestAllMounts("GET", "/projects", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 22 regression: GET /projects with manageKey → 200 (unchanged)", async () => {
		const [a, b] = await requestAllMounts("GET", "/projects", authBearer(manageKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});
});

// ─── F23 regression: observe never sees a project's sensitive fields, even ──
// when a real row in the DB actually carries them — proves the data never
// reaches an observe caller, not just that the route is classified
// manage-only in the abstract (codex r2's explicit ask).
describe("F23 — observe key + a project row with sensitive-looking notes/metadata/githubRepoUrl-userinfo → 403, data never reaches the caller", () => {
	test("GET /projects with observeKey → 403 even when a real row carries a token in notes/metadata/githubRepoUrl", async () => {
		await getDb()
			.insert(projects)
			.values({
				id: "rsp-f23-project",
				name: "rsp-f23-sensitive-project",
				cwd: "/tmp/rsp-f23",
				githubRepoUrl: "https://ghp_secrettoken1234567890@github.com/acme/private-repo",
				notes: "prod DB password: hunter2",
				metadata: { deployKey: "ssh-rsa AAAAB3NzaC1yc2EAAAADAQAB...secret" },
			});

		const [a, b] = await requestAllMounts("GET", "/projects", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
		const bodyA = await a.json();
		const bodyB = await b.json();
		expect(JSON.stringify(bodyA)).not.toContain("ghp_secrettoken");
		expect(JSON.stringify(bodyA)).not.toContain("hunter2");
		expect(JSON.stringify(bodyB)).not.toContain("ghp_secrettoken");
		expect(JSON.stringify(bodyB)).not.toContain("hunter2");

		// Regression proof the row (and its sensitive fields) really is
		// reachable — just not to an observe caller — so a 403 here can't be
		// masking a route that's silently 404ing regardless of caller.
		const [mgA] = await requestAllMounts("GET", "/projects", authBearer(manageKey));
		expect(mgA.status).toBe(200);
		const mgBody = (await mgA.json()) as { projects: Array<{ id: string; notes: string | null }> };
		expect(
			mgBody.projects.some(
				(p) => p.id === "rsp-f23-project" && p.notes === "prod DB password: hunter2",
			),
		).toBe(true);
	});
});

// ─── AIMR-214 Phase A — GET /projects/summary: observe-eligible, and the ────
// full-DTO leak class (notes/metadata/cwd + a credentialed githubRepoUrl)
// never reaches the caller even when a real row carries it. This is the
// load-bearing assertion: the whole reason mapProjectSummary()/redactGithub-
// RepoUrl() exist, not just that the route is classified observe in the
// abstract.
describe("AIMR-214 Phase A — GET /projects/summary is observe-eligible and the redacted DTO never leaks notes/metadata/cwd/credentials", () => {
	test("observeKey → 200; notes/metadata/cwd absent, githubRepoUrl reduced to origin+path (userinfo, query, AND fragment all stripped)", async () => {
		await getDb()
			.insert(projects)
			.values({
				id: "rsp-aimr214-project",
				name: "rsp-aimr214-sensitive-project",
				cwd: "/tmp/rsp-aimr214-sensitive-cwd",
				githubRepoUrl:
					"https://ghp_secrettoken1234567890@github.com/acme/private-repo/tree/main?token=ghp_leakedquerytoken1234567890#readme",
				notes: "prod DB password: hunter2",
				metadata: { deployKey: "ssh-rsa AAAAB3NzaC1yc2EAAAADAQAB...secret" },
			});

		const [a, b] = await requestAllMounts("GET", "/projects/summary", authBearer(observeKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);

		const bodyA = (await a.json()) as { projects: Array<Record<string, unknown>> };
		const project = bodyA.projects.find((p) => p.id === "rsp-aimr214-project");
		expect(project).toBeDefined();

		// The load-bearing reduction: userinfo AND query AND fragment gone —
		// only origin + pathname survive. xander M-C: userinfo-only stripping
		// would leave the `?token=`-shaped query intact.
		expect(project?.githubRepoUrl).toBe("https://github.com/acme/private-repo/tree/main");

		expect("notes" in (project as Record<string, unknown>)).toBe(false);
		expect("metadata" in (project as Record<string, unknown>)).toBe(false);
		expect("cwd" in (project as Record<string, unknown>)).toBe(false);

		const bodyRaw = JSON.stringify(bodyA);
		expect(bodyRaw).not.toContain("ghp_secrettoken");
		expect(bodyRaw).not.toContain("ghp_leakedquerytoken");
		expect(bodyRaw).not.toContain("hunter2");
		expect(bodyRaw).not.toContain("ssh-rsa");

		// Regression proof the leak-class fields really are present on the row
		// (and reachable via the full-detail manage-only endpoint) — so a
		// clean summary here can't be masking a route that never populated
		// them in the first place.
		const [mgA] = await requestAllMounts("GET", "/projects", authBearer(manageKey));
		expect(mgA.status).toBe(200);
		const mgBody = (await mgA.json()) as {
			projects: Array<{ id: string; notes: string | null; githubRepoUrl: string | null }>;
		};
		const rawRow = mgBody.projects.find((p) => p.id === "rsp-aimr214-project");
		expect(rawRow?.notes).toBe("prod DB password: hunter2");
		expect(rawRow?.githubRepoUrl).toContain("ghp_secrettoken");
	});

	test("a project with a null githubRepoUrl passes through as null (not an empty string or a thrown error)", async () => {
		await getDb().insert(projects).values({
			id: "rsp-aimr214-nullurl",
			name: "rsp-aimr214-nullurl-project",
			cwd: "/tmp/rsp-aimr214-nullurl",
		});
		const [a] = await requestAllMounts("GET", "/projects/summary", authBearer(observeKey));
		expect(a.status).toBe(200);
		const body = (await a.json()) as {
			projects: Array<{ id: string; githubRepoUrl: string | null }>;
		};
		const row = body.projects.find((p) => p.id === "rsp-aimr214-nullurl");
		expect(row?.githubRepoUrl).toBeNull();
	});

	test("manageKey → 200 (manage callers can reach the summary too — it's a narrower sibling, not an observe-only replacement)", async () => {
		const [a, b] = await requestAllMounts("GET", "/projects/summary", authBearer(manageKey));
		expect(a.status).toBe(200);
		expect(b.status).toBe(200);
	});

	test("ingestKey → 403 (neither observe nor manage)", async () => {
		const [a, b] = await requestAllMounts("GET", "/projects/summary", authBearer(ingestKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});
});

// ─── tessa M-1: integration proof for the 4 under-covered C1 manage-only routes ─
//
// /templates, /launches, and /ai/inbox (the collection routes) already have
// app.request() observe->403/manage->200 pairs above. classifyRoute() unit
// tests (A.5b) and the route-drift guard prove these FOUR routes are
// classified manage-only, but classification alone can't catch a router that
// forgot to wire requireOperatorScope() at all — only a real app.request()
// through the actual middleware chain proves that. Seeds real rows for the
// two :id routes so manageKey gets a genuine 200, not a fake-id 404 that
// would only prove "not 403" rather than the requested 200.
describe("tessa M-1 — integration wiring proof for GET /templates/:id, /launches/:id, /ai/action-requests, /sessions/:id/control-actions", () => {
	const templateId = "rsp-m1-template";
	const launchId = "rsp-m1-launch";

	beforeAll(async () => {
		await getDb()
			.insert(sessionTemplates)
			.values({ id: templateId, name: "rsp-m1-template", agentType: "claude_code", cwd: "/tmp" });
		await getDb()
			.insert(launchRequests)
			.values({
				id: launchId,
				launchCorrelationId: `rsp-m1-launch-correlation-${launchId}`,
				agentType: "claude_code",
				cwd: "/tmp",
			});
	});

	test("GET /templates/:id → observeKey 403, manageKey 200 (wiring proof, not just classification)", async () => {
		const [obsA, obsB] = await requestAllMounts(
			"GET",
			`/templates/${templateId}`,
			authBearer(observeKey),
		);
		expect(obsA.status).toBe(403);
		expect(obsB.status).toBe(403);

		const [mgA, mgB] = await requestAllMounts(
			"GET",
			`/templates/${templateId}`,
			authBearer(manageKey),
		);
		expect(mgA.status).toBe(200);
		expect(mgB.status).toBe(200);
	});

	test("GET /launches/:id → observeKey 403, manageKey 200 (wiring proof, not just classification)", async () => {
		const [obsA, obsB] = await requestAllMounts(
			"GET",
			`/launches/${launchId}`,
			authBearer(observeKey),
		);
		expect(obsA.status).toBe(403);
		expect(obsB.status).toBe(403);

		const [mgA, mgB] = await requestAllMounts(
			"GET",
			`/launches/${launchId}`,
			authBearer(manageKey),
		);
		expect(mgA.status).toBe(200);
		expect(mgB.status).toBe(200);
	});

	test("GET /ai/action-requests → observeKey 403, manageKey 200 (wiring proof, not just classification)", async () => {
		const [obsA, obsB] = await requestAllMounts(
			"GET",
			"/ai/action-requests",
			authBearer(observeKey),
		);
		expect(obsA.status).toBe(403);
		expect(obsB.status).toBe(403);

		const [mgA, mgB] = await requestAllMounts("GET", "/ai/action-requests", authBearer(manageKey));
		expect(mgA.status).toBe(200);
		expect(mgB.status).toBe(200);
	});

	test("GET /sessions/:sessionId/control-actions → observeKey 403, manageKey 200 (wiring proof, not just classification)", async () => {
		const [obsA, obsB] = await requestAllMounts(
			"GET",
			"/sessions/rsp-m1-fake-session/control-actions",
			authBearer(observeKey),
		);
		expect(obsA.status).toBe(403);
		expect(obsB.status).toBe(403);

		const [mgA, mgB] = await requestAllMounts(
			"GET",
			"/sessions/rsp-m1-fake-session/control-actions",
			authBearer(manageKey),
		);
		expect(mgA.status).toBe(200);
		expect(mgB.status).toBe(200);
	});
});

describe("Advisory/POST negatives (rows 20-21, 29-30)", () => {
	test("row 20: POST /launches/recommendation with observeKey → 403 (D1 tradeoff — no dry-run for observe-only)", async () => {
		const [a, b] = await requestAllMounts(
			"POST",
			"/launches/recommendation",
			authBearer(observeKey),
		);
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 21: POST /launches with observeKey → 403", async () => {
		const [a, b] = await requestAllMounts("POST", "/launches", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 29: POST /ai/inbox/hitl/:id/decide with observeKey → 403", async () => {
		const [a, b] = await requestAllMounts(
			"POST",
			"/ai/inbox/hitl/fake-id/decide",
			authBearer(observeKey),
		);
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 30: POST /ai/ask with observeKey → 403", async () => {
		const [a, b] = await requestAllMounts("POST", "/ai/ask", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 31: POST /ai/ask with manageKey → not 403 (reaches the handler; handler-level result irrelevant here)", async () => {
		const [a, b] = await requestAllMounts("POST", "/ai/ask", authBearer(manageKey));
		expect(a.status).not.toBe(403);
		expect(b.status).not.toBe(403);
	});
});

describe("Remaining manage-only negatives (rows 32-33) + AI intelligence pass-through (row 25)", () => {
	test("row 32: GET /channels with observeKey → 403", async () => {
		const [a, b] = await requestAllMounts("GET", "/channels", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 33: GET /labs/flags with observeKey → 403", async () => {
		const [a, b] = await requestAllMounts("GET", "/labs/flags", authBearer(observeKey));
		expect(a.status).toBe(403);
		expect(b.status).toBe(403);
	});

	test("row 25: GET /ai/sessions/:id/intelligence (fake id) with observeKey → not 403 (proves the AI-router wildcard swap at app.ts:89 worked; handler's own 404 passes through)", async () => {
		const [a, b] = await requestAllMounts(
			"GET",
			"/ai/sessions/fake-id/intelligence",
			authBearer(observeKey),
		);
		expect(a.status).not.toBe(403);
		expect(b.status).not.toBe(403);
		// Pinned to the captured pre-Phase-1 baseline for a nonexistent session.
		expect(a.status).toBe(404);
		expect(b.status).toBe(404);
	});
});

// ─── M2 — pre-swap characterization / regression baseline ──────────────────
//
// Captured from the ACTUAL pre-Phase-1 app (9d4d030, clean tree) via a
// throwaway probe script before any Phase 1 source changes were made. These
// are not "compatible, no change" assertions-by-design-reasoning — they are
// literal observed values from the unmodified codebase, pinned here so the
// post-swap run proves invariance rather than asserting it.

const BASELINE_STATUS: Record<string, number> = {
	"GET /sessions": 200,
	"GET /sessions/stats": 200,
	"GET /sessions/nope": 404,
	"GET /sessions/nope/timeline": 200,
	// AGEN-183: added with the routes; an unknown session is 404 here.
	"GET /sessions/nope/file-changes": 404,
	"GET /sessions/nope/file-changes/detail?ids=1": 404,
	"POST /sessions/nope/prompt": 415, // was 400 before a prompt had to declare a JSON body (AGEN-91)
	"POST /sessions/nope/stop": 400,
	"PUT /sessions/nope/rename": 400, // was 500 before malformed bodies were refused with invalid_body
	"DELETE /sessions/nope": 200,
	"GET /settings": 200,
	"GET /api-keys": 200,
	"GET /search?q=x": 200,
	"GET /templates": 200,
	"GET /launches": 200,
	"POST /launches/recommendation": 500,
	"POST /launches": 415, // was 400 before a launch had to declare a JSON body (fork-harvest quick launch)
	"GET /projects": 200,
	"GET /ai/inbox": 200,
	"GET /ai/digest": 200,
	"GET /ai/sessions/nope/intelligence": 404,
	"GET /ai/spend": 200,
	"GET /ai/status": 200,
	"GET /ai/diagnostics": 200,
	"POST /ai/inbox/hitl/nope/decide": 409,
	"POST /ai/ask": 409,
	"GET /channels": 200,
	"GET /labs/flags": 200,
	"GET /admin/supervisors": 200,
};

// Mounts are requested SEQUENTIALLY (not Promise.all) in this sweep: several
// baseline routes (DELETE/PUT on a shared fake session id) open a
// withTransaction() block, and firing both mounts concurrently against the
// same row races bun:sqlite into "cannot start a transaction within a
// transaction" — a test-harness artifact of hitting the identical resource
// twice at once, not a Phase 1 policy regression. The captured baseline
// itself was measured sequentially (see the probe script referenced above).
describe("Row 34 — manageKey/forwardauth/DISABLE_AUTH regression sweep vs captured 9d4d030 baseline", () => {
	test("manageKey status is unchanged from the pre-Phase-1 baseline on every route, both mounts", async () => {
		for (const [key, expectedStatus] of Object.entries(BASELINE_STATUS)) {
			const spaceIdx = key.indexOf(" ");
			const method = key.slice(0, spaceIdx);
			const path = key.slice(spaceIdx + 1);
			for (const mount of MOUNTS) {
				const res = await app.request(`${mount}${path}`, {
					method,
					headers: authBearer(manageKey),
				});
				expect(res.status).toBe(expectedStatus);
			}
		}
	});

	test("forwardauthSession status is unchanged from the pre-Phase-1 baseline on every route, both mounts (non-api_key never scope-limited)", async () => {
		for (const [key, expectedStatus] of Object.entries(BASELINE_STATUS)) {
			const spaceIdx = key.indexOf(" ");
			const method = key.slice(0, spaceIdx);
			const path = key.slice(spaceIdx + 1);
			for (const mount of MOUNTS) {
				const headers = forwardauthHeaders();
				headers.set("Sec-Fetch-Site", "same-origin");
				const res = await app.request(`${mount}${path}`, { method, headers });
				expect(res.status).toBe(expectedStatus);
			}
		}
	});

	test("DISABLE_AUTH=true status is unchanged from the pre-Phase-1 baseline on every route, both mounts", async () => {
		(config as Record<string, unknown>).disableAuth = true;
		try {
			for (const [key, expectedStatus] of Object.entries(BASELINE_STATUS)) {
				const spaceIdx = key.indexOf(" ");
				const method = key.slice(0, spaceIdx);
				const path = key.slice(spaceIdx + 1);
				for (const mount of MOUNTS) {
					const res = await app.request(`${mount}${path}`, { method });
					expect(res.status).toBe(expectedStatus);
				}
			}
		} finally {
			(config as Record<string, unknown>).disableAuth = false;
		}
	});

	test("ingestKey → 403 on every operator route in the baseline table, both mounts (unchanged: neither observe nor manage)", async () => {
		for (const key of Object.keys(BASELINE_STATUS)) {
			const spaceIdx = key.indexOf(" ");
			const method = key.slice(0, spaceIdx);
			const path = key.slice(spaceIdx + 1);
			for (const mount of MOUNTS) {
				const res = await app.request(`${mount}${path}`, {
					method,
					headers: authBearer(ingestKey),
				});
				expect(res.status).toBe(403);
			}
		}
	});
});

describe("M2 — supervisor-agent routes, root-mounted (AGEN-17, Phase 3): unauthenticated register/heartbeat still 401, from the handler itself", () => {
	// Corrected per r1 tessa / r2 harry: the pre-fix probe body
	// ({ name: "probe-sup", token: "bad" }) never reached the register
	// handler's own field validation — the sibling requireAuth() wildcard
	// answered first with the generic { error: "Unauthorized" } body. Once
	// the agent router is root-mounted, an incomplete body would instead
	// hit the handler's "Missing required supervisor fields" 400. Valid
	// registration fields (no credential) are what actually exercises the
	// handler's own credential/enrollment-token check.
	test("POST /supervisors/register with valid fields but no credential → 401, in-handler message, both mounts", async () => {
		const results = await Promise.all(
			MOUNTS.map((mount) =>
				app.request(`${mount}/supervisors/register`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						hostName: "probe-sup",
						platform: "linux",
						arch: "x64",
						version: "1.0.0",
					}),
				}),
			),
		);
		for (const res of results) {
			expect(res.status).toBe(401);
			const body = (await res.json()) as { error: string };
			expect(body.error).toBe("Supervisor registration requires enrollment token or credential");
		}
	});

	test("POST /supervisors/:id/heartbeat with no credential → 401, in-handler message, both mounts", async () => {
		const results = await Promise.all(
			MOUNTS.map((mount) =>
				app.request(`${mount}/supervisors/probe-id/heartbeat`, { method: "POST" }),
			),
		);
		for (const res of results) {
			expect(res.status).toBe(401);
			const body = (await res.json()) as { error: string };
			expect(body.error).toBe("Missing supervisor credential");
		}
	});
});

// ─── Detail-embed conditional (C1) ──────────────────────────────────────────

describe("GET /sessions/:sessionId — controlActions embed conditional (C1)", () => {
	const sessionId = "rsp-detail-embed-session";

	beforeAll(async () => {
		await getDb()
			.insert(sessions)
			.values({ sessionId, agentType: "claude_code", status: "active" });
		await getDb()
			.insert(controlActions)
			.values({ sessionId, actionType: "stop", status: "queued" });
	});

	test("observe caller's response omits the controlActions key entirely", async () => {
		const res = await app.request(`/api/v1/sessions/${sessionId}`, {
			headers: authBearer(observeKey),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect("controlActions" in body).toBe(false);
	});

	test("manage caller's response includes the populated controlActions array", async () => {
		const res = await app.request(`/api/v1/sessions/${sessionId}`, {
			headers: authBearer(manageKey),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { controlActions: unknown[] };
		expect(Array.isArray(body.controlActions)).toBe(true);
		expect(body.controlActions.length).toBeGreaterThan(0);
	});

	test("dualKey (observe+manage) caller's response also includes controlActions", async () => {
		const res = await app.request(`/api/v1/sessions/${sessionId}`, {
			headers: authBearer(dualKey),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { controlActions: unknown[] };
		expect(Array.isArray(body.controlActions)).toBe(true);
	});

	test("forwardauth caller's response includes controlActions (never scope-limited)", async () => {
		const res = await app.request(`/api/v1/sessions/${sessionId}`, {
			headers: forwardauthHeaders(),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { controlActions: unknown[] };
		expect(Array.isArray(body.controlActions)).toBe(true);
	});

	test("DISABLE_AUTH caller's response includes controlActions (scopes: ['*'])", async () => {
		(config as Record<string, unknown>).disableAuth = true;
		try {
			const res = await app.request(`/api/v1/sessions/${sessionId}`);
			expect(res.status).toBe(200);
			const body = (await res.json()) as { controlActions: unknown[] };
			expect(Array.isArray(body.controlActions)).toBe(true);
		} finally {
			(config as Record<string, unknown>).disableAuth = false;
		}
	});
});

// ─── Route-drift guard (M5) ──────────────────────────────────────────────────

describe("Route-drift guard — every GET/HEAD route in the swapped bundle is classified", () => {
	// Top-level path segments exclusively owned by the 10 swapped routers.
	// Routes outside this set (e.g. /auth, /health, /supervisors,
	// /admin — the untouched admin router, or root-mounted install scripts)
	// never pass through requireOperatorScope() and are out of scope here.
	const IN_SCOPE_TOP_SEGMENTS = new Set([
		"sessions",
		"settings",
		"api-keys",
		"telemetry",
		"templates",
		"projects",
		"launches",
		"search",
		"labs",
		"channels",
		"ai",
		"users",
		"instance",
		"capabilities",
		"pairing-codes",
	]);

	function normalize(routePath: string): string | null {
		for (const prefix of ["/api/v1", "/app-api/v1"]) {
			if (routePath.startsWith(prefix)) {
				return routePath.slice(prefix.length) || "/";
			}
		}
		return null;
	}

	test("every GET route under a swapped-router path segment is present in OBSERVE_READ_PATHS or INTENTIONALLY_MANAGE_ONLY", () => {
		const seen = new Set<string>();
		let checked = 0;
		for (const route of app.routes) {
			if (route.method !== "GET" && route.method !== "HEAD") continue;
			const normalized = normalize(route.path);
			if (normalized === null) continue;
			const topSegment = normalized.split("/").filter(Boolean)[0];
			if (!topSegment || !IN_SCOPE_TOP_SEGMENTS.has(topSegment)) continue;
			if (seen.has(normalized)) continue;
			seen.add(normalized);
			checked++;
			const classified =
				OBSERVE_READ_PATHS.has(normalized) || INTENTIONALLY_MANAGE_ONLY.has(normalized);
			expect(classified).toBe(true);
		}
		// Sanity: this test must actually walk a non-trivial route population,
		// or a future refactor that stops registering routes at import time
		// would let this test pass vacuously.
		expect(checked).toBeGreaterThan(30);
	});

	test("OBSERVE_READ_PATHS and INTENTIONALLY_MANAGE_ONLY do not overlap", () => {
		for (const path of OBSERVE_READ_PATHS) {
			expect(INTENTIONALLY_MANAGE_ONLY.has(path)).toBe(false);
		}
	});
});

// ─── Phase 2: INGEST_WRITABLE_ROUTES (D1, D20) ─────────────────────────────

describe("isIngestWritable — pure matcher table", () => {
	test("PUT .../native-name -> true", () => {
		expect(isIngestWritable("PUT", "/api/v1/sessions/abc123/native-name")).toBe(true);
	});

	test("PUT .../rename -> false", () => {
		expect(isIngestWritable("PUT", "/api/v1/sessions/abc123/rename")).toBe(false);
	});

	test("GET .../native-name -> false (method-qualified, not path-only)", () => {
		expect(isIngestWritable("GET", "/api/v1/sessions/abc123/native-name")).toBe(false);
	});

	test("dual-mount /app-api/v1 prefix normalizes the same as /api/v1", () => {
		expect(isIngestWritable("PUT", "/app-api/v1/sessions/abc123/native-name")).toBe(true);
	});

	test("a trailing extra segment does not match", () => {
		expect(isIngestWritable("PUT", "/api/v1/sessions/abc123/native-name/extra")).toBe(false);
	});
});

describe("Route-drift guard (F10) — bidirectional check between app.routes and INGEST_WRITABLE_ROUTES", () => {
	function normalize(routePath: string): string | null {
		for (const prefix of ["/api/v1", "/app-api/v1"]) {
			if (routePath.startsWith(prefix)) {
				return routePath.slice(prefix.length) || "/";
			}
		}
		return null;
	}

	test("no route outside INGEST_WRITABLE_ROUTES reports isIngestWritable===true", () => {
		let checked = 0;
		for (const route of app.routes) {
			if (!["PUT", "POST", "DELETE"].includes(route.method)) continue;
			const normalized = normalize(route.path);
			if (normalized === null) continue;
			checked++;
			const listed = [...INGEST_WRITABLE_ROUTES].some(
				(entry) => entry === `${route.method} ${normalized}`,
			);
			expect(isIngestWritable(route.method, route.path)).toBe(listed);
		}
		expect(checked).toBeGreaterThan(10);
	});

	test("every INGEST_WRITABLE_ROUTES entry matches at least one real registered route", () => {
		const registered = new Set(
			app.routes
				.filter((r) => ["PUT", "POST", "DELETE"].includes(r.method))
				.map((r) => {
					const normalized = normalize(r.path);
					return normalized === null ? null : `${r.method} ${normalized}`;
				})
				.filter((v): v is string => v !== null),
		);
		for (const entry of INGEST_WRITABLE_ROUTES) {
			expect(registered.has(entry)).toBe(true);
		}
	});
});

describe("requireOperatorScope — an ingest-only key on PUT /sessions/:id/native-name (real app.request())", () => {
	test("ingest-only key passes native-name but is still 403 on /rename", async () => {
		const { key } = await createApiKey("ingest-writable-test", [SCOPE_INGEST]);
		for (const mount of MOUNTS) {
			const jsonHeaders = new Headers(authBearer(key));
			jsonHeaders.set("Content-Type", "application/json");

			const nativeRes = await app.request(`${mount}/sessions/does-not-exist/native-name`, {
				method: "PUT",
				headers: jsonHeaders,
				body: JSON.stringify({ name: "x" }),
			});
			// 404 (unknown session) proves the scope check passed and the
			// route handler ran — a 403 would mean the scope check itself failed.
			expect(nativeRes.status).toBe(404);

			const renameRes = await app.request(`${mount}/sessions/does-not-exist/rename`, {
				method: "PUT",
				headers: jsonHeaders,
				body: JSON.stringify({ name: "x", source: "user" }),
			});
			expect(renameRes.status).toBe(403);
		}
	});
});

describe("the team routes' reads are classified (observe-readable: /instance, /users/directory; manage-only: /users, /api-keys/:id)", () => {
	test("set membership", () => {
		expect(OBSERVE_READ_PATHS.has("/instance")).toBe(true);
		expect(OBSERVE_READ_PATHS.has("/users/directory")).toBe(true);
		expect(INTENTIONALLY_MANAGE_ONLY.has("/users")).toBe(true);
		expect(INTENTIONALLY_MANAGE_ONLY.has("/api-keys/:id")).toBe(true);
	});

	test("an observe key reads /instance and /users/directory, and is refused on /users and /api-keys/:id", async () => {
		for (const mount of MOUNTS) {
			const headers = new Headers(authBearer(observeKey));
			expect((await app.request(`${mount}/instance`, { headers })).status).toBe(200);
			expect((await app.request(`${mount}/users/directory`, { headers })).status).toBe(200);
			expect((await app.request(`${mount}/users`, { headers })).status).toBe(403);
			expect((await app.request(`${mount}/api-keys/some-id`, { headers })).status).toBe(403);
		}
	});

	test("a route exists for each, so the drift guard walks them", () => {
		const registered = new Set(
			app.routes
				.filter((route) => route.method === "GET")
				.map((route) => route.path.replace(/^\/(api|app-api)\/v1/, "")),
		);
		for (const path of ["/instance", "/users/directory", "/users", "/api-keys/:id"]) {
			expect({ path, registered: registered.has(path) }).toEqual({ path, registered: true });
		}
	});
});

// ─── respond scope (mobile companion, S1) ────────────────────────────────────

describe("respond scope — grants table", () => {
	const mounted = () =>
		app.routes
			.map((route) => ({
				method: route.method,
				path: route.path.replace(/^\/(api|app-api)\/v1/, ""),
				prefixed: /^\/(api|app-api)\/v1/.test(route.path),
			}))
			.filter((route) => route.prefixed);

	test("the legacy sets are views of SCOPE_GRANTS, not copies", () => {
		expect(OBSERVE_READ_PATHS).toBe(SCOPE_GRANTS.observe.reads);
		expect(INGEST_WRITABLE_ROUTES).toBe(SCOPE_GRANTS.ingest.writes);
		expect(SCOPE_GRANTS.observe.writes.size).toBe(0);
		expect(SCOPE_GRANTS.ingest.reads.size).toBe(0);
	});

	test("respond holds only the grants that have landed: observe's reads plus /devices, the S5 inbox reads and the asker's own Ask threads (list and read), and the acknowledge, device, decision and snooze writes", () => {
		expect([...SCOPE_GRANTS.respond.reads].sort()).toEqual(
			[
				...OBSERVE_READ_PATHS,
				"/devices",
				"/ai/inbox",
				"/ai/inbox/snoozes",
				"/ai/proposals/:id/delivery",
				"/ai/ask/threads",
				"/ai/ask/threads/:id",
			].sort(),
		);
		expect([...SCOPE_GRANTS.respond.writes].sort()).toEqual([
			"DELETE /ai/inbox/snooze",
			"DELETE /ai/inbox/snooze/:id",
			"DELETE /devices/:id",
			"DELETE /devices/:id/activities/:sessionId",
			"DELETE /sessions/:sessionId/acknowledge",
			"PATCH /devices/:id",
			"POST /ai/ask/threads/:id/cancel",
			"POST /ai/inbox/snooze",
			"POST /ai/proposals/:id/decision",
			"POST /ai/proposals/:id/delivery/retry",
			"POST /devices",
			"POST /devices/:id/activities",
			"POST /devices/:id/test",
			"POST /sessions/:sessionId/acknowledge",
		]);
		expect(SCOPE_GRANTS.respond.ws).toBe(true);
		expect(SCOPE_GRANTS.observe.ws).toBe(false);
		expect(SCOPE_GRANTS.ingest.ws).toBe(false);
	});

	test("every grant of every scope matches a mounted route (and the walk is not vacuous)", () => {
		const routes = mounted();
		expect(routes.length).toBeGreaterThan(50);
		for (const scope of [SCOPE_OBSERVE, SCOPE_INGEST, SCOPE_RESPOND] as const) {
			for (const read of SCOPE_GRANTS[scope].reads) {
				const found = routes.some((r) => r.method === "GET" && r.path === read);
				expect({ scope, read, found }).toEqual({ scope, read, found: true });
			}
			for (const write of SCOPE_GRANTS[scope].writes) {
				const found = routes.some((r) => `${r.method} ${r.path}` === write);
				expect({ scope, write, found }).toEqual({ scope, write, found: true });
			}
		}
	});

	test("no respond grant is an admin route, and every respond read is observe-readable or knowingly manage-only", () => {
		const adminEntries = new Set([...ALWAYS_ADMIN_ROUTES.keys(), ...TEAM_ADMIN_ROUTES]);
		// not vacuous: the sets being compared against really hold entries
		expect(adminEntries.size).toBeGreaterThan(10);
		expect(SCOPE_GRANTS.respond.writes.size).toBeGreaterThan(0);
		for (const write of SCOPE_GRANTS.respond.writes) expect(adminEntries.has(write)).toBe(false);
		for (const read of SCOPE_GRANTS.respond.reads) {
			expect(adminEntries.has(`GET ${read}`)).toBe(false);
			expect(OBSERVE_READ_PATHS.has(read) || INTENTIONALLY_MANAGE_ONLY.has(read)).toBe(true);
		}
	});

	test("every respond write is owner-checked in its handler", async () => {
		const { OWNER_CHECKED_ROUTES } = await import("./route-scope-policy.js");
		for (const write of SCOPE_GRANTS.respond.writes)
			expect(OWNER_CHECKED_ROUTES.has(write)).toBe(true);
	});

	test("the matcher is method-qualified and structural", () => {
		expect(scopeGrantAllows(SCOPE_RESPOND, "POST", "/api/v1/sessions/a/acknowledge")).toBe(true);
		expect(scopeGrantAllows(SCOPE_RESPOND, "DELETE", "/app-api/v1/sessions/a/acknowledge")).toBe(
			true,
		);
		expect(scopeGrantAllows(SCOPE_RESPOND, "PUT", "/api/v1/sessions/a/acknowledge")).toBe(false);
		expect(scopeGrantAllows(SCOPE_RESPOND, "POST", "/api/v1/sessions/a/acknowledge/x")).toBe(false);
		expect(scopeGrantAllows(SCOPE_RESPOND, "GET", "/api/v1/capabilities")).toBe(true);
		expect(scopeGrantAllows(SCOPE_RESPOND, "POST", "/api/v1/capabilities")).toBe(false);
		expect(scopeGrantAllows(SCOPE_RESPOND, "HEAD", "/api/v1/sessions")).toBe(true);
		expect(scopeGrantAllows(SCOPE_RESPOND, "GET", "/api/v1/settings")).toBe(false);
		expect(scopeGrantAllows(SCOPE_OBSERVE, "POST", "/api/v1/sessions/a/acknowledge")).toBe(false);
		expect(scopeGrantAllows(SCOPE_INGEST, "POST", "/api/v1/sessions/a/acknowledge")).toBe(false);
	});
});

describe("respond scope — caller matrix (real app.request())", () => {
	let respondKey: string;
	const sessionId = "respond-matrix-session";

	beforeAll(async () => {
		respondKey = (await createApiKey("rsp-respond-key", [SCOPE_RESPOND])).key;
		await getDb()
			.insert(sessions)
			.values({ sessionId, agentType: "claude_code", status: "active" });
	});

	const ALLOWED_READS = [
		"/sessions",
		"/sessions/stats",
		`/sessions/${sessionId}`,
		"/ai/status",
		"/capabilities",
	];

	test("respond reads what observe reads, plus capabilities", async () => {
		for (const mount of MOUNTS) {
			for (const path of ALLOWED_READS) {
				const res = await app.request(`${mount}${path}`, { headers: authBearer(respondKey) });
				expect({ path, status: res.status }).toEqual({ path, status: 200 });
			}
		}
	});

	test("respond can acknowledge and un-acknowledge a session", async () => {
		for (const mount of MOUNTS) {
			for (const method of ["POST", "DELETE"]) {
				const res = await app.request(`${mount}/sessions/${sessionId}/acknowledge`, {
					method,
					headers: authBearer(respondKey),
				});
				expect({ method, status: res.status }).toEqual({ method, status: 200 });
			}
		}
	});

	const REFUSED: Array<[string, string]> = [
		["POST", "/ai/inbox/hitl/x/decide"],
		["POST", "/ai/inbox/batch-decline"],
		["POST", "/ai/action-requests/x/decide"],
		["GET", "/ai/action-requests"],
		["POST", "/ai/ask"],
		["GET", "/settings"],
		["PUT", "/settings"],
		["GET", "/api-keys"],
		["POST", "/api-keys"],
		["POST", "/sessions/x/prompt"],
		["POST", "/sessions/x/stop"],
		["PUT", "/sessions/x/rename"],
		["PUT", "/sessions/x/notes"],
		["DELETE", "/sessions/x"],
		["GET", "/templates"],
		["POST", "/templates"],
		["GET", "/launches"],
		["GET", "/projects"],
		["GET", "/users"],
		["PUT", "/instance/mode"],
		["GET", "/channels"],
		["GET", "/admin/supervisors"],
		["POST", "/admin/supervisors/enroll"],
	];

	test("respond is refused on the manage-only inbox routes, prompts, settings, keys, CRUD and the admin mount", async () => {
		for (const mount of MOUNTS) {
			for (const [method, path] of REFUSED) {
				const res = await app.request(`${mount}${path}`, {
					method,
					headers: authBearer(respondKey),
				});
				expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
			}
		}
	});

	test("every other operator route, derived from the mounted routes, refuses a respond key with 403", async () => {
		const OPERATOR_TOP = new Set([
			"sessions",
			"settings",
			"api-keys",
			"telemetry",
			"templates",
			"projects",
			"launches",
			"search",
			"labs",
			"channels",
			"ai",
			"users",
			"instance",
			"pairing-codes",
			"admin",
		]);
		// Mounted outside the operator bundle on purpose: authenticated by its own
		// provider credentials (see app.public-surface.test.ts).
		const EDGE_PUBLIC = new Set([
			"POST /channels/telegram/webhook",
			"POST /channels/discord/interactions",
		]);
		const seen = new Set<string>();
		const targets: Array<{ method: string; path: string }> = [];
		for (const route of app.routes) {
			if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(route.method)) continue;
			if (!route.path.startsWith("/api/v1/")) continue;
			const template = route.path.slice("/api/v1".length);
			const top = template.split("/").filter(Boolean)[0] ?? "";
			if (!OPERATOR_TOP.has(top)) continue;
			if (scopeGrantAllows(SCOPE_RESPOND, route.method, template)) continue;
			const key = `${route.method} ${template}`;
			if (seen.has(key) || EDGE_PUBLIC.has(key)) continue;
			seen.add(key);
			targets.push({ method: route.method, path: template.replace(/:[A-Za-z]+/g, "x") });
		}
		// the matrix must be a real population, and must have found the sensitive ones
		expect(targets.length).toBeGreaterThan(80);
		for (const must of [
			"POST /ai/inbox/hitl/x/decide",
			"POST /ai/inbox/batch-decline",
			"PUT /settings",
		]) {
			expect(targets.some((t) => `${t.method} ${t.path}` === must)).toBe(true);
		}

		const failures: string[] = [];
		for (const { method, path } of targets) {
			const res = await app.request(`/api/v1${path}`, {
				method,
				headers: authBearer(respondKey),
			});
			if (res.status !== 403) failures.push(`${method} ${path} -> ${res.status}`);
		}
		expect(failures).toEqual([]);
	});

	test("an observe key and an ingest key still cannot acknowledge", async () => {
		for (const key of [observeKey, ingestKey]) {
			const res = await app.request(`/api/v1/sessions/${sessionId}/acknowledge`, {
				method: "POST",
				headers: authBearer(key),
			});
			expect(res.status).toBe(403);
		}
	});

	test("the observe grant gained /capabilities and nothing else: an observe key reads it", async () => {
		const res = await app.request("/api/v1/capabilities", { headers: authBearer(observeKey) });
		expect(res.status).toBe(200);
	});

	test("literal-manage sites: respond is not manage (session detail omits controlActions and reportedByKey)", async () => {
		const res = await app.request(`/api/v1/sessions/${sessionId}`, {
			headers: authBearer(respondKey),
		});
		const body = (await res.json()) as Record<string, unknown>;
		expect("controlActions" in body).toBe(false);
		expect("reportedByKey" in body).toBe(false);
	});

	test("literal-manage sites: an ownerless respond key is a member in team mode and in solo, never an admin", async () => {
		const identity = {
			source: "api_key" as const,
			name: "k",
			userId: null,
			keyId: "k1",
			scopes: [SCOPE_RESPOND],
			mustChangePassword: false,
			displayName: null,
		};
		expect(await resolveEffectiveRole(identity, "solo")).toBe("member");
		expect(await resolveEffectiveRole(identity, "team")).toBe("member");
	});

	test("a key may not mint a respond-or-manage key for itself: respond cannot POST /api-keys", async () => {
		const res = await app.request("/api/v1/api-keys", {
			method: "POST",
			headers: new Headers({
				...Object.fromEntries(authBearer(respondKey)),
				"Content-Type": "application/json",
			}),
			body: JSON.stringify({ name: "x", scopes: ["manage"] }),
		});
		expect(res.status).toBe(403);
	});
});

describe("respond scope — minting", () => {
	test("respond is a recognized scope; an unknown one is still refused", async () => {
		const ok = await createApiKey("rsp-mint-respond", [SCOPE_RESPOND, SCOPE_OBSERVE]);
		expect(ok.key.startsWith("ap_")).toBe(true);
		await expect(createApiKey("rsp-mint-bogus", ["respondd"])).rejects.toThrow(/Unknown scope/);
	});
});

// ─── respond scope (mobile companion, S5) ────────────────────────────────────

describe("respond S5 — decisions, inbox, snooze and delivery", () => {
	let respondKey: string;
	let manageKey: string;

	beforeAll(async () => {
		respondKey = (await createApiKey("rsp5-respond", [SCOPE_RESPOND])).key;
		manageKey = (await createApiKey("rsp5-manage", ["manage"])).key;
	});

	const S5_ROUTES: Array<[string, string]> = [
		["GET", "/ai/inbox"],
		["GET", "/ai/inbox/snoozes"],
		["GET", "/ai/proposals/x/delivery"],
		["POST", "/ai/proposals/x/decision"],
		["POST", "/ai/proposals/x/delivery/retry"],
		["POST", "/ai/inbox/snooze"],
		["DELETE", "/ai/inbox/snooze/x"],
		["DELETE", "/ai/inbox/snooze"],
	];

	test("the S5 grants are exactly the 3 reads and 5 writes the plan lists, and every one is owner-checked in its handler", async () => {
		const { OWNER_CHECKED_ROUTES } = await import("./route-scope-policy.js");
		const reads = ["/ai/inbox", "/ai/inbox/snoozes", "/ai/proposals/:id/delivery"];
		const writes = [
			"POST /ai/proposals/:id/decision",
			"POST /ai/inbox/snooze",
			"DELETE /ai/inbox/snooze/:id",
			"DELETE /ai/inbox/snooze",
			"POST /ai/proposals/:id/delivery/retry",
		];
		for (const read of reads) {
			expect(SCOPE_GRANTS.respond.reads.has(read)).toBe(true);
			expect(OWNER_CHECKED_ROUTES.has(`GET ${read}`)).toBe(true);
		}
		for (const write of writes) {
			expect(SCOPE_GRANTS.respond.writes.has(write)).toBe(true);
			expect(OWNER_CHECKED_ROUTES.has(write)).toBe(true);
		}
		// the decide and batch routes are NOT granted: a phone decides through the proposal route
		expect(SCOPE_GRANTS.respond.writes.has("POST /ai/inbox/hitl/:id/decide")).toBe(false);
		expect(SCOPE_GRANTS.respond.writes.has("POST /ai/inbox/batch-decline")).toBe(false);
	});

	test("a respond key passes the scope gate on each S5 route (the handler then answers for itself)", async () => {
		for (const mount of MOUNTS) {
			for (const [method, path] of S5_ROUTES) {
				const res = await app.request(`${mount}${path}`, {
					method,
					headers: new Headers({
						...Object.fromEntries(authBearer(respondKey)),
						"Content-Type": "application/json",
					}),
					body: method === "POST" ? JSON.stringify({}) : undefined,
				});
				const body = (await res
					.clone()
					.json()
					.catch(() => ({}))) as { error?: string };
				expect({ method, path, gated: body.error === "insufficient_scope" }).toEqual({
					method,
					path,
					gated: false,
				});
			}
		}
	});

	test("an observe key and an ingest key are still refused on every S5 write and on the delivery read", async () => {
		const observe = (await createApiKey("rsp5-observe", [SCOPE_OBSERVE])).key;
		const ingest = (await createApiKey("rsp5-ingest", [SCOPE_INGEST])).key;
		for (const key of [observe, ingest]) {
			for (const [method, path] of S5_ROUTES) {
				const res = await app.request(`/api/v1${path}`, { method, headers: authBearer(key) });
				expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
			}
		}
	});

	test("a manage key passes the gate too and the route answers for itself (404, no such delivery)", async () => {
		const res = await app.request("/api/v1/ai/proposals/x/delivery", {
			headers: authBearer(manageKey),
		});
		// Past the scope gate, the route itself answers: there is no such delivery.
		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({ error: "not_found" });
	});
});

describe("no approval grant (AGEN-87, D12): the Codex approval routes belong to a person or a manage key", () => {
	// The respond grant as it stood before the approval routes, written out. Adding a route to a grant
	// is a decision made in the change that installs its guard; this set changes only then.
	const BASE_RESPOND_READS = [
		"/sessions",
		"/sessions/stats",
		"/sessions/usage",
		"/sessions/:sessionId/usage",
		"/sessions/:sessionId",
		"/sessions/:sessionId/timeline",
		// AGEN-183: the respond grant is deliberate, it returns nothing the timeline doesn't.
		"/sessions/:sessionId/file-changes",
		"/sessions/:sessionId/file-changes/detail",
		"/sessions/:sessionId/events/:eventId/context",
		"/sessions/:sessionId/claude-md",
		"/search",
		"/ai/digest",
		"/ai/sessions/:sessionId/intelligence",
		"/ai/spend",
		"/ai/diagnostics",
		"/ai/status",
		"/projects/summary",
		"/users/directory",
		"/instance",
		"/capabilities",
		"/devices",
		"/ai/inbox",
		"/ai/inbox/snoozes",
		"/ai/proposals/:id/delivery",
		"/ai/ask/threads/:id",
		"/ai/ask/threads",
	];
	const BASE_RESPOND_WRITES = [
		"POST /sessions/:sessionId/acknowledge",
		"DELETE /sessions/:sessionId/acknowledge",
		"POST /devices",
		"PATCH /devices/:id",
		"DELETE /devices/:id",
		"POST /devices/:id/test",
		"POST /devices/:id/activities",
		"DELETE /devices/:id/activities/:sessionId",
		"POST /ai/proposals/:id/decision",
		"POST /ai/proposals/:id/delivery/retry",
		"POST /ai/inbox/snooze",
		"DELETE /ai/inbox/snooze/:id",
		"DELETE /ai/inbox/snooze",
		"POST /ai/ask/threads/:id/cancel",
	];
	const APPROVAL_ROUTES = [
		["GET", "/sessions/s1/approvals"],
		["GET", "/sessions/s1/approvals/a1"],
		["POST", "/sessions/s1/approvals/a1/decision"],
	] as const;

	test("respond's reads and writes are exactly the recorded base sets, and no approval route is in any grant", () => {
		expect(BASE_RESPOND_READS.length).toBeGreaterThanOrEqual(22);
		expect(BASE_RESPOND_WRITES).toContain("POST /sessions/:sessionId/acknowledge");
		expect([...SCOPE_GRANTS.respond.reads].sort()).toEqual([...BASE_RESPOND_READS].sort());
		expect([...SCOPE_GRANTS.respond.writes].sort()).toEqual([...BASE_RESPOND_WRITES].sort());
		for (const scope of [SCOPE_OBSERVE, SCOPE_INGEST, SCOPE_RESPOND] as const) {
			for (const [method, path] of APPROVAL_ROUTES) {
				expect({ scope, method, path, allowed: scopeGrantAllows(scope, method, path) }).toEqual({
					scope,
					method,
					path,
					allowed: false,
				});
			}
		}
	});

	test("the reads are manage-only and the decision is owner-checked", async () => {
		const { OWNER_CHECKED_ROUTES } = await import("./route-scope-policy.js");
		expect(INTENTIONALLY_MANAGE_ONLY.has("/sessions/:sessionId/approvals")).toBe(true);
		expect(INTENTIONALLY_MANAGE_ONLY.has("/sessions/:sessionId/approvals/:approvalId")).toBe(true);
		expect(
			OWNER_CHECKED_ROUTES.has("POST /sessions/:sessionId/approvals/:approvalId/decision"),
		).toBe(true);
		expect(classifyRoute("GET", "/sessions/s1/approvals")).toBe(SCOPE_MANAGE);
		expect(classifyRoute("GET", "/sessions/s1/approvals/a1")).toBe(SCOPE_MANAGE);
	});

	test("an observe, ingest and respond key are each refused on all three routes (real requests, both mounts)", async () => {
		const keys = [
			(await createApiKey("noappr-observe", [SCOPE_OBSERVE])).key,
			(await createApiKey("noappr-ingest", [SCOPE_INGEST])).key,
			(await createApiKey("noappr-respond", [SCOPE_RESPOND])).key,
		];
		for (const mount of ["/api/v1", "/app-api/v1"]) {
			for (const key of keys) {
				for (const [method, path] of APPROVAL_ROUTES) {
					const res = await app.request(`${mount}${path}`, {
						method,
						headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
						body: method === "POST" ? JSON.stringify({ decision: "decline" }) : undefined,
					});
					expect({ mount, method, path, status: res.status }).toEqual({
						mount,
						method,
						path,
						status: 403,
					});
					expect(await res.json()).toEqual({ error: "insufficient_scope", required: "manage" });
				}
			}
		}
	});
});
