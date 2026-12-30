import { useEffect } from "react";
import { reportSessionListSwitch } from "../../../lib/layout-report.js";
import { useUserStore } from "../../../stores/user-store.js";
import { type SessionListArrangement, useListModeStore } from "./list-mode.js";

const OPTIONS: ReadonlyArray<{ value: SessionListArrangement; label: string }> = [
	{ value: "status", label: "By status" },
	{ value: "tree", label: "Project tree" },
];

/** Settings > Appearance, Current layout only: how the list beside session pages is arranged. */
export function SessionListModeToggle() {
	const viewer = useUserStore((s) => s.userId);
	const load = useListModeStore((s) => s.load);
	const arrangement = useListModeStore((s) => s.arrangement);
	const choose = useListModeStore((s) => s.choose);
	useEffect(() => load(viewer), [load, viewer]);
	return (
		<fieldset className="mt-4 m-0 border-0 p-0">
			<legend className="text-sm text-foreground">Session list</legend>
			<p className="mb-2 text-xs text-muted-foreground">
				How the list beside session pages is arranged: grouped by what needs you, or as projects you
				can open.
			</p>
			<div className="flex flex-wrap gap-2">
				{OPTIONS.map((option) => (
					<label
						key={option.value}
						className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm focus-within:ring-2 focus-within:ring-ring ${
							arrangement === option.value
								? "border-primary bg-primary/10 text-foreground"
								: "border-border text-muted-foreground hover:text-foreground"
						}`}
					>
						<input
							type="radio"
							name="session-list-arrangement"
							value={option.value}
							checked={arrangement === option.value}
							onChange={() => {
								choose(option.value);
								reportSessionListSwitch(option.value);
							}}
							className="sr-only"
						/>
						{option.label}
					</label>
				))}
			</div>
		</fieldset>
	);
}
