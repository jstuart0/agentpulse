/** The dashboard's project filter lives in the URL (`/?project=<id>`), so a link to it works and Clear is a plain removal. */
export const PROJECT_PARAM = "project";

/** A project id as the server issues them; anything else in the URL is no filter. */
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function parseProjectParam(raw: string | null): string | null {
	return raw !== null && PROJECT_ID.test(raw) ? raw : null;
}

export function projectFilterPath(projectId: string): string {
	return `/?${PROJECT_PARAM}=${encodeURIComponent(projectId)}`;
}

/** The query string without the project filter (and with every other parameter as it was). */
export function withoutProjectParam(params: URLSearchParams): URLSearchParams {
	const next = new URLSearchParams(params);
	next.delete(PROJECT_PARAM);
	return next;
}

export const PROJECT_FILTER_COUNTS_NOTE = "Status cards and counts cover every project.";
