import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { ProjectFilterChip } from "../components/ProjectFilterChip.js";
import { useProjectFilter } from "../hooks/useProjectFilter.js";
import {
	PROJECT_FILTER_COUNTS_NOTE,
	parseProjectParam,
	projectFilterPath,
	withoutProjectParam,
} from "./project-filter.js";

function Probe() {
	const { projectId } = useProjectFilter();
	return <p data-id={projectId ?? "none"}>{projectId ?? "none"}</p>;
}
const at = (url: string) =>
	renderToStaticMarkup(
		<MemoryRouter initialEntries={[url]}>
			<Probe />
		</MemoryRouter>,
	);

describe("the project filter in the URL", () => {
	test("the link the tree builds is read back as the same project", () => {
		const path = projectFilterPath("2f9c-ab_1");
		expect(path).toBe("/?project=2f9c-ab_1");
		expect(at(path)).toContain('data-id="2f9c-ab_1"');
		expect(at("/")).toContain('data-id="none"');
	});

	test("an id that is not one the server issues is no filter", () => {
		expect(parseProjectParam("x y")).toBeNull();
		expect(parseProjectParam("<b>")).toBeNull();
		expect(parseProjectParam("a".repeat(65))).toBeNull();
		expect(parseProjectParam("")).toBeNull();
		expect(parseProjectParam(null)).toBeNull();
		expect(at("/?project=%3Cb%3E")).toContain('data-id="none"');
	});

	test("Clear removes the project and keeps every other parameter", () => {
		const next = withoutProjectParam(new URLSearchParams("project=abc&tab=all"));
		expect(next.toString()).toBe("tab=all");
		expect(parseProjectParam(next.get("project"))).toBeNull();
	});
});

describe("the chip", () => {
	test("names the project, offers Clear, and says the counts are every project's", () => {
		const out = renderToStaticMarkup(<ProjectFilterChip name="Alpha" onClear={() => {}} />);
		expect(out).toContain("Project: Alpha");
		expect(out).toContain("Clear");
		expect(out).toContain('aria-label="Clear the project filter (Alpha)"');
		expect(out).toContain(PROJECT_FILTER_COUNTS_NOTE);
		expect(out).toContain("min-h-11");
	});

	test("before the project list has loaded it still says what is filtered", () => {
		const out = renderToStaticMarkup(<ProjectFilterChip name={null} onClear={() => {}} />);
		expect(out).toContain("Project: this project");
	});
});
