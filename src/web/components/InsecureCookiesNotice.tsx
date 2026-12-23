import { ShieldAlert } from "lucide-react";
import { useCapabilities } from "../hooks/useServerFeatures.js";

/** The sentence shown while the server sends the sign-in cookie without Secure. Takes no viewer: everyone signed in sees the same. */
export function insecureCookiesNoticeText(
	caps: { auth?: { insecureCookies?: boolean } } | null,
): string | null {
	if (caps?.auth?.insecureCookies !== true) return null;
	return "This server sends the sign-in cookie over plain HTTP (AGENTPULSE_INSECURE_COOKIES). Use it only on a trusted network, or serve AgentPulse over HTTPS.";
}

/** A muted line under the Settings heading while AGENTPULSE_INSECURE_COOKIES is in effect. Words and an icon; not an alert. */
export function InsecureCookiesNotice() {
	const text = insecureCookiesNoticeText(useCapabilities());
	if (text === null) return null;
	return (
		<div className="mb-4 flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
			<ShieldAlert aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
			<span>{text}</span>
		</div>
	);
}
