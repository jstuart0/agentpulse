import type { DiffLine } from "../../../shared/line-diff.js";
import { visibleText } from "../../lib/visible-text.js";

/** Said wherever a diff is every old line removed and every new line added. */
export const TOO_DIFFERENT = "Too different to compare line by line";

/** A longer line is cut on screen. */
export const MAX_LINE_CHARS = 2_000;

const SIGN = { add: "+", remove: "-", context: " " } as const;
const SPOKEN = { add: "Added", remove: "Removed", context: null } as const;
const TONE = {
	add: "text-emerald-700 dark:text-emerald-400",
	remove: "text-red-700 dark:text-red-400",
	context: "text-muted-foreground",
} as const;

/**
 * True when line endings would make the diff misleading: one side mixes them, or a removed and an added
 * line differ only by a carriage return. A side's last line may simply have no ending, so it is not judged.
 */
export function lineEndingsDiffer(lines: readonly DiffLine[]): boolean {
	const endings = new Set<boolean>();
	for (const side of ["add", "remove"] as const) {
		const own = lines.filter((l) => l.kind === side || l.kind === "context");
		for (let i = 0; i < own.length - 1; i++) endings.add((own[i] as DiffLine).text.endsWith("\r"));
	}
	if (endings.size > 1) return true;
	const bare = (text: string) => (text.endsWith("\r") ? text.slice(0, -1) : text);
	const removed = new Map<string, string>();
	for (const line of lines) if (line.kind === "remove") removed.set(bare(line.text), line.text);
	return lines.some((line) => {
		if (line.kind !== "add") return false;
		const other = removed.get(bare(line.text));
		return other !== undefined && other !== line.text;
	});
}

function cutLine(text: string): { shown: string; cut: boolean } {
	if (text.length <= MAX_LINE_CHARS) return { shown: text, cut: false };
	// Never between the two halves of a surrogate pair.
	const last = text.charCodeAt(MAX_LINE_CHARS - 1);
	const end = last >= 0xd800 && last <= 0xdbff ? MAX_LINE_CHARS - 1 : MAX_LINE_CHARS;
	return { shown: text.slice(0, end), cut: true };
}

/** The first `limit` lines of a diff. The caller owns showing more. */
export function DiffLines({ lines, limit }: { lines: readonly DiffLine[]; limit: number }) {
	return (
		<div>
			{lineEndingsDiffer(lines) && (
				<div className="text-muted-foreground italic">Line endings differ</div>
			)}
			{lines.slice(0, limit).map((line, index) => {
				const { shown, cut } = cutLine(line.text);
				const spoken = lines[index - 1]?.kind === line.kind ? null : SPOKEN[line.kind];
				return (
					<div
						// biome-ignore lint/suspicious/noArrayIndexKey: the lines of one diff never reorder
						key={index}
						data-diff-line
						className={`grid grid-cols-[1rem_minmax(0,1fr)] ${TONE[line.kind]}`}
					>
						<span className="text-center select-none" aria-hidden="true">
							{SIGN[line.kind]}
						</span>
						<span className="whitespace-pre-wrap break-all">
							{spoken && <span className="sr-only">{spoken} </span>}
							{visibleText(shown)}
							{cut && (
								<span className="block text-muted-foreground italic">(line cut for display)</span>
							)}
						</span>
					</div>
				);
			})}
		</div>
	);
}
