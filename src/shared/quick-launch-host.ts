/** The host facts the dashboard's first-run offer and the dialog's host choice both read. */
export interface LaunchHost {
	id: string;
	hostName: string;
	status: string;
	ownerUserId?: string | null;
}

export function isLiveHost(host: Pick<LaunchHost, "status">): boolean {
	return host.status === "connected";
}

/** True only when a host request succeeded and lists a live host. A failed request is no offer. */
export function firstRunLaunchOffer(
	result: { supervisors: readonly Pick<LaunchHost, "status">[] } | { error: unknown },
): boolean {
	if ("error" in result) return false;
	return result.supervisors.some(isLiveHost);
}
