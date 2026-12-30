import type { FileChangeDetail, FileChangeIndex } from "../../shared/file-changes.js";
import { request } from "./api.js";

/** File-change requests (AGEN-183), kept out of `api` so only the lazy Changes chunk carries them. */
export const fileChangesApi = {
	getIndex: (sessionId: string, beforeId?: number) =>
		request<FileChangeIndex>(
			`/sessions/${encodeURIComponent(sessionId)}/file-changes${beforeId === undefined ? "" : `?beforeId=${beforeId}`}`,
		),

	getDetail: (sessionId: string, ids: readonly number[]) =>
		request<FileChangeDetail>(
			`/sessions/${encodeURIComponent(sessionId)}/file-changes/detail?ids=${ids.join(",")}`,
		),
};

export type FileChangesApi = typeof fileChangesApi;
