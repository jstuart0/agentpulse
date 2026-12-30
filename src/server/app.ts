/**
 * Side-effect-free Hono application factory.
 *
 * This module exports a fully-configured Hono `app` with all routers mounted
 * and global middleware registered. It has NO side effects:
 *
 *   - Does NOT call Bun.serve
 *   - Does NOT call getDb() at import time
 *   - Does NOT start telemetry, transcripts, watchers, or any background jobs
 *   - Does NOT bind a port or open the DB
 *
 * All side-effecting boot steps live in index.ts, which imports this module
 * and then calls initializeDatabase(), starts services, and binds a port.
 *
 * Keeping app.ts pure enables:
 *   - Import-time route introspection (app.routes) without opening SQLite
 *   - Isolated integration tests that mount the app against an in-process server
 *   - A clean path for the Postgres backend epic (async adapter construction
 *     requires an explicit init call, not import-time side effects)
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { logger } from "hono/logger";
import { bridgeForwardauthSession } from "./auth/forwardauth-bridge.js";
import { requireAuth } from "./auth/middleware.js";
import { authOffRequestGate } from "./auth/request-origin.js";
import { requireOperatorScope, requireRolePolicy } from "./auth/route-scope-policy.js";
import { config } from "./config.js";
import { securityHeaders } from "./middleware/security-headers.js";
import { aiAnalysisRouter } from "./routes/ai-analysis.js";
import aiInboxRouter from "./routes/ai-inbox.js";
import aiIntelligenceRouter from "./routes/ai-intelligence.js";
import aiProvidersRouter from "./routes/ai-providers.js";
import aiSessionSummaryRouter from "./routes/ai-session-summary.js";
import aiStatusRouter from "./routes/ai-status.js";
import aiWatcherRouter from "./routes/ai-watcher.js";
import { aiWorklogRouter } from "./routes/ai-worklog.js";
import { analysisConsentRouter } from "./routes/analysis-consent.js";
import { askRouter } from "./routes/ask.js";
import { authRouter } from "./routes/auth.js";
import { capabilitiesRouter } from "./routes/capabilities.js";
import {
	channelsRouter,
	discordInteractionsRouter,
	telegramWebhookRouter,
} from "./routes/channels.js";
import { codexApprovalsRouter } from "./routes/codex-approvals.js";
import { cspReportRouter } from "./routes/csp-report.js";
import { devicesRouter } from "./routes/devices.js";
import { forkToolCallsRouter } from "./routes/fork-tool-calls.js";
import { health } from "./routes/health.js";
import { ingest } from "./routes/ingest.js";
import { instanceRouter } from "./routes/instance.js";
import { internalRouter } from "./routes/internal.js";
import { labsRouter } from "./routes/labs.js";
import { launchesRouter } from "./routes/launches.js";
import { pairRouter, pairingCodesRouter } from "./routes/pairing.js";
import { projectsRouter } from "./routes/projects.js";
import { searchRouter } from "./routes/search.js";
import { sessionsRouter } from "./routes/sessions.js";
import { settingsRouter } from "./routes/settings.js";
import { setup as setupRoute } from "./routes/setup.js";
import { supervisorsAdminRouter, supervisorsAgentRouter } from "./routes/supervisors.js";
import { templatesRouter } from "./routes/templates.js";
import { uiLayoutRouter } from "./routes/ui-layout.js";
import { updateRouter } from "./routes/update.js";
import { usersRouter } from "./routes/users.js";

export const app = new Hono();

// Global middleware
app.use("*", logger());
// Security headers on every response (S-H3). Applied globally so both API
// and static-file responses carry the headers. HSTS is harmless on HTTP
// (ignored by browsers) and covers the production TLS deployment.
app.use("*", securityHeaders());
// AGEN-92: with authentication off, refuse a Host that couldn't be an address
// the user opened (DNS rebinding) and a browser request marked cross-site,
// before any router runs, on every /api and /app-api path (unmatched ones
// included). Mounted first so the bridge below never sees such a request.
// auth-off-gate.test.ts walks every route to hold this. The WebSocket upgrade
// never reaches the app: server-fetch.ts sends it to ws/ws-auth.ts, which
// applies the same Host and Origin rules.
app.use("/api/*", authOffRequestGate());
app.use("/app-api/*", authOffRequestGate());
// SSO session bridge — fires on every request, mints an ap_session cookie for
// forwardauth-identified requests so /auth/me and WS resolve SSO identity via
// the cookie step (Phase 4 / Decision 2). Must be BEFORE api.route() and the
// SPA catch-all so the Set-Cookie rides the document response (M-1).
app.use("*", bridgeForwardauthSession());

// API routes
const api = new Hono();
api.route("/v1", health);
api.route("/v1", ingest);
// Role policy (always-admin routes in both modes, team-admin routes in team
// mode). Registered after health and ingest, whose handlers answer before it
// is reached (hook ingest is never behind it), and before every router below:
// it authenticates the request itself, so the identity is judged first and
// each router's own requireAuth finds it already resolved.
api.use("/v1/*", requireRolePolicy());
api.route("/v1", sessionsRouter);
api.route("/v1", settingsRouter);
api.route("/v1", instanceRouter);
api.route("/v1", usersRouter);
api.route("/v1", templatesRouter);
api.route("/v1", projectsRouter);
// Management endpoints — forwardauth-gated via /api/v1/admin/* which is NOT
// in the IngressRoute exemption list and falls through to the catch-all rule.
api.route("/v1/admin", supervisorsAdminRouter);
api.route("/v1", launchesRouter);
// AI control-plane: split from the monolithic ai.ts into 5 domain routers.
// A single requireAuth() gate wraps all AI sub-routers so the route snapshot
// (app.routes) shows one ALL /* entry for the AI domain — matching the
// pre-split shape where aiRouter had a single use("*", requireAuth()).
const aiRouter = new Hono();
aiRouter.use("*", requireAuth());
// All AI control-plane routes are operator-only; ingest-scoped api_keys must
// not reach proposals, watcher config, or any other AI surface (C-1, C-2).
// requireOperatorScope() additionally recognizes observe-scoped keys on the
// read-only AI routes in OBSERVE_READ_PATHS (get_digest, intelligence,
// spend, status, diagnostics); everything else here stays manage-only.
aiRouter.use("*", requireOperatorScope());
aiRouter.route("/", aiStatusRouter);
aiRouter.route("/", aiProvidersRouter);
aiRouter.route("/", aiWatcherRouter);
aiRouter.route("/", aiInboxRouter);
aiRouter.route("/", aiIntelligenceRouter);
aiRouter.route("/", aiSessionSummaryRouter);
aiRouter.route("/", aiAnalysisRouter);
aiRouter.route("/", aiWorklogRouter);
api.route("/v1", aiRouter);
api.route("/v1", askRouter);
api.route("/v1", searchRouter);
api.route("/v1", labsRouter);
api.route("/v1", capabilitiesRouter);
api.route("/v1", updateRouter);
api.route("/v1", uiLayoutRouter);
api.route("/v1", pairingCodesRouter);
api.route("/v1", devicesRouter);
api.route("/v1", codexApprovalsRouter);
api.route("/v1", forkToolCallsRouter);
api.route("/v1", analysisConsentRouter);
api.route("/v1", channelsRouter);

// Public Telegram webhook lives OUTSIDE the `api` bundle. Other routers
// in that bundle register `.use("*", requireAuth())`, and Hono merges
// those wildcard middlewares across the whole parent router — which
// means anything inside `api` can get shadowed by their auth guard.
// Mounting the webhook on the root app sidesteps that entirely.
app.route("/api/v1", discordInteractionsRouter);
app.route("/app-api/v1", discordInteractionsRouter);
app.route("/api/v1", telegramWebhookRouter);
app.route("/app-api/v1", telegramWebhookRouter);

// Pairing redemption: the code is the credential, so /pair is reachable with
// no session. Root-mounted for the same wildcard-merge reason as the Telegram
// webhook; the edge exemption is in deploy/k8s/07-ingressroute.yaml.
app.route("/api/v1", pairRouter);
app.route("/app-api/v1", pairRouter);

// Auth router — lives OUTSIDE the `api` bundle for the same Hono
// wildcard-merge reason as telegramWebhookRouter and cspReportRouter.
// /auth/me, /auth/login, /auth/logout, /auth/signup must be reachable
// WITHOUT a session (the login page consumes them). The route handlers
// themselves apply requireAuth() per-route where needed (e.g.
// /auth/change-password); mounting the whole router on the root app
// prevents sibling routers' .use("*", requireAuth()) wildcards from
// 401'ing the public auth introspection endpoints.
app.route("/api/v1", authRouter);
app.route("/app-api/v1", authRouter);

// CSP report endpoint — unauthenticated by design (browsers send these
// without credentials). Mount on root app to bypass the api bundle's
// auth middleware. (S-H3)
app.route("/api/v1", cspReportRouter);

// Internal lifecycle endpoint — loopback-only, no auth key required.
// Must NOT be exposed via Traefik IngressRoute (enforced in P10).
// Mounted on root app to bypass the api bundle's auth middleware entirely.
app.route("/api/v1/internal", internalRouter);

// Supervisor agent router — root-mounted for the same Hono wildcard-merge
// reason as telegramWebhookRouter/authRouter/cspReportRouter above (AGEN-17).
// It used to live inside the `api` bundle, after sessionsRouter/settingsRouter/
// templatesRouter/projectsRouter (each `.use("*", requireAuth())` +
// `.use("*", requireOperatorScope())`); Hono merges those wildcards across
// the whole parent router, so any later-registered handler in the bundle —
// including every agent route — was reachable only with an operator
// "manage"-scoped Bearer, which is not what a remote supervisor process
// carries. Every agent handler still carries its own auth
// (requireSupervisorAuth(), or register's in-handler credential/enrollment
// check); session ownership on top of that is enforced in
// session-ownership.ts (Phases 1-2). app.public-surface.test.ts is the
// regression guard: it fails if this mount is ever moved back into the
// bundle, or if a duplicate in-bundle mount is added alongside this one.
app.route("/api/v1", supervisorsAgentRouter);
app.route("/app-api/v1", supervisorsAgentRouter);

app.route("/api", api);
app.route("/app-api", api);

// Setup script endpoint (outside /api so it's at /setup.sh)
app.route("/", setupRoute);

// Serve static frontend in production
if (config.isProduction) {
	const staticDir = join(import.meta.dir, "../../dist/web");

	const MIME_TYPES: Record<string, string> = {
		".html": "text/html; charset=utf-8",
		".js": "application/javascript; charset=utf-8",
		".css": "text/css; charset=utf-8",
		".json": "application/json",
		".svg": "image/svg+xml",
		".png": "image/png",
		".ico": "image/x-icon",
		".woff": "font/woff",
		".woff2": "font/woff2",
	};

	function getMimeType(path: string): string {
		const ext = path.slice(path.lastIndexOf("."));
		return MIME_TYPES[ext] || "application/octet-stream";
	}

	if (existsSync(staticDir)) {
		app.get("*", async (c) => {
			const reqPath = c.req.path === "/" ? "/index.html" : c.req.path;
			const filePath = join(staticDir, reqPath);
			const file = Bun.file(filePath);
			if (await file.exists()) {
				return new Response(file, {
					headers: { "Content-Type": getMimeType(filePath) },
				});
			}
			// SPA fallback - serve index.html for client-side routing
			return new Response(Bun.file(join(staticDir, "index.html")), {
				headers: { "Content-Type": "text/html; charset=utf-8" },
			});
		});
	}
}
