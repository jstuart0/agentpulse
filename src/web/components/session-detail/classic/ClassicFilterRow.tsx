import { FilterToggle, ModeButton } from "../SharedControls.js";
import type { TimelineMode } from "../TimelineView.js";

/**
 * Shared mode + filter row for both the mobile collapsed drawer and
 * the desktop inline toolbar.
 */
export function FilterRow(props: {
	mode: TimelineMode;
	onModeChange: (mode: TimelineMode) => void;
	showTools: boolean;
	onToggleTools: () => void;
	showNoisyTools: boolean;
	onToggleNoisyTools: () => void;
	showSystem: boolean;
	onToggleSystem: () => void;
	/** Set on a continued session: the Tools and Noisy toggles are off, and this says why. */
	toolsOffReason?: string | null;
}) {
	const {
		mode,
		onModeChange,
		showTools,
		onToggleTools,
		showNoisyTools,
		onToggleNoisyTools,
		showSystem,
		onToggleSystem,
		toolsOffReason = null,
	} = props;
	return (
		<>
			<ModeButton
				active={mode === "prompts"}
				label="Prompts"
				onClick={() => onModeChange("prompts")}
			/>
			<ModeButton
				active={mode === "conversation"}
				label="Conversation"
				onClick={() => onModeChange("conversation")}
			/>
			<ModeButton
				active={mode === "progress"}
				label="Progress"
				onClick={() => onModeChange("progress")}
			/>
			<ModeButton
				active={mode === "terminal"}
				label="Terminal"
				onClick={() => onModeChange("terminal")}
			/>
			<ModeButton active={mode === "debug"} label="Debug" onClick={() => onModeChange("debug")} />
			<FilterToggle
				active={showSystem}
				label="System"
				onClick={onToggleSystem}
				disabled={mode === "prompts" || mode === "conversation"}
			/>
			<FilterToggle
				active={showTools || mode === "debug" || mode === "terminal"}
				label="Tools"
				onClick={onToggleTools}
				disabled={toolsOffReason !== null}
				title={toolsOffReason ?? undefined}
			/>
			<FilterToggle
				active={showNoisyTools}
				label="Noisy"
				onClick={onToggleNoisyTools}
				disabled={
					toolsOffReason !== null || !(showTools || mode === "debug" || mode === "terminal")
				}
				title={toolsOffReason ?? undefined}
			/>
			{toolsOffReason ? (
				<span className="text-[10px] text-muted-foreground">{toolsOffReason}</span>
			) : null}
		</>
	);
}
