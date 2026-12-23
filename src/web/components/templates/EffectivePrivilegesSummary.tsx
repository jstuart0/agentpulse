import type { EffectivePrivileges } from "../../../shared/launch-privileges.js";
import type { PrivilegeLines } from "../../../shared/quick-launch.js";

/**
 * What the server says the agent will run with: its `effective` words, a tag when the setting is permissive
 * or comes from the host's own configuration, what "default" means for this agent, and what "enforced"
 * covers. With `lines` (the New session dialog's plain-language wording) those come first.
 */
export function EffectivePrivilegesSummary({
	effective,
	lines,
	heading = "What will run",
}: {
	effective: EffectivePrivileges;
	lines?: PrivilegeLines | null;
	heading?: string;
}) {
	const { approvalPolicy: approval, sandboxMode: sandbox } = effective;
	return (
		<div className="rounded-md border border-border bg-background/60 p-3 text-xs space-y-1">
			<div className="uppercase tracking-wide text-muted-foreground">{heading}</div>
			{lines && (
				<>
					<div className="text-foreground font-medium">{lines.approval}</div>
					{lines.sandbox && <div className="text-foreground">{lines.sandbox}</div>}
				</>
			)}
			<div className="text-foreground">
				Approval: {approval.effective}
				{approval.permissive ? " (permissive)" : ""}
				{approval.hostDependent ? " (depends on the host's settings)" : ""}
			</div>
			<div className="text-foreground">
				Sandbox: {sandbox.effective}
				{sandbox.permissive ? " (permissive)" : ""}
				{sandbox.hostDependent ? " (depends on the host's settings)" : ""}
			</div>
			<div className="text-muted-foreground">{effective.defaultMeaning}</div>
			<div className="text-muted-foreground">{effective.enforcementScope}</div>
		</div>
	);
}
