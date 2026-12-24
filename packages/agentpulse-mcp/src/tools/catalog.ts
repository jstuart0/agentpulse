/**
 * Catalog/browse read tools (AGEN-12 Phase 3, D2): get_stats, search
 * (observe); list_projects, list_templates/get_template, list_launches/
 * get_launch (manage-only). list_projects moved here from the observe set
 * in the F23 reconcile (codex r2): mapProject() returns arbitrary
 * notes/metadata and a githubRepoUrl that can carry userinfo credentials —
 * the same DTO-leak class as the C1 launches/templates exclusion.
 *
 * AIMR-214 Phase A adds list_projects_summary back to the observe set: a
 * narrower sibling DTO (id/name/defaults + a redacted githubRepoUrl,
 * dropping notes/metadata/cwd) backed by GET /projects/summary — not a
 * reversal of the F23 reconcile above, which still governs list_projects.
 */
import { z } from "zod";
import { HOST_NAME, LAUNCHABLE_AGENT_TYPE_ENUM, NO_HOST, OWNER_SCOPE } from "../enums.js";
import { capList, capText } from "../output.js";
import { assertHostFilterEchoed, assertOwnerScopeEchoed, resolveHostFilter } from "../scopes.js";
import { registerReadTool } from "../server.js";
import type { ScopeFlags, ToolContext } from "../server.js";

export function registerCatalogTools(ctx: ToolContext, flags: ScopeFlags): void {
	if (flags.hasObserve) {
		registerReadTool(
			ctx,
			{
				name: "get_stats",
				description:
					"Dashboard KPI stats: active session count, sessions started today, sessions completed and failed today (by the day they ended), launches today, tool uses today, a breakdown by agent type, completed/archived counts and the waiting/working/idle/error counts. `owner` (me, a user id, unassigned, service, or all — the default) scopes every count to that owner's sessions. The server must confirm the scope it applied (`ownerScope` in the response); an older server ignores `owner`, so a response that doesn't confirm it is refused instead of returning everyone's counts. `host` (an exact machine name) or `no_host` (sessions with no machine) scopes every count to one machine, and combines with `owner`; the server must confirm it (`hostFilter`) or the response is refused. A machine name is self-declared, for display and filtering only.",
				inputSchema: { owner: OWNER_SCOPE.optional(), host: HOST_NAME, no_host: NO_HOST },
			},
			async (args, client) => {
				const host = resolveHostFilter(args);
				const stats = await client.getStats(
					args.owner || host ? { owner: args.owner, host } : undefined,
				);
				assertOwnerScopeEchoed(args.owner, stats.ownerScope);
				assertHostFilterEchoed(host, stats.hostFilter);
				return stats;
			},
		);

		registerReadTool(
			ctx,
			{
				name: "get_usage_summary",
				description:
					"Token usage and an ESTIMATED cost by model for the sessions whose usage changed in the last `days` (default 30, up to 90), for the same `owner` and machine (`host` or `no_host`) scopes as get_stats. Costs are estimates from published list prices, never a bill; a model with no published price counts tokens but no cost (`unpricedTokens`), and `costLowerBound` means some usage could only be priced in part. Only sessions the caller may read are counted. The server must confirm the owner and machine scope it applied or the response is refused. When `degraded` is true the totals are unavailable right now.",
				inputSchema: {
					owner: OWNER_SCOPE.optional(),
					host: HOST_NAME,
					no_host: NO_HOST,
					days: z.number().int().min(1).max(90).optional(),
				},
			},
			async (args, client) => {
				const host = resolveHostFilter(args);
				const usage = await client.getUsageAggregate({ owner: args.owner, host, days: args.days });
				assertOwnerScopeEchoed(args.owner, usage.ownerScope);
				assertHostFilterEchoed(host, usage.hostFilter);
				return usage.degraded
					? { ...usage, note: "Usage totals are unavailable right now; retry in a minute." }
					: usage;
			},
		);

		registerReadTool(
			ctx,
			{
				name: "search",
				description:
					"Full-text search across session metadata and event content (FTS5/ILIKE-backed).",
				inputSchema: {
					q: z.string().min(1),
					kinds: z.array(z.enum(["session", "event"])).optional(),
					limit: z.number().int().min(1).max(100).optional(),
					offset: z.number().int().min(0).optional(),
				},
			},
			async (args, client) => {
				const offset = args.offset ?? 0;
				const result = await client.search({
					q: args.q,
					kinds: args.kinds,
					limit: args.limit ?? 20,
					offset,
				});
				const hits = result.hits.map((h) => ({ ...h, snippet: capText(h.snippet) }));
				const capped = capList(hits, { offset });
				return {
					hits: capped.items,
					total: result.total,
					backend: result.backend,
					...(capped.hint ? { truncated: capped.hint } : {}),
				};
			},
		);

		registerReadTool(
			ctx,
			{
				name: "list_projects_summary",
				description:
					"The observe-safe project summary: id/name/defaults only, with githubRepoUrl reduced to origin+pathname (userinfo, query, and fragment stripped). Full project detail — arbitrary operator-set notes/metadata and the unredacted githubRepoUrl — remains available only via the manage-scoped list_projects tool.",
				inputSchema: {},
			},
			async (_args, client) => {
				const { projects } = await client.listProjectsSummary();
				const capped = capList(projects);
				return {
					projects: capped.items,
					total: projects.length,
					...(capped.hint ? { truncated: capped.hint } : {}),
				};
			},
		);
	}

	if (flags.hasManage) {
		registerReadTool(
			ctx,
			{
				name: "list_projects",
				description:
					"All configured AgentPulse projects. Manage-scoped (F23): project DTOs carry arbitrary operator-set `notes`/`metadata` and a `githubRepoUrl` that may embed userinfo credentials.",
				inputSchema: {},
			},
			async (_args, client) => {
				const { projects, total } = await client.listProjects();
				const capped = capList(projects);
				return {
					projects: capped.items,
					total,
					...(capped.hint ? { truncated: capped.hint } : {}),
				};
			},
		);

		registerReadTool(
			ctx,
			{
				name: "list_templates",
				description:
					"Session launch templates. Manage-scoped: template DTOs carry `env` (may include credentials).",
				inputSchema: { agent_type: LAUNCHABLE_AGENT_TYPE_ENUM.optional() },
			},
			async (args, client) => {
				const { templates, total } = await client.listTemplates({ agentType: args.agent_type });
				const capped = capList(templates);
				return {
					templates: capped.items,
					total,
					...(capped.hint ? { truncated: capped.hint } : {}),
				};
			},
		);

		registerReadTool(
			ctx,
			{
				name: "get_template",
				description:
					"Detail for one session launch template, including its resolved project. Manage-scoped: carries `env`.",
				inputSchema: { template_id: z.string() },
			},
			async (args, client) => client.getTemplate(args.template_id),
		);

		registerReadTool(
			ctx,
			{
				name: "list_launches",
				description:
					"Launch requests (queued/launching/running/completed/...). Manage-scoped: DTOs carry env/launchSpec/claimToken.",
				inputSchema: {},
			},
			async (_args, client) => {
				const { launches, total } = await client.listLaunches();
				const capped = capList(launches);
				return {
					launches: capped.items,
					total,
					...(capped.hint ? { truncated: capped.hint } : {}),
				};
			},
		);

		registerReadTool(
			ctx,
			{
				name: "get_launch",
				description:
					"Detail for one launch request, including the session it produced (if any). Manage-scoped: carries env/launchSpec/claimToken.",
				inputSchema: { launch_id: z.string() },
			},
			async (args, client) => client.getLaunch(args.launch_id),
		);
	}
}
