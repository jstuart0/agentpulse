import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type {
	LaunchMode,
	LaunchRequest,
	LaunchRoutingPolicy,
	LaunchableAgentType,
	Project,
	ResolvedProjectData,
	SessionTemplate,
	SessionTemplateInput,
	SupervisorRecord,
	TemplatePreview,
} from "../../shared/types.js";
import { PageShell } from "../components/PageShell.js";
import {
	TemplateEditorPanel,
	TemplateListPanel,
	TemplatePreviewPanel,
} from "../components/templates/TemplatePanels.js";
import {
	type AgentFilter,
	createBlankTemplate,
	defaultLaunchModeForAgent,
	envToLines,
	getLaunchModeOptions,
	joinHostCompatibility,
	parseEnvLines,
	parseTags,
	showTemplateTiles,
	tagsToString,
	templateEditorOpen,
} from "../components/templates/utils.js";
import { useHostLabel } from "../hooks/useHostLabel.js";
import { useNoteUnknownOwners } from "../hooks/useNoteUnknownOwners.js";
import { describeApiError } from "../lib/api-errors.js";
import { api } from "../lib/api.js";

const TEMPLATES_SUBTITLE =
	"Define reusable Claude Code and Codex session setups. Launch requests are executed automatically when a connected supervisor can claim them. Copilot CLI and OpenCode are observed only; they can't be launched from a template.";

export function TemplatesPage() {
	const hostLabel = useHostLabel();
	const navigate = useNavigate();
	const [templates, setTemplates] = useState<SessionTemplate[]>([]);
	const [agentFilter, setAgentFilter] = useState<AgentFilter>("all");
	const [selectedId, setSelectedId] = useState<string | null>(null);
	// The editor stays closed until a template is chosen or "New template" is pressed.
	const [composing, setComposing] = useState(false);
	const [draft, setDraft] = useState<SessionTemplateInput>(createBlankTemplate());
	const [envText, setEnvText] = useState("");
	const [tagsText, setTagsText] = useState("");
	const [preview, setPreview] = useState<TemplatePreview | null>(null);
	const [previewError, setPreviewError] = useState("");
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [statusMessage, setStatusMessage] = useState("");
	const [supervisors, setSupervisors] = useState<SupervisorRecord[]>([]);
	useNoteUnknownOwners(supervisors.map((supervisor) => supervisor.ownerUserId));
	const [recentLaunches, setRecentLaunches] = useState<LaunchRequest[]>([]);
	const [lastCreatedLaunch, setLastCreatedLaunch] = useState<LaunchRequest | null>(null);
	const [launching, setLaunching] = useState(false);
	const [launchMode, setLaunchMode] = useState<LaunchMode>(defaultLaunchModeForAgent("codex_cli"));
	const [routingPolicy, setRoutingPolicy] = useState<LaunchRoutingPolicy>("manual_target");
	const [targetSupervisorId, setTargetSupervisorId] = useState<string>("");

	// Phase A: project linkage state
	const [projects, setProjects] = useState<Project[]>([]);
	const [linkedProjectId, setLinkedProjectId] = useState<string | null>(null);
	const [overriddenFields, setOverriddenFields] = useState<Set<string>>(new Set());
	const [resolvedProject, setResolvedProject] = useState<ResolvedProjectData | null>(null);

	useEffect(() => {
		loadTemplates();
	}, [agentFilter]);

	useEffect(() => {
		loadPhaseTwoData();
		loadProjects();
	}, []);

	useEffect(() => {
		const timeout = setTimeout(async () => {
			if (!draft.cwd.trim()) {
				setPreview(null);
				setPreviewError("");
				return;
			}
			const body = {
				...draft,
				env: parseEnvLines(envText),
				tags: parseTags(tagsText),
				launchMode,
				requestedSupervisorId:
					routingPolicy === "manual_target" ? targetSupervisorId || null : null,
				routingPolicy,
			};
			try {
				const result = (await api.previewTemplate(body)) as TemplatePreview;
				setPreview(result);
				setPreviewError("");
			} catch (error) {
				setPreview(null);
				setPreviewError(
					describeApiError(error, error instanceof Error ? error.message : "Preview unavailable"),
				);
			}
		}, 250);

		return () => clearTimeout(timeout);
	}, [draft, envText, tagsText, launchMode, routingPolicy, targetSupervisorId]);

	useEffect(() => {
		if (!getLaunchModeOptions(draft.agentType).some((option) => option.value === launchMode)) {
			setLaunchMode(defaultLaunchModeForAgent(draft.agentType));
		}
	}, [draft.agentType, launchMode]);

	async function loadTemplates() {
		setLoading(true);
		try {
			const result = (await api.getTemplates(
				agentFilter === "all" ? undefined : { agent_type: agentFilter },
			)) as { templates: SessionTemplate[] };
			setTemplates(result.templates);
			if (selectedId) {
				const matching = result.templates.find((template) => template.id === selectedId);
				if (!matching) {
					setSelectedId(null);
				}
			}
		} finally {
			setLoading(false);
		}
	}

	async function loadProjects() {
		try {
			const result = (await api.listProjects()) as { projects: Project[] };
			setProjects(result.projects ?? []);
		} catch {
			// Non-fatal — projects dropdown stays empty
		}
	}

	async function loadPhaseTwoData() {
		try {
			const [supervisorsRes, launchesRes] = await Promise.all([
				api.getSupervisors() as Promise<{ supervisors: SupervisorRecord[] }>,
				api.getLaunches() as Promise<{ launches: LaunchRequest[] }>,
			]);
			setSupervisors(supervisorsRes.supervisors ?? []);
			if (!targetSupervisorId && supervisorsRes.supervisors?.length) {
				setTargetSupervisorId(
					supervisorsRes.supervisors.find((item) => item.status === "connected")?.id ||
						supervisorsRes.supervisors[0].id,
				);
			}
			setRecentLaunches((launchesRes.launches ?? []).slice(0, 5));
		} catch (error) {
			console.error("Failed to load orchestration status", error);
		}
	}

	function loadIntoEditor(template: SessionTemplate) {
		setSelectedId(template.id);
		setDraft({
			name: template.name,
			description: template.description ?? "",
			agentType: template.agentType,
			cwd: template.cwd,
			baseInstructions: template.baseInstructions,
			taskPrompt: template.taskPrompt,
			model: template.model ?? "",
			approvalPolicy: template.approvalPolicy,
			sandboxMode: template.sandboxMode,
			env: template.env,
			tags: template.tags,
			isFavorite: template.isFavorite,
		});
		setEnvText(envToLines(template.env));
		setTagsText(tagsToString(template.tags));
		setStatusMessage("");
		setLaunchMode(defaultLaunchModeForAgent(template.agentType));
		// Restore project linkage state from list response
		setLinkedProjectId(template.projectId);
		setOverriddenFields(new Set(template.overriddenFields));
		// Fetch detail to get resolvedProject
		void loadTemplateDetail(template.id);
	}

	async function loadTemplateDetail(id: string) {
		try {
			const result = await api.getTemplate(id);
			setResolvedProject(result.resolvedProject);
		} catch {
			setResolvedProject(null);
		}
	}

	function resetEditor(agentType: LaunchableAgentType = draft.agentType) {
		setSelectedId(null);
		setDraft(createBlankTemplate(agentType));
		setEnvText("");
		setTagsText("");
		setStatusMessage("");
		setLaunchMode(defaultLaunchModeForAgent(agentType));
		setLinkedProjectId(null);
		setOverriddenFields(new Set());
		setResolvedProject(null);
	}

	function startNewTemplate(agentType: LaunchableAgentType = draft.agentType) {
		resetEditor(agentType);
		setComposing(true);
	}

	function updateDraft<K extends keyof SessionTemplateInput>(
		key: K,
		value: SessionTemplateInput[K],
	) {
		setDraft((current) => ({ ...current, [key]: value }));
	}

	function handleSetLinkedProject(projectId: string | null) {
		setLinkedProjectId(projectId);
		setOverriddenFields(new Set()); // reset all overrides when project changes
		if (!projectId) {
			setResolvedProject(null);
			return;
		}
		const project = projects.find((p) => p.id === projectId) ?? null;
		if (!project) {
			setResolvedProject(null);
			return;
		}
		// Pre-fill draft from project values (only non-null project values auto-fill)
		setDraft((current) => ({
			...current,
			cwd: project.cwd,
			...(project.defaultAgentType ? { agentType: project.defaultAgentType } : {}),
			...(project.defaultModel ? { model: project.defaultModel } : {}),
		}));
		// Pre-fill launchMode from project if set
		if (project.defaultLaunchMode) {
			setLaunchMode(project.defaultLaunchMode as LaunchMode);
		}
		setResolvedProject({
			id: project.id,
			name: project.name,
			cwd: project.cwd,
			defaultAgentType: project.defaultAgentType,
			defaultModel: project.defaultModel,
			defaultLaunchMode: project.defaultLaunchMode,
		});
	}

	function handleOverrideField(fieldName: string) {
		setOverriddenFields((prev) => new Set([...prev, fieldName]));
	}

	function handleResetField(fieldName: string) {
		setOverriddenFields((prev) => {
			const next = new Set(prev);
			next.delete(fieldName);
			return next;
		});
		// Refill the field from the project value
		if (!resolvedProject) return;
		if (fieldName === "cwd") {
			setDraft((current) => ({ ...current, cwd: resolvedProject.cwd }));
		} else if (fieldName === "agentType" && resolvedProject.defaultAgentType) {
			const agentType = resolvedProject.defaultAgentType;
			setDraft((current) => ({ ...current, agentType }));
		} else if (fieldName === "model") {
			setDraft((current) => ({ ...current, model: resolvedProject.defaultModel ?? "" }));
		}
	}

	async function handleSave() {
		setSaving(true);
		setStatusMessage("");
		setLastCreatedLaunch(null);
		const payload = {
			...draft,
			env: parseEnvLines(envText),
			tags: parseTags(tagsText),
			projectId: linkedProjectId,
			overriddenFields: Array.from(overriddenFields),
		};
		try {
			if (selectedId) {
				const result = (await api.updateTemplate(selectedId, payload)) as {
					template: SessionTemplate;
				};
				loadIntoEditor(result.template);
				await loadTemplates();
				setStatusMessage("Template updated.");
			} else {
				const result = (await api.createTemplate(payload)) as {
					template: SessionTemplate;
				};
				loadIntoEditor(result.template);
				await loadTemplates();
				setStatusMessage("Template created.");
			}
		} catch (error) {
			setStatusMessage(
				describeApiError(error, error instanceof Error ? error.message : "Save failed."),
			);
		} finally {
			setSaving(false);
		}
	}

	async function handleDelete() {
		if (!selectedId) return;
		if (!confirm("Delete this template?")) return;
		try {
			await api.deleteTemplate(selectedId);
			resetEditor();
			setComposing(false);
			await loadTemplates();
			setStatusMessage("Template deleted.");
		} catch (error) {
			setStatusMessage(
				describeApiError(error, error instanceof Error ? error.message : "Delete failed."),
			);
		}
	}

	async function handleDuplicate(templateId: string) {
		try {
			const result = (await api.duplicateTemplate(templateId)) as {
				template: SessionTemplate;
			};
			loadIntoEditor(result.template);
			await loadTemplates();
			setStatusMessage("Template duplicated.");
		} catch (error) {
			setStatusMessage(
				describeApiError(error, error instanceof Error ? error.message : "Duplicate failed."),
			);
		}
	}

	async function handleValidateLaunch() {
		if (!preview) return;
		if (routingPolicy === "manual_target" && !targetSupervisorId) {
			setStatusMessage("Select a target host or switch to first capable host routing.");
			return;
		}
		setLaunching(true);
		setStatusMessage("");
		try {
			const result = (await api.createLaunch({
				templateId: selectedId,
				requestedSupervisorId:
					routingPolicy === "manual_target" ? targetSupervisorId || undefined : undefined,
				routingPolicy,
				template: {
					...draft,
					env: parseEnvLines(envText),
					tags: parseTags(tagsText),
				},
				launchSpec: effectiveLaunchSpec ?? preview.launchSpec,
				requestedLaunchMode: launchMode,
			})) as { launchRequest: LaunchRequest; supervisor: SupervisorRecord };
			setLastCreatedLaunch(result.launchRequest);
			setStatusMessage(
				result.launchRequest.status === "validated" || result.launchRequest.status === "queued"
					? `Launch request created for ${hostLabel(result.supervisor)}. Opening live launch detail…`
					: result.launchRequest.validationSummary ||
							result.launchRequest.error ||
							"Launch request rejected.",
			);
			await loadPhaseTwoData();
			navigate(`/launches/${result.launchRequest.id}`);
		} catch (error) {
			setStatusMessage(
				describeApiError(
					error,
					error instanceof Error ? error.message : "Launch validation failed.",
				),
			);
		} finally {
			setLaunching(false);
		}
	}

	const connectedSupervisor = supervisors.find((supervisor) => supervisor.status === "connected");
	const selectedSupervisor =
		supervisors.find((supervisor) => supervisor.id === targetSupervisorId) ??
		connectedSupervisor ??
		null;
	const compatibleHosts = joinHostCompatibility(supervisors, preview);
	const firstCapableHost =
		supervisors.find((supervisor) => supervisor.id === preview?.firstCapableHostId) ?? null;
	const effectiveLaunchSpec = preview
		? {
				...preview.launchSpec,
				launchMode,
			}
		: null;
	const launchModeOptions = getLaunchModeOptions(draft.agentType);
	const selectedLaunchMode =
		launchModeOptions.find((option) => option.value === launchMode) ?? launchModeOptions[0];
	const canCreateLaunch =
		Boolean(preview) && (routingPolicy !== "manual_target" || Boolean(targetSupervisorId));
	const connectedHostsCount = supervisors.filter(
		(supervisor) => supervisor.status === "connected",
	).length;
	const compatibleHostsCount = compatibleHosts.filter((item) => item.compatibility.ok).length;

	const editorOpen = templateEditorOpen(selectedId, composing);
	const newTemplateAction = (
		<div className="flex flex-col items-start gap-2 md:items-end">
			<button
				type="button"
				onClick={() => startNewTemplate()}
				className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 transition-colors"
			>
				New template
			</button>
			<span className="text-xs text-muted-foreground">
				{routingPolicy === "manual_target"
					? selectedSupervisor
						? `Target host: ${hostLabel(selectedSupervisor)}`
						: "No target host selected"
					: firstCapableHost
						? `Routing: first capable host (${hostLabel(firstCapableHost)})`
						: "Routing: first capable host"}
			</span>
		</div>
	);

	return (
		<PageShell
			page="templates"
			classic={{ outer: "p-3 md:p-6", inner: "max-w-7xl space-y-6" }}
			subtitle={TEMPLATES_SUBTITLE}
			action={newTemplateAction}
			classicHeader={
				<div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
					<div>
						<h1 className="text-xl md:text-2xl font-bold text-foreground">Session Templates</h1>
						<p className="text-sm text-muted-foreground mt-1 max-w-2xl">{TEMPLATES_SUBTITLE}</p>
					</div>
					{newTemplateAction}
				</div>
			}
		>
			{showTemplateTiles(supervisors.length, recentLaunches.length) && (
				<div className="grid gap-3 md:grid-cols-3">
					<div className="rounded-lg border border-border bg-card px-4 py-3">
						<div className="text-[11px] uppercase tracking-wide text-muted-foreground">
							Connected Hosts
						</div>
						<div className="mt-1 text-2xl font-semibold text-foreground">{connectedHostsCount}</div>
						<div className="mt-1 text-xs text-muted-foreground">
							Supervisors ready to claim launches right now.
						</div>
					</div>
					<div className="rounded-lg border border-border bg-card px-4 py-3">
						<div className="text-[11px] uppercase tracking-wide text-muted-foreground">
							Compatible Hosts
						</div>
						<div className="mt-1 text-2xl font-semibold text-foreground">
							{compatibleHostsCount}
						</div>
						<div className="mt-1 text-xs text-muted-foreground">
							Hosts that match the current preview and launch mode.
						</div>
					</div>
					<div className="rounded-lg border border-border bg-card px-4 py-3">
						<div className="text-[11px] uppercase tracking-wide text-muted-foreground">
							Recent Launches
						</div>
						<div className="mt-1 text-2xl font-semibold text-foreground">
							{recentLaunches.length}
						</div>
						<div className="mt-1 text-xs text-muted-foreground">
							Latest requests visible from this browser session.
						</div>
					</div>
				</div>
			)}

			{supervisors.length === 0 && (
				<div className="rounded-lg border border-dashed border-border px-4 py-3 text-sm text-muted-foreground">
					No machine is connected yet. You can still save templates now; they can't start a session
					until a machine is connected.{" "}
					<Link to="/hosts" className="text-primary underline underline-offset-2">
						Connect a machine
					</Link>
				</div>
			)}

			{!editorOpen && statusMessage && (
				<output className="block text-sm text-muted-foreground">{statusMessage}</output>
			)}

			<div
				className={
					editorOpen ? "grid gap-4 lg:grid-cols-[18rem_minmax(0,1fr)_minmax(0,1fr)]" : "grid gap-4"
				}
			>
				<TemplateListPanel
					loading={loading}
					templates={templates}
					agentFilter={agentFilter}
					selectedId={selectedId}
					onFilterChange={setAgentFilter}
					onSelectTemplate={loadIntoEditor}
				/>
				{editorOpen && (
					<TemplateEditorPanel
						selectedId={selectedId}
						draft={draft}
						envText={envText}
						tagsText={tagsText}
						launchMode={launchMode}
						routingPolicy={routingPolicy}
						targetSupervisorId={targetSupervisorId}
						supervisors={supervisors}
						compatibleHosts={compatibleHosts}
						launchModeOptions={launchModeOptions}
						selectedLaunchMode={selectedLaunchMode}
						saving={saving}
						launching={launching}
						statusMessage={statusMessage}
						canCreateLaunch={canCreateLaunch}
						lastCreatedLaunch={lastCreatedLaunch}
						projects={projects}
						linkedProjectId={linkedProjectId}
						overriddenFields={overriddenFields}
						resolvedProject={resolvedProject}
						onUpdateDraft={updateDraft}
						onSetEnvText={setEnvText}
						onSetTagsText={setTagsText}
						onSetLaunchMode={setLaunchMode}
						onSetRoutingPolicy={setRoutingPolicy}
						onSetTargetSupervisorId={setTargetSupervisorId}
						onSetLinkedProject={handleSetLinkedProject}
						onOverrideField={handleOverrideField}
						onResetField={handleResetField}
						onSave={handleSave}
						onReset={() => startNewTemplate(draft.agentType)}
						onDelete={handleDelete}
						onDuplicate={() => {
							if (selectedId) void handleDuplicate(selectedId);
						}}
						onCreateLaunch={handleValidateLaunch}
					/>
				)}
				{editorOpen && (
					<TemplatePreviewPanel
						preview={preview}
						previewError={previewError}
						connectedSupervisor={connectedSupervisor}
						selectedSupervisor={selectedSupervisor}
						effectiveLaunchSpec={effectiveLaunchSpec}
						recentLaunches={recentLaunches}
					/>
				)}
			</div>
		</PageShell>
	);
}
