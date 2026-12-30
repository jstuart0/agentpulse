import { useEffect, useState } from "react";

interface Entry {
	el: HTMLElement;
	label: string;
}

/** The page's section headings, in page order. Pure on the DOM it is handed, so it can be tested with a stub. */
export function sectionEntries(root: ParentNode): Entry[] {
	return Array.from(root.querySelectorAll<HTMLElement>("h2"))
		.map((el) => ({ el, label: (el.textContent ?? "").trim() }))
		.filter((entry) => entry.label !== "");
}

/** Moves to a section: scrolls it into view and puts focus on its heading, so a screen reader reads where it landed. */
export function goToSection(el: HTMLElement): void {
	if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
	el.scrollIntoView({ block: "start" });
	el.focus({ preventScroll: true });
}

/** Re-reads the headings when the page changes (sections load after their data), at most once a frame. */
function useEntries(): Entry[] {
	const [entries, setEntries] = useState<Entry[]>([]);
	useEffect(() => {
		const main = document.querySelector("main");
		if (!main) return;
		let frame = 0;
		const read = () => {
			frame = 0;
			const next = sectionEntries(main);
			setEntries((prev) =>
				prev.length === next.length &&
				prev.every((p, i) => p.el === next[i]?.el && p.label === next[i]?.label)
					? prev
					: next,
			);
		};
		read();
		const observer = new MutationObserver(() => {
			if (frame === 0) frame = requestAnimationFrame(read);
		});
		observer.observe(main, { childList: true, subtree: true, characterData: true });
		return () => {
			observer.disconnect();
			if (frame !== 0) cancelAnimationFrame(frame);
		};
	}, []);
	return entries;
}

/**
 * A short index of the Settings sections (UI usability audit M9). From the xl width it sits at the page's right edge;
 * below that it is a "Sections" button that opens the same list. Choosing one scrolls to the section and focuses its
 * heading. It reads the page's own headings, so a section added later is listed without a second list to keep.
 */
export function SettingsIndex() {
	const entries = useEntries();
	const [open, setOpen] = useState(false);
	if (entries.length < 2) return null;
	const list = (
		<ul className="space-y-0.5">
			{entries.map((entry) => (
				<li key={entry.label}>
					<button
						type="button"
						onClick={() => {
							goToSection(entry.el);
							setOpen(false);
						}}
						className="min-h-11 w-full rounded px-2 text-left text-sm text-muted-foreground hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:min-h-7 xl:text-xs"
					>
						{entry.label}
					</button>
				</li>
			))}
		</ul>
	);
	return (
		<>
			<nav
				aria-label="Settings sections"
				className="fixed right-8 top-28 hidden w-44 xl:block"
				data-testid="settings-index"
			>
				{list}
			</nav>
			<nav
				aria-label="Settings sections"
				className="sticky top-0 z-10 -mx-1 mb-4 bg-background/95 px-1 py-2 backdrop-blur xl:hidden"
			>
				<button
					type="button"
					aria-expanded={open}
					onClick={() => setOpen((v) => !v)}
					className="min-h-11 rounded-md border border-border px-3 text-sm text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					Sections
				</button>
				{open && <div className="mt-2 rounded-md border border-border p-1">{list}</div>}
			</nav>
		</>
	);
}
