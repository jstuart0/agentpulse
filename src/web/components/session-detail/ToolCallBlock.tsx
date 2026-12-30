import { useMemo, useState } from "react";
import { ONLY_FINAL_BREAK, lineDiff, onlyFinalBreakDiffers } from "../../../shared/line-diff.js";
import type { SessionEvent } from "../../../shared/types.js";
import { TOOL_FAILED_EVENT } from "../../lib/failure-signal.js";
import { DiffLines, TOO_DIFFERENT } from "./DiffLines.js";

const MAX_INLINE_LINES = 20;
const MAX_INLINE_CHARS = 1200;

function asRecord(value: unknown): Record<string, unknown> | null {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return null;
}

function asString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function truncatePath(path: string): string {
	if (path.length <= 60) return path;
	return `…${path.slice(-57)}`;
}

function summarizeInput(toolName: string, input: Record<string, unknown> | null): string {
	if (!input) return "";
	const filePath = asString(input.file_path);
	switch (toolName) {
		case "Edit":
		case "MultiEdit":
		case "Write":
		case "NotebookEdit":
			return filePath ? truncatePath(filePath) : "";
		case "Read":
			if (filePath) {
				const offset = typeof input.offset === "number" ? input.offset : undefined;
				const limit = typeof input.limit === "number" ? input.limit : undefined;
				if (offset !== undefined || limit !== undefined) {
					return `${truncatePath(filePath)}${offset !== undefined ? `:${offset}` : ""}${limit !== undefined ? `+${limit}` : ""}`;
				}
				return truncatePath(filePath);
			}
			return "";
		case "Bash": {
			const command = asString(input.command) ?? "";
			const firstLine = command.split("\n")[0] ?? "";
			return firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine;
		}
		case "Grep":
			return asString(input.pattern) ?? "";
		case "Glob":
			return asString(input.pattern) ?? "";
		case "Task": {
			const description = asString(input.description);
			const subagent = asString(input.subagent_type);
			if (description && subagent) return `${subagent}: ${description}`;
			return description ?? subagent ?? "";
		}
		case "TodoWrite": {
			const todos = Array.isArray(input.todos) ? input.todos : null;
			return todos ? `${todos.length} todo${todos.length === 1 ? "" : "s"}` : "";
		}
		case "WebFetch":
		case "WebSearch":
			return asString(input.url) ?? asString(input.query) ?? "";
		default:
			return "";
	}
}

function headerLabel(toolName: string): string {
	if (
		toolName === "Edit" ||
		toolName === "MultiEdit" ||
		toolName === "Write" ||
		toolName === "NotebookEdit"
	) {
		return "Update";
	}
	return toolName;
}

/** Past this many characters of old and new text together, the diff isn't worked out in the page. */
export const MAX_DIFF_INPUT_CHARS = 256 * 1024;

function DiffView({ oldStr, newStr }: { oldStr: string; newStr: string }) {
	const [expanded, setExpanded] = useState(false);
	const diff = useMemo(
		() => (oldStr.length + newStr.length > MAX_DIFF_INPUT_CHARS ? null : lineDiff(oldStr, newStr)),
		[oldStr, newStr],
	);
	if (!diff) {
		return (
			<div className="font-mono text-[12px] leading-5 text-muted-foreground">
				<span className="mr-1">⎿</span>
				Too large to compare here
			</div>
		);
	}
	const { added, removed, lines, exact } = diff;
	const finalBreakOnly = onlyFinalBreakDiffers(oldStr, newStr);
	const shouldCollapse = !expanded && lines.length > MAX_INLINE_LINES;
	const counted = [
		added > 0 ? `Added ${added} line${added === 1 ? "" : "s"}` : null,
		removed > 0 ? `Removed ${removed} line${removed === 1 ? "" : "s"}` : null,
	]
		.filter(Boolean)
		.join(", ");
	// Past the diff's limits the counts are every old line and every new one, not what changed.
	const summary = !exact
		? `about +${added} \u2212${removed}`
		: finalBreakOnly
			? ONLY_FINAL_BREAK
			: counted || "No changes";

	return (
		<div className="font-mono text-[12px] leading-5">
			<div className="text-muted-foreground">
				<span className="mr-1">⎿</span>
				{summary}
			</div>
			{!exact && <div className="pl-4 text-muted-foreground italic">{TOO_DIFFERENT}</div>}
			<div className="mt-1 pl-4 border-l border-border/50">
				<DiffLines lines={lines} limit={expanded ? lines.length : MAX_INLINE_LINES} />
				{shouldCollapse && (
					<button
						type="button"
						onClick={() => setExpanded(true)}
						className="text-xs text-primary hover:underline mt-1"
					>
						Show {lines.length - MAX_INLINE_LINES} more line
						{lines.length - MAX_INLINE_LINES === 1 ? "" : "s"}
					</button>
				)}
			</div>
		</div>
	);
}

function ResponseBody({ text }: { text: string }) {
	const [expanded, setExpanded] = useState(false);
	const trimmed = text.replace(/\s+$/, "");
	if (!trimmed) return null;
	const tooLong =
		!expanded &&
		(trimmed.length > MAX_INLINE_CHARS || trimmed.split("\n").length > MAX_INLINE_LINES);
	const display = tooLong
		? trimmed.split("\n").slice(0, MAX_INLINE_LINES).join("\n").slice(0, MAX_INLINE_CHARS)
		: trimmed;
	return (
		<div className="font-mono text-[12px] leading-5 text-muted-foreground pl-4 border-l border-border/50">
			<pre className="whitespace-pre-wrap break-all m-0 text-muted-foreground">{display}</pre>
			{tooLong && (
				<button
					type="button"
					onClick={() => setExpanded(true)}
					className="text-xs text-primary hover:underline mt-1"
				>
					Show full output ({trimmed.length.toLocaleString()} chars)
				</button>
			)}
		</div>
	);
}

function flattenResponse(response: unknown): string {
	if (response == null) return "";
	if (typeof response === "string") return response;
	const rec = asRecord(response);
	if (rec) {
		const text =
			asString(rec.text) ?? asString(rec.content) ?? asString(rec.output) ?? asString(rec.stdout);
		if (text) return text;
		try {
			return JSON.stringify(response, null, 2);
		} catch {
			return String(response);
		}
	}
	if (Array.isArray(response)) {
		return response
			.map((item) => {
				const rec = asRecord(item);
				if (rec) return asString(rec.text) ?? JSON.stringify(item);
				return typeof item === "string" ? item : JSON.stringify(item);
			})
			.join("\n");
	}
	return String(response);
}

export function ToolCallBlock({ event }: { event: SessionEvent }) {
	const toolName = event.toolName ?? "Tool";
	const input = asRecord(event.toolInput);
	const summary = summarizeInput(toolName, input);
	const label = headerLabel(toolName);

	const isEdit = toolName === "Edit" || toolName === "MultiEdit";
	const isWrite = toolName === "Write";
	const oldStr = input ? asString(input.old_string) : null;
	const newStr = input ? asString(input.new_string) : null;
	const writeContent = input ? asString(input.content) : null;
	const bashCommand = toolName === "Bash" ? (input ? asString(input.command) : null) : null;
	const responseText = flattenResponse(event.toolResponse);
	const failed = event.eventType === TOOL_FAILED_EVENT;

	return (
		<div className="text-sm">
			<div className="flex items-baseline gap-2 font-mono text-[13px]">
				<span
					aria-hidden="true"
					className={
						failed ? "text-red-600 select-none dark:text-red-400" : "text-primary select-none"
					}
				>
					{failed ? "✕" : "⏺"}
				</span>
				<span>
					<span className="text-foreground">{label}</span>
					{summary ? <span className="text-muted-foreground">({summary})</span> : null}
					{failed ? (
						<span className="ml-2 text-[11px] font-medium text-red-700 dark:text-red-300">
							failed
						</span>
					) : null}
				</span>
			</div>
			<div className="mt-1 ml-4">
				{isEdit && oldStr !== null && newStr !== null ? (
					<DiffView oldStr={oldStr} newStr={newStr} />
				) : isWrite && writeContent !== null ? (
					<DiffView oldStr="" newStr={writeContent} />
				) : bashCommand ? (
					<div className="font-mono text-[12px] leading-5 pl-4 border-l border-border/50">
						<div className="text-muted-foreground">
							<span className="mr-1">⎿</span>
							<span className="text-foreground">$ </span>
							<span className="whitespace-pre-wrap break-all">{bashCommand}</span>
						</div>
						{responseText ? (
							<pre className="whitespace-pre-wrap break-all m-0 mt-0.5 text-muted-foreground">
								{responseText.length > MAX_INLINE_CHARS
									? `${responseText.slice(0, MAX_INLINE_CHARS)}…`
									: responseText}
							</pre>
						) : null}
					</div>
				) : responseText ? (
					<ResponseBody text={responseText} />
				) : null}
			</div>
		</div>
	);
}
