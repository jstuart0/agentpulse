/**
 * AGEN-183: makes what would hide or reorder text on screen into a readable `[U+XXXX]` marker: control
 * characters other than tab, format and bidi characters, line and paragraph separators, spaces that are not
 * the ordinary one, and lone surrogates. A trailing carriage return is a line ending, so it is dropped.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\p{Cs}]/gu;

function marker(char: string): string {
	if (char === " " || char === "\t") return char;
	const code = char.codePointAt(0) as number;
	return `[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`;
}

export function visibleText(text: string): string {
	return (text.endsWith("\r") ? text.slice(0, -1) : text).replace(UNSEEN, marker);
}
