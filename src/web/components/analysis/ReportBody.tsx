import type {
	AnalysisCoverage,
	AnalysisItem,
	AnalysisReport,
} from "../../../shared/analysis-report.js";
import {
	EXCLUSION_LABEL,
	PAGE,
	VALIDATION_OUTCOME_LABEL,
	VERIFICATION_LABEL,
} from "../../lib/analysis-copy.js";

/** A detail line follows its summary in the same paragraph, so a screen reader reads them together. */
function Line({ summary, detail }: { summary: string; detail?: string | null }) {
	return (
		<p>
			{summary}
			{detail ? <span className="text-muted-foreground"> {detail}</span> : null}
		</p>
	);
}

function Items({ heading, items }: { heading: string; items: AnalysisItem[] }) {
	if (items.length === 0) return null;
	return (
		<section className="space-y-1">
			<h3 className="text-sm font-medium">{heading}</h3>
			<ul className="space-y-2">
				{items.map((item, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: report items have no id
					<li key={i} className="text-xs">
						<Line summary={item.summary} detail={item.detail} />
					</li>
				))}
			</ul>
		</section>
	);
}

/**
 * The one place a verified report is drawn: the report page and the day log both use it. Every string is
 * agent- or file-supplied and goes in as React text, never markup.
 */
export function ReportBody({
	report,
	coverage,
}: {
	report: AnalysisReport | null;
	coverage: AnalysisCoverage | null;
}) {
	return (
		<>
			{report && (
				<>
					<section className="space-y-1">
						<h3 className="text-sm font-medium">{PAGE.overviewHeading}</h3>
						<p className="text-xs whitespace-pre-wrap">{report.overview}</p>
					</section>
					{report.accomplishments.length > 0 && (
						<section className="space-y-1">
							<h3 className="text-sm font-medium">{PAGE.accomplishmentsHeading}</h3>
							<ul className="space-y-2">
								{report.accomplishments.map((a, i) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: report items have no id
									<li key={i} className="text-xs">
										<p>{a.summary}</p>
										<p className="text-[11px] text-muted-foreground">
											{VERIFICATION_LABEL[a.verification]}
										</p>
									</li>
								))}
							</ul>
						</section>
					)}
					{report.validations.length > 0 && (
						<section className="space-y-1">
							<h3 className="text-sm font-medium">{PAGE.validationsHeading}</h3>
							<ul className="space-y-2">
								{report.validations.map((v, i) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: report items have no id
									<li key={i} className="text-xs">
										<p>{v.summary}</p>
										<p className="text-[11px] text-muted-foreground">
											{VALIDATION_OUTCOME_LABEL[v.outcome]}
										</p>
									</li>
								))}
							</ul>
						</section>
					)}
					<Items heading={PAGE.unfinishedHeading} items={report.unfinished} />
					<Items heading={PAGE.decisionsHeading} items={report.decisions} />
				</>
			)}
			{coverage && (
				<section className="space-y-1">
					<h3 className="text-sm font-medium">{PAGE.coverageHeading}</h3>
					<ul className="space-y-1 text-xs">
						{coverage.sessions.map((s) => (
							<li key={s.sessionId}>
								<span className="font-medium">{s.label}</span>
								<span className="text-muted-foreground">
									{" "}
									·{" "}
									{s.included
										? PAGE.coverageUsed(s.keyEventsUsed, s.actionsUsed)
										: s.exclusion
											? EXCLUSION_LABEL[s.exclusion]
											: ""}
								</span>
								{s.included && s.truncated && (
									<p className="text-[11px] text-muted-foreground">{PAGE.coverageTruncated}</p>
								)}
							</li>
						))}
					</ul>
				</section>
			)}
		</>
	);
}
