/**
 * The analysis report and work-log requests (AGEN-165, AGEN-166). Kept out of `api.ts` so the always-loaded bundle
 * carries none of them: only the Analysis page and the consent switch use them, and both load on demand.
 */
import type {
	AnalysisCandidateSession,
	AnalysisPreview,
	AnalysisRunListEntry,
	AnalysisRunResponse,
} from "../../shared/analysis-report.js";
import type {
	WorklogDayView,
	WorklogDaysResponse,
	WorklogSettings,
	WorklogSettingsInput,
	WorklogVersionView,
	WorklogWriteView,
} from "../../shared/analysis-worklog.js";
import { request } from "./api.js";

export const analysisApi = {
	getAnalysisCandidates: () =>
		request<{ sessions: AnalysisCandidateSession[] }>("/ai/analysis/sessions"),
	previewAnalysis: (body: { sessionIds: string[]; from: string; to: string }) =>
		request<AnalysisPreview>("/ai/analysis/preview", {
			method: "POST",
			body: JSON.stringify(body),
		}),
	createAnalysisRun: (body: { sessionIds: string[]; from: string; to: string }) =>
		request<{ id: string; status: "queued" }>("/ai/analysis/runs", {
			method: "POST",
			body: JSON.stringify(body),
		}),
	listAnalysisRuns: () => request<{ runs: AnalysisRunListEntry[] }>("/ai/analysis/runs"),
	getAnalysisRun: (runId: string) =>
		request<AnalysisRunResponse>(`/ai/analysis/runs/${encodeURIComponent(runId)}`),
	getWorklogSettings: () => request<WorklogSettings>("/ai/worklog/settings"),
	saveWorklogSettings: (body: WorklogSettingsInput) =>
		request<WorklogSettings>("/ai/worklog/settings", {
			method: "PUT",
			body: JSON.stringify(body),
		}),
	getWorklogDays: () => request<WorklogDaysResponse>("/ai/worklog/days"),
	getWorklogDay: (date: string) =>
		request<WorklogDayView>(`/ai/worklog/days/${encodeURIComponent(date)}`),
	getWorklogVersion: (date: string, runId: string, editId: string | null) =>
		request<WorklogVersionView>(
			`/ai/worklog/days/${encodeURIComponent(date)}/versions/${encodeURIComponent(runId)}${
				editId === null ? "" : `?edit=${encodeURIComponent(editId)}`
			}`,
		),
	saveWorklogEdit: (
		date: string,
		body: { runId: string; baseToken: string | null; text: string },
	) =>
		request<WorklogWriteView>(`/ai/worklog/days/${encodeURIComponent(date)}/edits`, {
			method: "POST",
			body: JSON.stringify(body),
		}),
	chooseWorklogVersion: (
		date: string,
		body: { runId: string; editId: string | null; baseToken: string | null },
	) =>
		request<WorklogWriteView>(`/ai/worklog/days/${encodeURIComponent(date)}/standing`, {
			method: "PUT",
			body: JSON.stringify(body),
		}),
	deleteWorklogEdit: (date: string, editId: string, baseToken: string | null) =>
		request<WorklogWriteView>(
			`/ai/worklog/days/${encodeURIComponent(date)}/edits/${encodeURIComponent(
				editId,
			)}?baseToken=${encodeURIComponent(baseToken ?? "none")}`,
			{ method: "DELETE" },
		),
	generateWorklogDay: (date: string) =>
		request<{ id: string; status: "queued" } | { noSessions: true }>(
			`/ai/worklog/days/${encodeURIComponent(date)}/generate`,
			{ method: "POST", body: "{}" },
		),
	cancelAnalysisRun: (runId: string) =>
		request<AnalysisRunResponse>(`/ai/analysis/runs/${encodeURIComponent(runId)}/cancel`, {
			method: "POST",
			body: "{}",
		}),
};
