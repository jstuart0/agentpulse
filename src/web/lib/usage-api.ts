import type { SessionUsageDetail, UsageAggregate } from "../../shared/types.js";
import { request } from "./api.js";
import { type ScopedQuery, assertScopedQuery } from "./scoped-query.js";

/** Usage requests (AGEN-164), kept out of `api` so only the lazy usage chunks carry them. */
export const usageApi = {
	getSessionUsage: (sessionId: string, opts?: { background?: boolean }) =>
		request<SessionUsageDetail>(`/sessions/${sessionId}/usage`, undefined, opts),

	resetSessionUsage: (sessionId: string) =>
		request<{ ok: true }>(`/sessions/${sessionId}/usage`, { method: "DELETE" }),

	/** Lifetime usage of the sessions in the scope, by model. The caller checks the echoes. */
	getUsageAggregate: (query: ScopedQuery) => {
		assertScopedQuery(query);
		const params = new URLSearchParams();
		if (query.excludeScratch) params.set("excludeScratch", "true");
		if (query.owner) params.set("owner", query.owner);
		if (query.host) params.set("host", query.host);
		const qs = params.toString();
		return request<UsageAggregate>(`/sessions/usage${qs ? `?${qs}` : ""}`);
	},
};
