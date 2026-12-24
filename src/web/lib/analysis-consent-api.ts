import type { AnalysisConsentState } from "../../shared/analysis-report.js";
import { request } from "./api.js";

/** The two consent requests, apart from the page's: the switch on the session page loads only these. */
export const consentApi = {
	getAnalysisConsent: (sessionId: string) =>
		request<AnalysisConsentState>(`/sessions/${encodeURIComponent(sessionId)}/analysis-consent`),
	setAnalysisConsent: (sessionId: string, consented: boolean) =>
		request<AnalysisConsentState>(`/sessions/${encodeURIComponent(sessionId)}/analysis-consent`, {
			method: "PUT",
			body: JSON.stringify({ consented }),
		}),
};
