import type { DesignRule } from "../../shared/design-rules.js";
import type {
  DesignRuleMutation, ProjectDesignRuleList, RuleRevision, RuleSetRef, RuleSetRepository, RuleSetSummary,
  StoredDesignRule, UiReviewProject
} from "../../shared/design-rule-sets.js";
import type { CatalogContext } from "./catalog-common.js";
import type { GitHubManifestBlob } from "./github-app.js";

/** A rule-set scoped mutation always names its set; a project mutation names the project instead. */
export type RuleSetMutation = DesignRuleMutation & { result: { ruleSetId: string } };
export type ProjectMutation = DesignRuleMutation & { result: { projectId: string; key: string } };

/**
 * The catalog context plus whether the caller may administer (admin role or above; local installs are admins).
 * `author` is the readable name recorded on revisions and shown in history; `principal` stays the retry identity.
 */
export type DesignRuleContext = CatalogContext & { administer: boolean; author?: string };

/** The name written to author columns: the caller's display name, else the principal. */
export const designRuleAuthor = (context: DesignRuleContext) => context.author?.trim() || context.principal;

/**
 * Domain API over a CatalogStore (SQLite locally, D1 hosted), created per request with the caller's
 * CatalogContext. Methods throw CatalogError (status, code, fieldErrors) like the product catalog. Rule
 * sets are addressed by ID or name; mutations take a retry `requestId` and are idempotent per principal.
 * Editing requires context.canWrite; administering (rule set and project changes, import, export) requires
 * `administer: true` in the context.
 */
export interface DesignRules {
  listRuleSets(): Promise<{ items: RuleSetSummary[]; capabilities: { canAdminister: boolean } }>;
  getRuleSet(ruleSet: string): Promise<RuleSetSummary>;
  createRuleSet(input: unknown): Promise<RuleSetMutation>;
  updateRuleSet(ruleSet: string, input: unknown): Promise<RuleSetMutation>;

  listRules(ruleSet: string, query?: unknown): Promise<{ ruleSet: RuleSetSummary; items: StoredDesignRule[]; nextCursor: string | null }>;
  /** Current content, or exact content as of `revisionId` (404 when the rule did not exist at that revision). */
  getRule(ruleSet: string, ruleId: string, revisionId?: string): Promise<StoredDesignRule & { current: boolean }>;
  createRule(ruleSet: string, input: unknown): Promise<RuleSetMutation>;
  updateRule(ruleSet: string, ruleId: string, input: unknown): Promise<RuleSetMutation>;
  deleteRule(ruleSet: string, ruleId: string, input: unknown): Promise<RuleSetMutation>;

  listRevisions(ruleSet: string, query?: unknown): Promise<{ ruleSet: RuleSetRef; items: RuleRevision[]; nextCursor: string | null }>;
  getRevision(ruleSet: string, revisionId: string): Promise<RuleRevision>;
  restoreRevision(ruleSet: string, revisionId: string, input: unknown): Promise<RuleSetMutation>;

  /**
   * Replaces a set's rules with an imported manifest in one revision (operation "import"). Unchanged rules keep
   * their revisionId; a manifest identical to the current rules appends nothing and returns revisionId null.
   */
  importRules(ruleSet: string, manifest: { owner: string; rules: DesignRule[] }, source: { repository: string; path: string; commit: string }, requestId: string): Promise<RuleSetMutation>;
  /** The read-only rules.json snapshot of the set's head revision, stamped with that revision. Deterministic. */
  exportDocument(ruleSet: string): Promise<{ content: string; revisionId: string | null; ruleSet: RuleSetSummary }>;
  recordExport(ruleSet: string, record: { revisionId: string; commit: string; blobSha: string; branch: string }): Promise<RuleSetSummary>;

  countProjects(): Promise<number>;
  listProjects(): Promise<UiReviewProject[]>;
  getProject(key: string): Promise<UiReviewProject>;
  createProject(input: unknown): Promise<ProjectMutation>;
  updateProject(key: string, input: unknown): Promise<ProjectMutation>;
  deleteProject(key: string, input: unknown): Promise<ProjectMutation>;
  listProjectRules(key: string): Promise<ProjectDesignRuleList>;
  /** What selection reads: the project's sets in precedence order with their current rules. */
  loadProjectRuleSets(key: string): Promise<ProjectRuleSets>;
  /**
   * Marks a repository (owner/name, stored lowercased) as last seen now on the project its project link names, keeping
   * the newest UI_REVIEW_PROJECT_REPOSITORY_LIMIT. Not a catalog mutation: no request ID or role, so read-only callers record.
   */
  recordProjectRepository(key: string, repository: string): Promise<void>;
}

export type ProjectRuleSets = {
  project: UiReviewProject;
  ruleSets: {
    id: string;
    name: string;
    owner: string;
    headRevisionId: string | null;
    repository: RuleSetRepository | null;
    rules: { rule: DesignRule; revisionId: string; reference?: string }[];
  }[];
};

/** GitHub access for import, export and drift checks, on the workspace's Settings installation (direct or brokered). */
export type RuleRepositoryAccess = {
  /** Resolves a repository name to its ID through the installation's repository list. */
  lookupRepository(fullName: string): Promise<{ id: number; fullName: string; defaultBranch: string }>;
  /** Resolves a branch (default branch when omitted) to its head commit. */
  resolveHead(repository: { id: number; fullName: string }, branch?: string): Promise<{ commit: string; branch: string }>;
  /** Reads a file at a full commit SHA. `blobSha` is the Git blob SHA when found. */
  read(repository: { id: number; fullName: string }, commit: string, path: string): Promise<GitHubManifestBlob>;
  /**
   * Writes one .json file on a branch with the Contents API. `expectedBlobSha` is the blob being replaced (null to
   * create). Branch protection rejections surface as errors; there is no pull-request fallback.
   */
  write(repository: { id: number; fullName: string }, file: { branch: string; path: string; content: string; message: string; expectedBlobSha: string | null }): Promise<{ commit: string; blobSha: string }>;
};
