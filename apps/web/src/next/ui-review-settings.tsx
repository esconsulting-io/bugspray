import {
  CLEF_MIN_CONFIDENCE_RANGE,
  createRuleSetSchema,
  DEFAULT_CLEF_MIN_CONFIDENCE,
  createUiReviewProjectSchema,
  acornProjectSchema,
  extensionName,
  importRuleSetSchema,
  UI_REVIEW_PROJECT_LINK_PATH,
  uiReviewProjectLinkSnippet,
  type DesignRuleMutation,
  type ProjectDesignRuleList,
  type RuleRevision,
  type RuleSetExportState,
  type RuleSetSummary,
  type StoredDesignRule,
  type UiReviewProject,
  type UiReviewProjectList,
  type UiReviewProjectRepository
} from "@shared/design-rule-sets";
import {
  ACORN_DETECTION,
  componentNameSchema,
  surfaceKeySchema,
  uiChangeDetectionSettingsSchema,
  type ComponentSource,
  type ResolvedUiChangeDetection,
  type UiChangeDetectionSettings
} from "@shared/ui-change-detection";
import { ArrowDown, ArrowUp, Check, Copy, Download, Plus, Upload, X } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
import type { ZodType } from "zod";
import { Link } from "react-router-dom";
import { api, errorMessage } from "../api";
import { formatDateTime } from "../format";
import {
  AcornButton,
  Callout,
  ErrorAlert,
  FormCheckbox,
  FormSelect,
  FormText,
  ManagementTable,
  ModalForm,
  OverflowMenu,
  PageHeading,
  SavedSnapshot,
  StatusBadge,
  formatRelativeTime,
  secondaryText,
  useFieldErrors,
  useLoad,
  useSubmission,
  type BadgeTone,
  type FieldErrors
} from "./shared";

/* ----------------------------------------------------------------------------------------------
 * API (contract: apps/shared/design-rule-sets.ts)
 * -------------------------------------------------------------------------------------------- */

export type RuleSetList = { items: RuleSetSummary[]; capabilities: { canAdminister: boolean } };
export type RevisionList = { items: RuleRevision[]; nextCursor: string | null };

const send = (method: "POST" | "PATCH" | "DELETE", body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });
const projectPath = (key: string) => `/api/ui-review/projects/${encodeURIComponent(key)}`;
const setPath = (ruleSet: string) => `/api/design-rule-sets/${encodeURIComponent(ruleSet)}`;
// Rule IDs contain "/", so they are always encoded as a single path segment.
const rulePath = (ruleSet: string, ruleId: string) => `${setPath(ruleSet)}/rules/${encodeURIComponent(ruleId)}`;

export const uiReviewApi = {
  projects: (signal?: AbortSignal) => api<UiReviewProjectList>("/api/ui-review/projects", { signal }),
  project: (key: string) => api<UiReviewProject>(projectPath(key)),
  createProject: (body: unknown) => api<DesignRuleMutation>("/api/ui-review/projects", send("POST", body)),
  updateProject: (key: string, body: unknown) => api<DesignRuleMutation>(projectPath(key), send("PATCH", body)),
  deleteProject: (key: string, body: unknown) => api<DesignRuleMutation>(projectPath(key), send("DELETE", body)),
  importEnvironment: (body: unknown) => api<unknown>("/api/ui-review/projects/import-environment", send("POST", body)),
  projectRules: (key: string, signal?: AbortSignal) => api<ProjectDesignRuleList>(`${projectPath(key)}/rules`, { signal }),
  ruleSets: (signal?: AbortSignal) => api<RuleSetList>("/api/design-rule-sets", { signal }),
  createRuleSet: (body: unknown) => api<DesignRuleMutation>("/api/design-rule-sets", send("POST", body)),
  importRuleSet: (body: unknown) => api<DesignRuleMutation>("/api/design-rule-sets/import", send("POST", body)),
  exportRuleSet: (ruleSet: string, body: unknown) => api<unknown>(`${setPath(ruleSet)}/export`, send("POST", body)),
  exportStatus: (ruleSet: string, signal?: AbortSignal) => api<RuleSetExportState>(`${setPath(ruleSet)}/export-status`, { signal }),
  rule: (ruleSet: string, ruleId: string, revisionId?: string | null, signal?: AbortSignal) =>
    api<StoredDesignRule & { current?: boolean }>(`${rulePath(ruleSet, ruleId)}${revisionId ? `?${new URLSearchParams({ revisionId })}` : ""}`, { signal }),
  createRule: (ruleSet: string, body: unknown) => api<DesignRuleMutation>(`${setPath(ruleSet)}/rules`, send("POST", body)),
  updateRule: (ruleSet: string, ruleId: string, body: unknown) => api<DesignRuleMutation>(rulePath(ruleSet, ruleId), send("PATCH", body)),
  deleteRule: (ruleSet: string, ruleId: string, body: unknown) => api<DesignRuleMutation>(rulePath(ruleSet, ruleId), send("DELETE", body)),
  revisions: (ruleSet: string, ruleId: string, cursor: string | null, signal?: AbortSignal) =>
    api<RevisionList>(`${setPath(ruleSet)}/revisions?${new URLSearchParams({ ruleId, ...(cursor ? { cursor } : {}) })}`, { signal }),
  restore: (ruleSet: string, revisionId: string, body: unknown) => api<DesignRuleMutation>(`${setPath(ruleSet)}/revisions/${encodeURIComponent(revisionId)}/restore`, send("POST", body))
};

/** Zod issues keyed by their first path segment, the way the server reports `fieldErrors`. */
export function issuesByField(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>, depth = 1): FieldErrors {
  const fields: FieldErrors = {};
  for (const issue of issues) {
    const key = issue.path.slice(0, depth).map(String).join(".") || "form";
    (fields[key] ??= []).push(readableIssue(issue.message));
  }
  return fields;
}

/** Zod's generic messages rephrased for people; the contract's own messages pass through unchanged. */
function readableIssue(message: string) {
  if (/^Too small: expected string/.test(message)) return "Enter a value.";
  if (/^Too small: expected array/.test(message)) return "Add at least one.";
  if (/^Too big: expected string to have <=(\d+)/.test(message)) return `Use at most ${message.match(/<=(\d+)/)![1]} characters.`;
  if (/^Too big: expected array to have <=(\d+)/.test(message)) return `Use at most ${message.match(/<=(\d+)/)![1]} entries.`;
  if (/^Invalid (string|input)/.test(message)) return "Check the format described in the help text.";
  return message;
}

/** Client-side validation against a shared contract schema, keyed like the server's field errors. */
export function schemaErrors(schema: ZodType, value: unknown, depth = 1): FieldErrors {
  const parsed = schema.safeParse(value);
  return parsed.success ? {} : issuesByField(parsed.error.issues, depth);
}

export const DEFAULT_CLEF_CONFIDENCE = DEFAULT_CLEF_MIN_CONFIDENCE;
const shortCommit = (commit: string) => commit.slice(0, 7);

/* ----------------------------------------------------------------------------------------------
 * Export status presentation
 * -------------------------------------------------------------------------------------------- */

const exportPresentation: Record<RuleSetExportState["status"], { label: string; tone: BadgeTone; detail?: string }> = {
  not_bound: { label: "Not bound", tone: "neutral", detail: "No repository file is linked to this set." },
  never_exported: { label: "Never exported", tone: "neutral", detail: "The set has not been written to its repository file yet." },
  in_sync: { label: "In sync", tone: "success" },
  // The repository file is an optional read-only snapshot, so differences from it are informational.
  behind: { label: "Unexported changes", tone: "neutral", detail: "Revisions since the last export; export when you want the snapshot updated." },
  repository_changed: { label: "Repository changed", tone: "neutral", detail: "The repository file was edited after the latest export. Rules here are unaffected." },
  missing: { label: "File missing", tone: "danger", detail: "The repository file no longer exists." },
  unknown: { label: "Unknown", tone: "neutral", detail: "GitHub could not be read." }
};

/* ----------------------------------------------------------------------------------------------
 * Section
 * -------------------------------------------------------------------------------------------- */

type OpenTask =
  | { kind: "project"; project?: UiReviewProject }
  | { kind: "delete-project"; project: UiReviewProject }
  | { kind: "rule-set" }
  | { kind: "import"; ruleSet?: RuleSetSummary }
  | { kind: "export"; ruleSet: RuleSetSummary; state: RuleSetExportState };

type Loaded = { projects: UiReviewProjectList; ruleSets: RuleSetList };

/** Settings → UI review: the workspace's review projects and the rule sets they combine. */
export function UiReviewSection() {
  const [task, setTask] = useState<OpenTask | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const loaded = useLoad(async (signal): Promise<Loaded> => {
    const [projects, ruleSets] = await Promise.all([uiReviewApi.projects(signal), uiReviewApi.ruleSets(signal)]);
    return { projects, ruleSets };
  }, []);
  const { data, error: loadError, retry: reload } = loaded;
  const finish = (message: string) => { setTask(null); setConfirmation(message); reload(); };

  let body: ReactNode;
  if (loadError && !data) {
    body = <Callout tone="critical" title="UI review settings could not be loaded." actions={<AcornButton onClick={reload}>Retry</AcornButton>}><p>{loadError}</p></Callout>;
  } else if (!data) {
    body = <div role="status" aria-label="Loading UI review settings" className="flex flex-col gap-3"><acorn-skeleton class="block h-40"></acorn-skeleton><acorn-skeleton class="block h-40"></acorn-skeleton></div>;
  } else {
    const canAdminister = data.projects.capabilities.canAdminister;
    body = (
      <>
        {!canAdminister && <p className={`text-[13px] leading-[18px] ${secondaryText}`}>You can view UI review settings. Only workspace admins can change projects and rule sets.</p>}
        <ProjectsPanel list={data.projects} ruleSets={data.ruleSets.items} onOpen={setTask} onImported={finish} />
        <RuleSetsPanel list={data.ruleSets} onOpen={setTask} />
      </>
    );
  }

  return (
    <div className="flex max-w-[960px] flex-col gap-6">
      <PageHeading title="UI review" description="Choose the design rules review_ui and select_ui_rules apply for each project. Repositories connect with a project link; a rule set’s repository file is an optional read-only snapshot you export by hand." />
      {confirmation && <p role="status" className="flex items-center gap-2 text-sm text-green-800"><Check aria-hidden="true" className="h-4 w-4 shrink-0" />{confirmation}</p>}
      {body}
      {data && task?.kind === "project" && <ProjectDialog project={task.project} ruleSets={data.ruleSets.items} onClose={() => setTask(null)} onSaved={finish} />}
      {task?.kind === "delete-project" && <DeleteProjectDialog project={task.project} onClose={() => setTask(null)} onSaved={finish} />}
      {task?.kind === "rule-set" && <RuleSetDialog onClose={() => setTask(null)} onSaved={finish} />}
      {data && task?.kind === "import" && <ImportDialog ruleSets={data.ruleSets.items} target={task.ruleSet} onClose={() => setTask(null)} onSaved={finish} />}
      {task?.kind === "export" && <ExportDialog ruleSet={task.ruleSet} state={task.state} onClose={() => setTask(null)} onSaved={finish} />}
    </div>
  );
}

/** A bordered settings panel with a heading, description and header actions. */
function SettingsPanel({ label, description, actions, children }: { label: string; description: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <acorn-panel label={label} class="block overflow-hidden rounded-lg border border-[#e5e5e5] [--app-header-inset:16px]">
      <div slot="header" className="flex min-w-0 flex-col gap-0.5">
        <acorn-heading size="sm"><h2 className="text-sm font-medium leading-5">{label}</h2></acorn-heading>
        <span className={`text-[13px] leading-[18px] ${secondaryText}`}>{description}</span>
      </div>
      {actions && <div slot="actions" className="flex items-center gap-2">{actions}</div>}
      <div className="flex flex-col gap-4 p-4">{children}</div>
    </acorn-panel>
  );
}

function RuleSetChips({ project }: { project: UiReviewProject }) {
  return (
    <ol aria-label={`Rule sets for ${project.name}, highest precedence first`} className="flex flex-wrap items-center gap-1.5">
      {[...project.ruleSets].sort((a, b) => a.position - b.position).map((ruleSet, index) => (
        <li key={ruleSet.id} className="flex items-center gap-1">
          <span aria-hidden="true" className={`bugspray-next-mono text-[11px] ${secondaryText}`}>{index + 1}</span>
          <acorn-badge tone={index === 0 ? "info" : "neutral"}><span data-acorn-badge-label>{ruleSet.name}</span></acorn-badge>
        </li>
      ))}
    </ol>
  );
}

const RECENT_REPOSITORIES_SHOWN = 3;

const SeenAt = ({ at }: { at: string }) => <time dateTime={at} title={formatDateTime(at)}>{formatRelativeTime(at)}</time>;

/** The repositories that most recently reviewed against a project through its project link. */
function RecentRepositories({ project }: { project: UiReviewProject }) {
  const repositories = project.repositories ?? [];
  if (!repositories.length) return <span className={`text-[13px] ${secondaryText}`}>None yet</span>;
  const shown = repositories.slice(0, RECENT_REPOSITORIES_SHOWN);
  const more = repositories.slice(RECENT_REPOSITORIES_SHOWN);
  return (
    <ul aria-label={`Repositories recently reviewed against ${project.name}`} className="flex min-w-0 flex-col gap-0.5 py-2 text-[13px] leading-[18px]">
      {shown.map((entry) => (
        <li key={entry.repository} className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate" title={entry.repository}>{entry.repository}</span>
          <span className={`shrink-0 text-xs ${secondaryText}`}><SeenAt at={entry.lastSeenAt} /></span>
        </li>
      ))}
      {more.length > 0 && <li className={`text-xs ${secondaryText}`} title={more.map((entry) => entry.repository).join(", ")}>+{more.length} more</li>}
    </ul>
  );
}

const confidenceLabel = (value: number | null) => value === null ? `Default (${DEFAULT_CLEF_CONFIDENCE})` : value.toFixed(2);

function ProjectsPanel({ list, ruleSets, onOpen, onImported }: {
  list: UiReviewProjectList;
  ruleSets: RuleSetSummary[];
  onOpen: (task: OpenTask) => void;
  onImported: (message: string) => void;
}) {
  const canAdminister = list.capabilities.canAdminister;
  const importing = useSubmission("Could not import the configured projects.");
  const newProject = canAdminister && (
    <AcornButton variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => onOpen({ kind: "project" })}>New project</AcornButton>
  );
  async function importConfigured() {
    const done = await importing.submit("import-environment", (requestId) => uiReviewApi.importEnvironment({ requestId }));
    if (done !== undefined) onImported("Imported the configured projects and their rule sets.");
  }

  return (
    <SettingsPanel label="Projects" description="Each project combines rule sets in precedence order. Agents pass its key as project." actions={list.source !== "environment" ? newProject : undefined}>
      {list.environment.configured && !list.environment.valid && (
        <Callout tone="critical" title="BUGSPRAY_UI_REVIEW_PROJECTS is invalid."><p>Fix the environment variable or create projects here; reviews cannot use an invalid fallback.</p></Callout>
      )}
      {list.source === "environment" && (
        <>
          <Callout
            tone="warning"
            title="Using the BUGSPRAY_UI_REVIEW_PROJECTS fallback."
            actions={canAdminister && <AcornButton variant="primary" loading={importing.busy} icon={<Download className="h-3.5 w-3.5" />} onClick={() => void importConfigured()}>Import configured projects</AcornButton>}
          >
            <p>Reviews read the environment configuration until a project exists here. Importing creates a rule set from each configured manifest and a project for each key; the environment variable is ignored afterwards.</p>
          </Callout>
          {importing.error && <ErrorAlert message={importing.error} />}
          <EnvironmentProjects list={list} />
          {canAdminister && <div>{newProject}</div>}
        </>
      )}
      {list.source === "none" && !list.projects.length && (
        <acorn-empty-state variant="panel">
          <h3 slot="heading" className="text-sm font-medium">No UI review projects</h3>
          <p slot="description" className={`text-sm ${secondaryText}`}>
            {ruleSets.length ? "Create a project to choose which rule sets review_ui applies." : "Import or create a rule set below, then create a project that uses it."}
          </p>
          {canAdminister && ruleSets.length > 0 && (
            <acorn-button slot="actions" variant="secondary" size="sm"><button type="button" onClick={() => onOpen({ kind: "project" })}><Plus aria-hidden="true" className="h-3.5 w-3.5" />Create a project</button></acorn-button>
          )}
        </acorn-empty-state>
      )}
      {list.source === "database" && (
        <ManagementTable
          caption="UI review projects"
          minWidth="840px"
          columns={[{ label: "Project" }, { label: "Rule sets, in precedence order", width: "25%" }, { label: "Recent repositories", width: "23%" }, { label: "Change detection", width: "136px" }, { label: "Clef confidence", width: "112px", end: true }, { label: "Actions", width: "56px", hidden: true }]}
        >
          {list.projects.map((project) => (
            <tr key={project.id}>
              <th scope="row">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <Link to={`/next/rules?${new URLSearchParams({ project: project.key })}`} className="truncate text-sm font-medium leading-5 text-[#171717] hover:underline">{project.name}</Link>
                  <span className={`bugspray-next-mono truncate text-xs font-normal leading-4 ${secondaryText}`}>{project.key}</span>
                </div>
              </th>
              <td><RuleSetChips project={project} /></td>
              <td><RecentRepositories project={project} /></td>
              <td className={`truncate text-[13px] ${project.changeDetection ? "" : secondaryText}`} title={detectionSummary(project.changeDetection)}>{detectionSummary(project.changeDetection)}</td>
              <td data-end className="text-[13px]">{confidenceLabel(project.clefMinConfidence)}</td>
              <td data-end>
                {canAdminister && (
                  <OverflowMenu
                    label={`Actions for project ${project.key}`}
                    options={[{ value: "edit", label: "Edit project" }, { value: "delete", label: "Delete project", destructive: true }]}
                    onChoose={(value) => onOpen(value === "edit" ? { kind: "project", project } : { kind: "delete-project", project })}
                  />
                )}
              </td>
            </tr>
          ))}
        </ManagementTable>
      )}
      {list.source === "database" && list.environment.configured && (
        <p className={`text-[13px] leading-[18px] ${secondaryText}`}>BUGSPRAY_UI_REVIEW_PROJECTS is set but ignored because projects exist here.</p>
      )}
    </SettingsPanel>
  );
}

function EnvironmentProjects({ list }: { list: UiReviewProjectList }) {
  return (
    <ManagementTable caption="Projects configured by BUGSPRAY_UI_REVIEW_PROJECTS (read-only)" columns={[{ label: "Configured project", width: "180px" }, { label: "Manifests" }, { label: "Legacy rules", width: "110px", end: true }, { label: "Clef confidence", width: "140px", end: true }]}>
      {list.environment.projects.map((project) => (
        <tr key={project.key}>
          <th scope="row"><span className="bugspray-next-mono text-[13px] font-medium">{project.key}</span></th>
          <td>
            <ul className="flex flex-col gap-0.5 py-2 text-[13px] leading-[18px]">
              {project.manifests.map((manifest) => (
                <li key={`${manifest.repository}:${manifest.path}`} className="break-all">
                  {manifest.repository} <span className={secondaryText}>· {manifest.path}{manifest.commit ? ` @ ${shortCommit(manifest.commit)}` : " · default branch"}</span>
                </li>
              ))}
              {!project.manifests.length && <li className={secondaryText}>No manifests</li>}
            </ul>
          </td>
          <td data-end className="text-[13px]">{project.legacyRuleCount}</td>
          <td data-end className="text-[13px]">{confidenceLabel(project.clefMinConfidence)}</td>
        </tr>
      ))}
    </ManagementTable>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Rule sets
 * -------------------------------------------------------------------------------------------- */

type StatusRead = { state?: RuleSetExportState; error?: string };

/** Reads each bound set's export status from GitHub; unbound sets keep the summary's state. */
function useExportStatuses(ruleSets: RuleSetSummary[]) {
  const [reads, setReads] = useState<Record<string, StatusRead>>({});
  const bound = ruleSets.filter((ruleSet) => ruleSet.repository).map((ruleSet) => ruleSet.id).join(",");
  useEffect(() => {
    const controller = new AbortController();
    setReads({});
    for (const id of bound ? bound.split(",") : []) {
      void uiReviewApi.exportStatus(id, controller.signal)
        .then((state) => setReads((current) => ({ ...current, [id]: { state } })))
        .catch((err) => { if (!controller.signal.aborted) setReads((current) => ({ ...current, [id]: { error: errorMessage(err) } })); });
    }
    return () => controller.abort();
  }, [bound]);
  return (ruleSet: RuleSetSummary): StatusRead & { checking: boolean } => {
    const read = reads[ruleSet.id];
    if (!ruleSet.repository) return { state: ruleSet.export, checking: false };
    return { state: read?.state ?? ruleSet.export, error: read?.error, checking: !read };
  };
}

function ExportCell({ read }: { read: StatusRead & { checking: boolean } }) {
  const state = read.state;
  const presentation = state ? exportPresentation[state.status] : exportPresentation.unknown;
  const detail = read.error ? `Status unavailable: ${read.error}` : state?.status === "unknown" && state.repository?.message ? state.repository.message : presentation.detail;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1 py-2">
      {read.checking ? <span className={`text-[13px] ${secondaryText}`}>Checking…</span> : <StatusBadge tone={read.error ? "neutral" : presentation.tone} label={read.error ? "Unknown" : presentation.label} />}
      {!read.checking && detail && state?.status !== "in_sync" && <span className={`text-xs leading-4 ${presentation.tone === "danger" ? "text-red-700" : secondaryText}`}>{detail}</span>}
    </div>
  );
}

function RuleSetsPanel({ list, onOpen }: { list: RuleSetList; onOpen: (task: OpenTask) => void }) {
  const status = useExportStatuses(list.items);
  const canAdminister = list.capabilities.canAdminister;
  const actions = canAdminister && (
    <>
      <AcornButton icon={<Download className="h-3.5 w-3.5" />} onClick={() => onOpen({ kind: "import" })}>Import from repository</AcornButton>
      <AcornButton variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => onOpen({ kind: "rule-set" })}>New rule set</AcornButton>
    </>
  );

  return (
    <SettingsPanel label="Rule sets" description="Rules are edited here and saved as revisions. Export writes an optional read-only snapshot to the set’s repository file." actions={actions}>
      {!list.items.length ? (
        <acorn-empty-state variant="panel">
          <h3 slot="heading" className="text-sm font-medium">No rule sets</h3>
          <p slot="description" className={`text-sm ${secondaryText}`}>Import a rules.json from a repository, or start an empty set and add rules on the Design rules page.</p>
        </acorn-empty-state>
      ) : (
        <ManagementTable
          caption="Design rule sets"
          columns={[{ label: "Rule set" }, { label: "Rules", width: "72px", end: true }, { label: "Repository", width: "26%" }, { label: "Export", width: "210px" }, { label: "Last export", width: "120px" }, { label: "Actions", width: "56px", hidden: true }]}
        >
          {list.items.map((ruleSet) => {
            const read = status(ruleSet);
            const last = (read.state ?? ruleSet.export).lastExport;
            const options = [
              ...(ruleSet.repository ? [{ value: "export", label: "Export to repository" }] : []),
              { value: "import", label: ruleSet.repository ? "Update from repository" : "Import from repository" }
            ];
            return (
              <tr key={ruleSet.id}>
                <th scope="row">
                  <div className="flex min-w-0 flex-col gap-0.5 py-2">
                    <span className="truncate text-sm font-medium leading-5">{ruleSet.name}</span>
                    <span className={`truncate text-xs font-normal leading-4 ${secondaryText}`} title={ruleSet.description || undefined}>
                      {ruleSet.description || `Owner ${ruleSet.owner}`}{ruleSet.projects.length > 0 && ` · Used by ${ruleSet.projects.map((project) => project.key).join(", ")}`}
                    </span>
                  </div>
                </th>
                <td data-end className="text-[13px]">{ruleSet.ruleCount}</td>
                <td>
                  {ruleSet.repository ? (
                    <div className="flex min-w-0 flex-col gap-0.5 text-[13px] leading-[18px]">
                      <span className="truncate">{ruleSet.repository.repository}</span>
                      <span className={`bugspray-next-mono truncate text-xs ${secondaryText}`} title={ruleSet.repository.path}>{ruleSet.repository.path}{ruleSet.repository.branch ? ` · ${ruleSet.repository.branch}` : ""}</span>
                    </div>
                  ) : <span className={`text-[13px] ${secondaryText}`}>Not bound</span>}
                </td>
                <td><ExportCell read={read} /></td>
                <td className={`text-[13px] ${secondaryText}`}>
                  {last ? <time dateTime={last.exportedAt} title={`${formatDateTime(last.exportedAt)} · ${last.author} · ${shortCommit(last.commit)}`}>{formatRelativeTime(last.exportedAt)}</time> : "Never"}
                </td>
                <td data-end>
                  {ruleSet.capabilities.canAdminister && (
                    <OverflowMenu
                      label={`Actions for rule set ${ruleSet.name}`}
                      options={options}
                      onChoose={(value) => onOpen(value === "export" ? { kind: "export", ruleSet, state: read.state ?? ruleSet.export } : { kind: "import", ruleSet })}
                    />
                  )}
                </td>
              </tr>
            );
          })}
        </ManagementTable>
      )}
    </SettingsPanel>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Project dialogs
 * -------------------------------------------------------------------------------------------- */

/** Parses the confidence field: empty means the default (null); anything else must be a number. */
function parseConfidence(text: string): number | null {
  return text.trim() === "" ? null : Number(text);
}

/* ----------------------------------------------------------------------------------------------
 * Change detection (contract: apps/shared/ui-change-detection.ts)
 * -------------------------------------------------------------------------------------------- */

type DetectionMode = "none" | "acorn" | "custom";
type SourceDraft = { packages: string; tagPrefix: string; namePrefix: string };
type SurfaceDraft = { key: string; components: string };
type DetectionDraft = { mode: DetectionMode; sources: SourceDraft[]; surfaces: SurfaceDraft[] };

const MAX_SOURCES = 8;
const MAX_SURFACES = 24;
const detectionModes: Array<{ value: DetectionMode; label: string }> = [
  { value: "none", label: "Not configured" },
  { value: "acorn", label: "Acorn (built-in preset)" },
  { value: "custom", label: "Custom" }
];
const detectionHelp: Record<DetectionMode, string> = {
  none: "describe-ui-change falls back to the Acorn preset and warns that this project has no detection settings.",
  acorn: "Follows the built-in Acorn preset, including its future updates.",
  custom: "Your design system’s own component sources and surfaces."
};

const commaItems = (text: string) => text.split(",").map((value) => value.trim()).filter(Boolean);
const sourceDrafts = (sources: ComponentSource[]): SourceDraft[] =>
  sources.map((source) => ({ packages: source.packages.join(", "), tagPrefix: source.tagPrefix ?? "", namePrefix: source.namePrefix ?? "" }));
const surfaceDrafts = (surfaces: Record<string, string[]>): SurfaceDraft[] =>
  Object.entries(surfaces).map(([key, components]) => ({ key, components: components.join(", ") }));

function detectionDraft(settings: UiChangeDetectionSettings | null | undefined): DetectionDraft {
  if (settings?.preset === "custom") return { mode: "custom", sources: sourceDrafts(settings.componentSources), surfaces: surfaceDrafts(settings.surfaces) };
  return { mode: settings?.preset === "acorn" ? "acorn" : "none", sources: [], surfaces: [] };
}

/** Custom rows start from the Acorn values so an admin edits a working configuration. */
function withAcornRows(draft: DetectionDraft): DetectionDraft {
  return draft.sources.length || draft.surfaces.length ? draft
    : { ...draft, sources: sourceDrafts(ACORN_DETECTION.componentSources), surfaces: surfaceDrafts(ACORN_DETECTION.surfaces) };
}

export function detectionSummary(settings: UiChangeDetectionSettings | null) {
  if (!settings) return "Not configured";
  if (settings.preset === "acorn") return "Acorn preset";
  const sources = settings.componentSources.length, surfaces = Object.keys(settings.surfaces).length;
  return `Custom · ${sources} ${sources === 1 ? "source" : "sources"}, ${surfaces} ${surfaces === 1 ? "surface" : "surfaces"}`;
}

/**
 * The draft as stored settings, with field errors keyed by row (`cd.source.0.packages`, `cd.surface.2.key`).
 * Surface rows are checked one by one because the stored record is keyed by surface, not by row.
 */
function detectionFrom(draft: DetectionDraft): { value: UiChangeDetectionSettings | null; errors: FieldErrors } {
  if (draft.mode === "none") return { value: null, errors: {} };
  if (draft.mode === "acorn") return { value: { preset: "acorn" }, errors: {} };
  const sourceErrors: FieldErrors = {}, surfaceErrors: FieldErrors = {};
  const add = (errors: FieldErrors, key: string, message: string) => { if (!errors[key]?.includes(message)) (errors[key] ??= []).push(message); };
  const rowOf = new Map<string, number>();
  const surfaces: Record<string, string[]> = {};
  draft.surfaces.forEach((row, index) => {
    const key = row.key.trim(), components = commaItems(row.components);
    if (!key && !components.length) return;
    const parsedKey = surfaceKeySchema.safeParse(key);
    if (!key) add(surfaceErrors, `cd.surface.${index}.key`, "Enter a surface key.");
    else if (!parsedKey.success) add(surfaceErrors, `cd.surface.${index}.key`, parsedKey.error.issues[0].message);
    else if (rowOf.has(key)) add(surfaceErrors, `cd.surface.${index}.key`, "Use each surface once.");
    const invalid = components.find((name) => !componentNameSchema.safeParse(name).success);
    if (!components.length) add(surfaceErrors, `cd.surface.${index}.components`, "List at least one component.");
    else if (invalid) add(surfaceErrors, `cd.surface.${index}.components`, `${invalid}: ${componentNameSchema.safeParse(invalid).error!.issues[0].message}`);
    if (key && parsedKey.success && !rowOf.has(key)) { rowOf.set(key, index); surfaces[key] = components; }
  });
  const value: UiChangeDetectionSettings = {
    preset: "custom",
    componentSources: draft.sources.map((source) => ({ packages: commaItems(source.packages), tagPrefix: source.tagPrefix.trim() || null, namePrefix: source.namePrefix.trim() || null })),
    surfaces
  };
  const parsed = uiChangeDetectionSettingsSchema.safeParse(value);
  for (const issue of parsed.success ? [] : parsed.error.issues) {
    const [area, index, field] = issue.path.map(String);
    const message = readableIssue(issue.message);
    if (area === "componentSources") add(sourceErrors, index === undefined ? "cd.sources" : `cd.source.${index}.${field ?? "packages"}`, message);
    else if (area === "surfaces" && index !== undefined && rowOf.has(index)) {
      if (!surfaceErrors[`cd.surface.${rowOf.get(index)}.components`]) add(surfaceErrors, `cd.surface.${rowOf.get(index)}.components`, message);
    } else add(surfaceErrors, "cd.surfaces", message);
  }
  return { value, errors: { ...sourceErrors, ...surfaceErrors } };
}

/** A titled group of fields in a dialog form. */
export function FormSection({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section className="bugspray-next-form-section">
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-medium leading-5">{title}</h3>
        {description && <p className={`text-[13px] leading-[18px] ${secondaryText}`}>{description}</p>}
      </div>
      {children}
    </section>
  );
}

const fieldError = (error?: string) => error ? <p role="alert" className="text-xs leading-4 text-red-700">{error}</p> : null;

/** What a resolved detection matches, read-only: the Acorn preset's values. */
function DetectionValues({ label, detection }: { label: string; detection: ResolvedUiChangeDetection }) {
  const term = `text-[13px] leading-[18px] ${secondaryText}`;
  return (
    <div role="region" aria-label={label} className="flex flex-col gap-3 rounded-lg border border-[#e5e5e5] p-3">
      {detection.componentSources.map((source, index) => (
        <dl key={index} className="grid grid-cols-[132px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px] leading-[18px]">
          <dt className={term}>Packages</dt><dd className="bugspray-next-mono break-all">{source.packages.join(", ") || "None"}</dd>
          <dt className={term}>Tag prefix</dt><dd>{source.tagPrefix ? <><code className="bugspray-next-mono">{source.tagPrefix}</code> <span className={secondaryText}>matches {`<${source.tagPrefix}Button>`} and {`<${source.tagPrefix.toLowerCase()}-button>`}</span></> : "None"}</dd>
          <dt className={term}>Name prefix stripped</dt><dd>{source.namePrefix ? <code className="bugspray-next-mono">{source.namePrefix}</code> : "None"}</dd>
        </dl>
      ))}
      <dl className="grid grid-cols-[132px_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-[#e5e5e5] pt-3 text-[13px] leading-[18px]">
        {Object.entries(detection.surfaces).map(([surface, components]) => (
          <div key={surface} className="contents"><dt className="bugspray-next-mono">{surface}</dt><dd className="break-words">{components.join(", ")}</dd></div>
        ))}
      </dl>
    </div>
  );
}

/**
 * `onChange` names the error keys an edit resolves: a field's own key when it is typed in, or none (`undefined`)
 * when rows are added, removed or replaced and every row-keyed error may now point at the wrong row.
 */
function ChangeDetectionFields({ uid, draft, onChange, error }: {
  uid: string;
  draft: DetectionDraft;
  onChange: (draft: DetectionDraft, resolved?: string[]) => void;
  error: (key: string) => string | undefined;
}) {
  const id = (key: string) => `${uid}-${key}`;
  const setSource = (index: number, patch: Partial<SourceDraft>) => onChange(
    { ...draft, sources: draft.sources.map((row, i) => i === index ? { ...row, ...patch } : row) },
    // A source's packages error also reports the missing package-or-tag rule, which either field resolves.
    [...Object.keys(patch).map((field) => `cd.source.${index}.${field}`), `cd.source.${index}.packages`]
  );
  const setSurface = (index: number, patch: Partial<SurfaceDraft>) => onChange(
    { ...draft, surfaces: draft.surfaces.map((row, i) => i === index ? { ...row, ...patch } : row) },
    Object.keys(patch).map((field) => `cd.surface.${index}.${field}`)
  );
  const rowLabel = (text: string, row: string) => <>{text}<span className="sr-only"> ({row})</span></>;
  return (
    <FormSection title="Change detection" description="How describe-ui-change finds design-system components in a change and which surfaces they imply. Rules select on those components and surfaces.">
      <FormSelect
        id={id("changeDetection")}
        label="Detection"
        value={draft.mode}
        options={detectionModes}
        onChange={(mode) => onChange(mode === "custom" ? withAcornRows({ ...draft, mode: "custom" }) : { ...draft, mode: mode as DetectionMode }, ["changeDetection"])}
        error={error("changeDetection")}
        help={detectionHelp[draft.mode]}
      />
      {draft.mode === "acorn" && <DetectionValues label="Acorn preset values" detection={ACORN_DETECTION} />}
      {draft.mode === "custom" && (
        <>
          <div className="bugspray-next-field" role="group" aria-labelledby={id("cd-sources")}>
            <span id={id("cd-sources")} className="text-sm font-medium leading-5">Component sources</span>
            <p className={`text-xs leading-4 ${secondaryText}`}>Where components come from. A change uses a component when it imports it from a matching package or writes a prefixed tag.</p>
            <ol className="flex flex-col gap-2">
              {draft.sources.map((source, index) => (
                <li key={index} aria-label={`Source ${index + 1}`} className="flex flex-col gap-3 rounded-lg border border-[#e5e5e5] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className={`text-[13px] font-medium leading-5 ${secondaryText}`}>Source {index + 1}</span>
                    <AcornButton variant="ghost" size="icon-sm" label={`Remove source ${index + 1}`} disabled={draft.sources.length <= 1} icon={<X className="h-3.5 w-3.5" />} onClick={() => onChange({ ...draft, sources: draft.sources.filter((_, i) => i !== index) })} />
                  </div>
                  <FormText id={id(`cd.source.${index}.packages`)} label={rowLabel("Package patterns", `source ${index + 1}`)} mono placeholder="@acme/ui-*" value={source.packages} onChange={(packages) => setSource(index, { packages })} error={error(`cd.source.${index}.packages`)} help="npm packages whose named imports are components. Separate with commas; * matches any characters." />
                  <div className="grid grid-cols-2 gap-4">
                    <FormText id={id(`cd.source.${index}.tagPrefix`)} label={rowLabel("Tag prefix (optional)", `source ${index + 1}`)} mono placeholder="Acme" maxLength={32} value={source.tagPrefix} onChange={(tagPrefix) => setSource(index, { tagPrefix })} error={error(`cd.source.${index}.tagPrefix`)} help="Also matches tags such as <AcmeButton> and <acme-button>." />
                    <FormText id={id(`cd.source.${index}.namePrefix`)} label={rowLabel("Name prefix to strip (optional)", `source ${index + 1}`)} mono placeholder="Acme" maxLength={32} value={source.namePrefix} onChange={(namePrefix) => setSource(index, { namePrefix })} error={error(`cd.source.${index}.namePrefix`)} help="Imports must start with it; AcmeDialog is read as Dialog." />
                  </div>
                </li>
              ))}
            </ol>
            {fieldError(error("cd.sources"))}
            <div><AcornButton variant="ghost" disabled={draft.sources.length >= MAX_SOURCES} icon={<Plus className="h-3.5 w-3.5" />} onClick={() => onChange({ ...draft, sources: [...draft.sources, { packages: "", tagPrefix: "", namePrefix: "" }] })}>Add source</AcornButton></div>
          </div>
          <div className="bugspray-next-field" role="group" aria-labelledby={id("cd-surfaces")}>
            <span id={id("cd-surfaces")} className="text-sm font-medium leading-5">Surfaces</span>
            <p className={`text-xs leading-4 ${secondaryText}`}>A change using any listed component affects that surface. Rules choose surfaces by key; table, dialog, form, settings, collection and detail are the built-in ones.</p>
            {draft.surfaces.length > 0 && (
              <div aria-hidden="true" className={`grid grid-cols-[140px_minmax(0,1fr)_32px] gap-3 text-xs leading-4 ${secondaryText}`}><span>Surface key</span><span>Components, separated by commas</span></div>
            )}
            <ol aria-label="Surface components" className="flex flex-col gap-2">
              {draft.surfaces.map((row, index) => {
                const keyError = error(`cd.surface.${index}.key`), componentsError = error(`cd.surface.${index}.components`);
                return (
                  <li key={index} className="flex flex-col gap-1">
                    <div className="grid grid-cols-[140px_minmax(0,1fr)_32px] items-center gap-3">
                      <acorn-input class="block" size="sm"><input id={id(`cd.surface.${index}.key`)} type="text" className="bugspray-next-mono" aria-label={`Surface key ${index + 1}`} aria-invalid={keyError ? true : undefined} placeholder="wizard" maxLength={40} value={row.key} onChange={(event) => setSurface(index, { key: event.target.value })} /></acorn-input>
                      <acorn-input class="block" size="sm"><input id={id(`cd.surface.${index}.components`)} type="text" className="bugspray-next-mono" aria-label={`Components for surface ${index + 1}`} aria-invalid={componentsError ? true : undefined} placeholder="Stepper, Wizard" value={row.components} onChange={(event) => setSurface(index, { components: event.target.value })} /></acorn-input>
                      <AcornButton variant="ghost" size="icon-sm" label={`Remove surface ${index + 1}`} icon={<X className="h-3.5 w-3.5" />} onClick={() => onChange({ ...draft, surfaces: draft.surfaces.filter((_, i) => i !== index) })} />
                    </div>
                    {fieldError([keyError, componentsError].filter(Boolean).join(" ") || undefined)}
                  </li>
                );
              })}
            </ol>
            {fieldError(error("cd.surfaces"))}
            <div className="flex flex-wrap gap-2">
              <AcornButton variant="ghost" disabled={draft.surfaces.length >= MAX_SURFACES} icon={<Plus className="h-3.5 w-3.5" />} onClick={() => onChange({ ...draft, surfaces: [...draft.surfaces, { key: "", components: "" }] })}>Add surface</AcornButton>
              <AcornButton variant="ghost" onClick={() => onChange(withAcornRows({ ...draft, sources: [], surfaces: [] }))}>Reset to Acorn values</AcornButton>
            </div>
          </div>
        </>
      )}
    </FormSection>
  );
}

function ProjectDialog({ project, ruleSets, onClose, onSaved }: { project?: UiReviewProject; ruleSets: RuleSetSummary[]; onClose: () => void; onSaved: (message: string) => void }) {
  const uid = useId();
  const submission = useSubmission(project ? "Could not save this project." : "Could not create this project.");
  const check = useFieldErrors((field) => `${uid}-${field}`, submission.fieldErrors);
  const [key, setKey] = useState(project?.key ?? "");
  const core = ruleSets.find(set => set.name === "acorn-ui" && set.ruleCount > 0);
  const [acorn, setAcorn] = useState(!project && Boolean(core));
  const [editedKey, setEditedKey] = useState(false);
  const [extension, setExtension] = useState<string>();
  const [name, setName] = useState(project?.name ?? "");
  const [chosen, setChosen] = useState<string[]>(() => [...(project?.ruleSets ?? [])].sort((a, b) => a.position - b.position).map((ruleSet) => ruleSet.id));
  const [confidence, setConfidence] = useState(project?.clefMinConfidence == null ? "" : String(project.clefMinConfidence));
  const [expectedVersion, setExpectedVersion] = useState(project?.version);
  const [latest, setLatest] = useState<UiReviewProject | null>(null);
  // Custom rows stay in the draft while another option is chosen, so switching back keeps them.
  const [detection, setDetection] = useState(() => detectionDraft(project?.changeDetection));

  async function save() {
    if (acorn) {
      const input = { key, name: name.trim(), extension: extension ?? extensionName(key) };
      const errors = schemaErrors(acornProjectSchema, { ...input, requestId: "validate" });
      if (ruleSets.some(set => set.name === input.extension)) errors.extension = ["Choose a new name or use custom setup to link this existing set."];
      if (!check.accept(errors)) return;
      const saved = await submission.submit(input, requestId => uiReviewApi.createProject({ ...input, requestId, setup: "acorn" }));
      if (saved) onSaved(`Created ${key} with acorn-ui and ${input.extension}. Save the project link in .bugspray/ui-review.json.`);
      return;
    }
    const clefMinConfidence = parseConfidence(confidence);
    const changeDetection = detectionFrom(detection);
    // changeDetection is validated by row below; through the project schema its errors would collapse into one key.
    const errors = { ...schemaErrors(createUiReviewProjectSchema, { requestId: "validate", key, name, ruleSets: chosen, clefMinConfidence }), ...changeDetection.errors };
    if (Number.isNaN(clefMinConfidence)) errors.clefMinConfidence = [`Enter a number from ${CLEF_MIN_CONFIDENCE_RANGE.min} to ${CLEF_MIN_CONFIDENCE_RANGE.max}, or leave it empty.`];
    if (!check.accept(errors)) return;
    const content = { name: name.trim(), ruleSets: chosen, clefMinConfidence, changeDetection: changeDetection.value };
    const saved = project
      ? await submission.submit({ ...content, expectedVersion }, (requestId) => uiReviewApi.updateProject(project.key, { ...content, expectedVersion, requestId }))
      : await submission.submit({ ...content, key }, (requestId) => uiReviewApi.createProject({ ...content, key, requestId }));
    if (saved) onSaved(project ? `Saved project ${project.key}.` : `Created project ${key}.`);
  }

  const reloadSaved = () => void submission.reload(async () => {
    const saved = await uiReviewApi.project(project!.key);
    setLatest(saved);
    setExpectedVersion(saved.version);
  });

  return (
    <ModalForm
      title={project ? "Edit project" : "New project"}
      description={project ? `Editing ${project.key}, saved version ${expectedVersion}.` : "Choose the design rules for this project’s UI reviews."}
      submission={submission}
      conflict={{ noun: "project", message: "Your draft is preserved. Reload the saved project to compare, then save again.", onReload: reloadSaved }}
      onClose={onClose}
      note={project ? "The project key cannot be changed." : undefined}
      submitLabel={project ? "Save project" : "Create project"}
      onSubmit={() => void save()}
    >
      {latest && (
        <SavedSnapshot label="Current saved project" heading={`Current saved version ${latest.version}`}>
          <p>{latest.name} · {latest.ruleSets.map((ruleSet) => ruleSet.name).join(" → ")} · Clef {confidenceLabel(latest.clefMinConfidence)} · Change detection: {detectionSummary(latest.changeDetection)}</p>
        </SavedSnapshot>
      )}
      {!project && core && <div className="space-y-1">
        <FormCheckbox label="Use Acorn and project rules" checked={acorn} onChange={setAcorn} />
        <p className={`text-sm ${secondaryText}`}>{acorn
          ? `Inherit ${core.ruleCount} shared ${core.ruleCount === 1 ? "rule" : "rules"} and future updates. Bugspray detects Acorn components and gives shared rules priority over duplicate IDs.`
          : "Choose the rule sets and detection settings below."}</p>
      </div>}
      {!project && !core && <p className={`text-sm ${secondaryText}`}>For Acorn setup, populate the shared acorn-ui set first. To add it, choose Import from repository → Use Acorn manifest in Rule sets.</p>}
      <div className="grid grid-cols-2 gap-4">
        <FormText id={`${uid}-name`} label="Name" value={name} onChange={value => {
          setName(value);
          if (acorn && !editedKey) setKey(value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64));
        }} maxLength={200} required error={check.message("name")} />
        <FormText id={`${uid}-key`} label="Project key" mono value={key} onChange={value => { setEditedKey(true); setKey(value); }} readOnly={Boolean(project)} maxLength={80} required error={check.message("key")} help="Lowercase letters, digits, dots, underscores and hyphens." />
      </div>
      {acorn && <FormText id={`${uid}-extension`} label="Project rule set" mono value={extension ?? extensionName(key)}
        onChange={setExtension} required maxLength={64} error={check.message("extension")}
        help="A new, empty set for rules specific to this project." />}
      <ProjectLink uid={uid} projectKey={key.trim()} />
      {!acorn && <>
      {project && <LinkedRepositories uid={uid} repositories={project.repositories ?? []} />}
      <RuleSetOrder uid={uid} ruleSets={ruleSets} chosen={chosen} onChange={(ids) => { setChosen(ids); if (ids.length) check.clear("ruleSets"); }} error={check.message("ruleSets")} />
      <FormText
        id={`${uid}-clefMinConfidence`}
        label="Clef minimum confidence (optional)"
        type="number"
        min={0.5}
        max={0.99}
        step={0.01}
        inputMode="decimal"
        placeholder={String(DEFAULT_CLEF_CONFIDENCE)}
        value={confidence}
        onChange={setConfidence}
        error={check.message("clefMinConfidence")}
        help={`Judge verdicts below this confidence stay unverified. From ${CLEF_MIN_CONFIDENCE_RANGE.min} to ${CLEF_MIN_CONFIDENCE_RANGE.max}; leave empty for the default ${DEFAULT_CLEF_CONFIDENCE}.`}
      />
      <ChangeDetectionFields uid={uid} draft={detection} error={check.message} onChange={(next, resolved) => {
        setDetection(next);
        for (const field of resolved ?? Object.keys(check.fields).filter((key) => key.startsWith("cd."))) check.clear(field);
      }} />
      </>}
    </ModalForm>
  );
}

/** The project link file to commit to each repository that reviews against this project, with a copy control. */
function ProjectLink({ uid, projectKey }: { uid: string; projectKey: string }) {
  const [copied, setCopied] = useState<"" | "copied" | "failed">("");
  // Shown without the file's final newline, which would only add an empty line to the block; copying keeps it.
  const snippet = uiReviewProjectLinkSnippet(projectKey || "<project key>").trimEnd();
  useEffect(() => setCopied(""), [projectKey]);
  async function copy() {
    try { await navigator.clipboard.writeText(uiReviewProjectLinkSnippet(projectKey)); setCopied("copied"); }
    catch { setCopied("failed"); }
  }
  return (
    <section aria-labelledby={`${uid}-link-label`} className="flex flex-col gap-1.5">
      <div className="flex items-start justify-between gap-2">
        <h3 id={`${uid}-link-label`} className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-sm font-medium leading-5">
          Project link <code className={`bugspray-next-mono text-[13px] font-normal ${secondaryText}`}>{UI_REVIEW_PROJECT_LINK_PATH}</code>
        </h3>
        <span className="shrink-0"><AcornButton
          variant="ghost"
          size="xs"
          label="Copy project link"
          disabled={!projectKey}
          icon={copied === "copied" ? <Check className="h-3.5 w-3.5 text-green-700" /> : <Copy className="h-3.5 w-3.5" />}
          onClick={() => void copy()}
        >
          Copy
        </AcornButton></span>
      </div>
      <p id={`${uid}-link-help`} className={`text-xs leading-4 ${secondaryText}`}>Commit this file to each repository that reviews against this project. It holds only the key; rules stay here.</p>
      <pre aria-label={`Contents of ${UI_REVIEW_PROJECT_LINK_PATH}`} aria-describedby={`${uid}-link-help`} className={`bugspray-next-mono overflow-x-auto rounded-lg border border-[#e5e5e5] bg-[#fafafa] px-3 py-2 text-[13px] leading-[18px] ${projectKey ? "" : secondaryText}`}>{snippet}</pre>
      <p role="status" className={`text-xs leading-4 ${copied === "failed" ? "text-red-700" : "sr-only"}`}>
        {copied === "copied" ? "Project link copied." : copied === "failed" ? "Could not use the clipboard. Select the text above and copy it." : ""}
      </p>
    </section>
  );
}

/** Repositories recorded when their project link named this project, most recently seen first. */
function LinkedRepositories({ uid, repositories }: { uid: string; repositories: UiReviewProjectRepository[] }) {
  return (
    <section aria-labelledby={`${uid}-repositories-label`} className="flex flex-col gap-1.5">
      <h3 id={`${uid}-repositories-label`} className="text-sm font-medium leading-5">Repositories using this project</h3>
      {repositories.length ? (
        <ul className="flex flex-col overflow-hidden rounded-lg border border-[#e5e5e5]">
          {repositories.map((entry) => (
            <li key={entry.repository} className="flex min-w-0 items-baseline justify-between gap-3 border-b border-[#e5e5e5] px-3 py-1.5 text-[13px] leading-[18px] last:border-b-0">
              <span className="min-w-0 truncate" title={entry.repository}>{entry.repository}</span>
              <span className={`shrink-0 text-xs ${secondaryText}`}>Last seen <SeenAt at={entry.lastSeenAt} /></span>
            </li>
          ))}
        </ul>
      ) : <p className={`text-[13px] leading-[18px] ${secondaryText}`}>No repository has reviewed against this project yet.</p>}
    </section>
  );
}

/** Chosen rule sets in precedence order with keyboard-operable move and remove controls. */
function RuleSetOrder({ uid, ruleSets, chosen, onChange, error }: { uid: string; ruleSets: RuleSetSummary[]; chosen: string[]; onChange: (ids: string[]) => void; error?: string }) {
  const nameOf = (id: string) => ruleSets.find((ruleSet) => ruleSet.id === id)?.name ?? id;
  const available = ruleSets.filter((ruleSet) => !chosen.includes(ruleSet.id));
  const control = (id: string, action: "up" | "down") => `${uid}-${action}-${id}`;
  function move(index: number, offset: -1 | 1) {
    const next = [...chosen];
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    onChange(next);
    // Keep focus on the moved set: the same control when still enabled, otherwise its opposite.
    const id = chosen[index], target = index + offset;
    const atEdge = target === 0 || target === next.length - 1;
    const direction = (offset === -1) !== atEdge ? "up" : "down";
    requestAnimationFrame(() => document.getElementById(control(id, direction))?.focus());
  }
  const rows = chosen.map((id, index) => (
    <li key={id} className="flex items-center gap-2 border-b border-[#e5e5e5] px-3 py-1.5 last:border-b-0">
      <span aria-hidden="true" className={`bugspray-next-mono w-5 shrink-0 text-center text-[13px] ${secondaryText}`}>{index + 1}</span>
      <span className="min-w-0 flex-1 truncate text-sm">{nameOf(id)}</span>
      {index === 0 && chosen.length > 1 && <acorn-badge tone="info"><span data-acorn-badge-label>Wins duplicate IDs</span></acorn-badge>}
      <AcornButton id={control(id, "up")} variant="ghost" size="icon-sm" label={`Move ${nameOf(id)} up`} disabled={index === 0} icon={<ArrowUp className="h-3.5 w-3.5" />} onClick={() => move(index, -1)} />
      <AcornButton id={control(id, "down")} variant="ghost" size="icon-sm" label={`Move ${nameOf(id)} down`} disabled={index === chosen.length - 1} icon={<ArrowDown className="h-3.5 w-3.5" />} onClick={() => move(index, 1)} />
      <AcornButton variant="ghost" size="icon-sm" label={`Remove ${nameOf(id)}`} icon={<X className="h-3.5 w-3.5" />} onClick={() => onChange(chosen.filter((value) => value !== id))} />
    </li>
  ));
  return (
    <fieldset className="flex flex-col gap-2" aria-describedby={`${uid}-ruleSets-help`}>
      <legend className="pb-1 text-sm font-medium leading-5">Rule sets</legend>
      <p id={`${uid}-ruleSets-help`} className={`text-xs leading-4 ${secondaryText}`}>Put the core set first. When two sets define the same rule ID, the first set’s rule wins and the later one is hidden.</p>
      {rows.length > 0 && <ol aria-label="Chosen rule sets, highest precedence first" className="flex flex-col overflow-hidden rounded-lg border border-[#e5e5e5]">{rows}</ol>}
      {available.length > 0 ? (
        <FormSelect
          // Acorn reads a select's options when it enhances it, so a changed choice list mounts a fresh control.
          key={available.map((ruleSet) => ruleSet.id).join(",")}
          id={`${uid}-ruleSets`}
          label="Add a rule set"
          value=""
          options={[{ value: "", label: "Choose a rule set" }, ...available.map((ruleSet) => ({ value: ruleSet.id, label: `${ruleSet.name} · ${ruleSet.ruleCount} rules` }))]}
          onChange={(id) => { if (id) onChange([...chosen, id]); }}
          error={error}
        />
      ) : (
        <>
          {!ruleSets.length && <p className={`text-[13px] ${secondaryText}`}>Import or create a rule set first.</p>}
          {error && <p role="alert" className="text-xs leading-4 text-red-700">{error}</p>}
        </>
      )}
    </fieldset>
  );
}

function DeleteProjectDialog({ project, onClose, onSaved }: { project: UiReviewProject; onClose: () => void; onSaved: (message: string) => void }) {
  const submission = useSubmission("Could not delete this project.");
  const [expectedVersion, setExpectedVersion] = useState(project.version);
  async function remove() {
    const done = await submission.submit({ expectedVersion }, (requestId) => uiReviewApi.deleteProject(project.key, { requestId, expectedVersion }));
    if (done) onSaved(`Deleted project ${project.key}.`);
  }
  const reloadSaved = () => void submission.reload(async () => setExpectedVersion((await uiReviewApi.project(project.key)).version));
  return (
    <ModalForm
      title="Delete project?"
      submission={submission}
      conflict={{ noun: "project", message: "Reload it before deleting.", onReload: reloadSaved }}
      onClose={onClose}
      submitLabel="Delete project"
      submitVariant="destructive"
      onSubmit={() => void remove()}
    >
      <p className="text-sm leading-5">Delete <strong className="font-medium">{project.name}</strong> (<code className="bugspray-next-mono">{project.key}</code>)? Agents passing this key will no longer get rules. Its rule sets and their revisions are kept.</p>
    </ModalForm>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Rule set dialogs
 * -------------------------------------------------------------------------------------------- */

function RuleSetDialog({ onClose, onSaved }: { onClose: () => void; onSaved: (message: string) => void }) {
  const uid = useId();
  const submission = useSubmission("Could not create this rule set.");
  const check = useFieldErrors((field) => `${uid}-${field}`, submission.fieldErrors);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [owner, setOwner] = useState("");
  async function save() {
    const content = { name, description: description.trim() || null, ...(owner ? { owner } : {}) };
    if (!check.accept(schemaErrors(createRuleSetSchema, { requestId: "validate", ...content }))) return;
    if (await submission.submit(content, (requestId) => uiReviewApi.createRuleSet({ ...content, requestId }))) onSaved(`Created rule set ${name}.`);
  }
  return (
    <ModalForm title="New rule set" description="Start an empty set, then add rules on the Design rules page." submission={submission} onClose={onClose} submitLabel="Create rule set" onSubmit={() => void save()}>
      <FormText id={`${uid}-name`} label="Name" mono value={name} onChange={setName} maxLength={64} required placeholder="acorn-ui" error={check.message("name")} help="Lowercase letters, digits and hyphens." />
      <FormText id={`${uid}-description`} label="Description (optional)" value={description} onChange={setDescription} rows={3} maxLength={2000} error={check.message("description")} />
      <FormText id={`${uid}-owner`} label="Manifest owner (optional)" mono value={owner} onChange={setOwner} maxLength={64} error={check.message("owner")} help="Written as owner when the set is exported. Defaults to the name." />
    </ModalForm>
  );
}

const NEW_SET = "__new__";

function ImportDialog({ ruleSets, target, onClose, onSaved }: { ruleSets: RuleSetSummary[]; target?: RuleSetSummary; onClose: () => void; onSaved: (message: string) => void }) {
  const uid = useId();
  const submission = useSubmission("Could not import the rule set.");
  const check = useFieldErrors((field) => `${uid}-${field}`, submission.fieldErrors);
  const [repository, setRepository] = useState(target?.repository?.repository ?? "");
  const [path, setPath] = useState(target?.repository?.path ?? "");
  const [ref, setRef] = useState(target?.repository?.branch ?? "");
  const [destination, setDestination] = useState(target?.id ?? NEW_SET);
  const [name, setName] = useState("");
  const existing = ruleSets.find((ruleSet) => ruleSet.id === destination);

  async function save() {
    const content = {
      repository: repository.trim(),
      path: path.trim(),
      ...(ref.trim() ? { ref: ref.trim() } : {}),
      ...(existing ? { ruleSet: existing.id } : name ? { name } : {})
    };
    if (!check.accept(schemaErrors(importRuleSetSchema, { requestId: "validate", ...content }))) return;
    const imported = await submission.submit(content, (requestId) => uiReviewApi.importRuleSet({ ...content, requestId }));
    if (!imported) return;
    const unchanged = imported.result.revisionId === null;
    onSaved(unchanged ? "The repository file matches the current rules; nothing changed." : existing ? `Updated ${existing.name} from ${content.repository}.` : `Imported a rule set from ${content.repository}.`);
  }

  return (
    <ModalForm
      title="Import from repository"
      description="Reads a rules.json through the GitHub App installed in Settings → Integrations."
      submission={submission}
      onClose={onClose}
      note="Earlier revisions stay available."
      submitLabel="Import rules"
      onSubmit={() => void save()}
    >
      {!target && !existing && !ruleSets.some(set => set.name === "acorn-ui") && (
        <div><AcornButton disabled={Boolean(repository || path || name || ref)} onClick={() => {
          setRepository("esconsulting-io/agentflow-ui-neutral");
          setPath("context/product-design/rules.json");
          setName("acorn-ui");
        }}>Use Acorn manifest</AcornButton></div>
      )}
      <div className="grid grid-cols-2 gap-4">
        <FormText id={`${uid}-repository`} label="Repository" mono placeholder="owner/name" value={repository} onChange={setRepository} maxLength={200} required error={check.message("repository")} />
        <FormText id={`${uid}-ref`} label="Branch or commit (optional)" mono placeholder="Default branch" value={ref} onChange={setRef} maxLength={200} error={check.message("ref")} />
      </div>
      <FormText id={`${uid}-path`} label="Manifest path" mono placeholder="design/rules.json" value={path} onChange={setPath} maxLength={300} required error={check.message("path")} help="Repository-relative path to a .json manifest." />
      <FormSelect
        id={`${uid}-ruleSet`}
        label="Import into"
        value={destination}
        options={[{ value: NEW_SET, label: "A new rule set" }, ...ruleSets.map((ruleSet) => ({ value: ruleSet.id, label: `Replace the rules in ${ruleSet.name}` }))]}
        onChange={setDestination}
        error={check.message("ruleSet")}
        help={existing ? `All rules in ${existing.name} are replaced in one revision; unchanged rules keep their revision.` : undefined}
      />
      {!existing && <FormText id={`${uid}-name`} label="New rule set name (optional)" mono value={name} onChange={setName} maxLength={64} error={check.message("name")} help="Defaults to the manifest’s owner." />}
    </ModalForm>
  );
}

function ExportDialog({ ruleSet, state, onClose, onSaved }: { ruleSet: RuleSetSummary; state: RuleSetExportState; onClose: () => void; onSaved: (message: string) => void }) {
  const uid = useId();
  const submission = useSubmission("Could not export the rule set.");
  const [message, setMessage] = useState("");
  const repository = ruleSet.repository!;
  const inSync = state.status === "in_sync";
  async function save() {
    const content = message.trim() ? { message: message.trim() } : {};
    const done = await submission.submit(content, (requestId) => uiReviewApi.exportRuleSet(ruleSet.id, { ...content, requestId }));
    if (done !== undefined) onSaved(`Exported ${ruleSet.name} to ${repository.repository}.`);
  }
  return (
    <ModalForm
      title="Export to repository"
      description={`Writes ${ruleSet.name} as ${repository.path} on ${repository.branch ?? "the default branch"} of ${repository.repository}.`}
      submission={submission}
      blocked={inSync}
      onClose={onClose}
      note="Commits directly; branch protection may reject it."
      submitLabel="Export rule set"
      onSubmit={() => void save()}
    >
      {inSync && <Callout tone="neutral" title="Already in sync."><p>The repository file matches the latest revision.</p></Callout>}
      {state.status === "repository_changed" && (
        <Callout tone="warning" title="Exporting overwrites edits made in the repository."><p>The repository file was edited after the latest export. Exporting replaces it with this set’s latest revision; import first to keep those edits.</p></Callout>
      )}
      {state.status === "missing" && (
        <Callout tone="warning" title={exportPresentation.missing.detail}><p>Exporting writes the file again from this set’s latest revision.</p></Callout>
      )}
      <FormText id={`${uid}-message`} label="Commit message (optional)" value={message} onChange={setMessage} maxLength={200} placeholder={`Update ${repository.path}`} />
      <p className={`flex items-center gap-1.5 text-[13px] leading-[18px] ${secondaryText}`}><Upload aria-hidden="true" className="h-3.5 w-3.5" />{ruleSet.ruleCount} rules from revision {ruleSet.headRevisionId ? <code className="bugspray-next-mono">{ruleSet.headRevisionId}</code> : "none"}</p>
    </ModalForm>
  );
}
