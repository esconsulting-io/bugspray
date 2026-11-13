// Every GitHub call the pull request quality gate makes, behind one seam.
//
// There are two ways a deployment reaches GitHub, and the gate must work on both. A self-hosted
// deployment holds the GitHub App's private key and calls the REST API directly. A brokered
// tenant -- which is every hosted deployment, including syncly.bugspray.io -- holds none of the App's
// credentials by design, because the key lives only on the integration broker, so its calls travel
// as signed proxy requests instead.
//
// Rather than teach every call site about that fork, the gate depends on this interface and the
// fork is decided once, when the connection is read. The brokered implementation reuses the same
// github-app.ts functions on the broker side, so the scoped installation tokens are minted
// identically whichever path a deployment takes.

import type { GitHubCheckRun, GitHubCheckRunConclusion, GitHubCheckRunStatus } from "../../shared/types.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import {
  createGitHubCheckRun,
  createGitHubPullRequestComment,
  findGitHubCheckRun,
  getGitHubManifestBlob,
  getGitHubPullRequestHead,
  getGitHubRepositoryTarball,
  githubAppConfig,
  listGitHubPullRequestComments,
  listGitHubPullRequestFiles,
  updateGitHubCheckRun,
  updateGitHubPullRequestComment,
  type GitHubAppConfig,
  type GitHubCheckRunOutput,
  type GitHubComment,
  type GitHubRepositoryRef
} from "./github-app.js";
import {
  brokerRequest,
  brokerStream,
  readIntegrationBrokerConfig,
  type IntegrationBrokerConfig
} from "./integration-broker.js";

export type PrGateCheckRunInput = {
  name: string;
  headSha: string;
  status: GitHubCheckRunStatus;
  detailsUrl?: string;
  externalId?: string;
  output?: GitHubCheckRunOutput;
};

export type PrGateCheckRunUpdate = {
  status: GitHubCheckRunStatus;
  conclusion?: GitHubCheckRunConclusion;
  detailsUrl?: string;
  output?: GitHubCheckRunOutput;
};

export type PrGateGitHub = {
  /** The head commit of a pull request, for triggers that carry no commit SHA. */
  getPullRequestHead(
    repository: GitHubRepositoryRef,
    pullRequestNumber: number
  ): Promise<{ headSha: string; url: string }>;
  /**
   * The paths a pull request changes. `truncated` is true when the pull request changes more files
   * than GitHub will list, and the caller has to say so rather than treat the short list as the
   * whole diff.
   */
  listChangedFiles(
    repository: GitHubRepositoryRef,
    pullRequestNumber: number
  ): Promise<{ files: string[]; truncated: boolean }>;
  /**
   * The repository archive at a commit, so the gate can read the tree itself rather than ask the
   * customer's CI for it. The body is unread: the caller streams it and must consume or cancel it.
   */
  fetchTarball(repository: GitHubRepositoryRef, ref: string): Promise<Response>;
  /**
   * Whether an ordinary file exists at a commit. `invalid` means present but not readable as a small
   * blob (too large, a symlink): callers treat it as present, never as absent.
   */
  fileStatus(repository: GitHubRepositoryRef, ref: string, path: string): Promise<"found" | "missing" | "invalid">;
  /** The check run a previous attempt may have opened, matched on the run's external id. */
  findCheckRun(
    repository: GitHubRepositoryRef,
    input: { name: string; headSha: string; externalId: string }
  ): Promise<GitHubCheckRun | null>;
  createCheckRun(repository: GitHubRepositoryRef, input: PrGateCheckRunInput): Promise<GitHubCheckRun>;
  updateCheckRun(
    repository: GitHubRepositoryRef,
    checkRunId: number,
    input: PrGateCheckRunUpdate
  ): Promise<GitHubCheckRun>;
  listComments(repository: GitHubRepositoryRef, pullRequestNumber: number): Promise<GitHubComment[]>;
  createComment(
    repository: GitHubRepositoryRef,
    pullRequestNumber: number,
    body: string
  ): Promise<GitHubComment>;
  /** Null when the comment no longer exists, which the gate answers by writing a new one. */
  updateComment(
    repository: GitHubRepositoryRef,
    commentId: number,
    body: string
  ): Promise<GitHubComment | null>;
};

/**
 * How the gate reaches GitHub for a connected installation, or null when this deployment has
 * neither a broker nor a GitHub App. The broker wins when both are configured, the way every other
 * GitHub path in the worker resolves it.
 */
export async function readPrGateGitHub(
  env: BugsprayBindings,
  installationId: number
): Promise<PrGateGitHub | null> {
  const broker = await readIntegrationBrokerConfig(env);
  if (broker) return brokeredPrGateGitHub(broker, env.BUGSPRAY_TENANT_ID, installationId);
  const config = githubAppConfig(env);
  return config ? directPrGateGitHub(config, installationId) : null;
}

/** A deployment that holds the GitHub App's private key calls the REST API itself. */
export function directPrGateGitHub(config: GitHubAppConfig, installationId: number): PrGateGitHub {
  return {
    getPullRequestHead: (repository, pullRequestNumber) =>
      getGitHubPullRequestHead(config, installationId, repository, pullRequestNumber),
    listChangedFiles: (repository, pullRequestNumber) =>
      listGitHubPullRequestFiles(config, installationId, repository, pullRequestNumber),
    fetchTarball: (repository, ref) => getGitHubRepositoryTarball(config, installationId, repository, ref),
    fileStatus: async (repository, ref, path) => (await getGitHubManifestBlob(config, installationId, repository, ref, path)).status,
    findCheckRun: (repository, input) => findGitHubCheckRun(config, installationId, repository, input),
    createCheckRun: (repository, input) => createGitHubCheckRun(config, installationId, repository, input),
    updateCheckRun: (repository, checkRunId, input) =>
      updateGitHubCheckRun(config, installationId, repository, checkRunId, input),
    listComments: (repository, pullRequestNumber) =>
      listGitHubPullRequestComments(config, installationId, repository, pullRequestNumber),
    createComment: (repository, pullRequestNumber, body) =>
      createGitHubPullRequestComment(config, installationId, repository, pullRequestNumber, body),
    updateComment: (repository, commentId, body) =>
      updateGitHubPullRequestComment(config, installationId, repository, commentId, body)
  };
}

/** A brokered tenant asks the broker, which holds the App key and checks the installation is ours. */
export function brokeredPrGateGitHub(
  broker: IntegrationBrokerConfig,
  tenantId: string,
  installationId: number
): PrGateGitHub {
  const call = <T>(pathname: string, repository: GitHubRepositoryRef, body: Record<string, unknown>) =>
    brokerRequest<T>(broker, pathname, tenantId, {
      installationId,
      repositoryId: repository.id,
      repository: repository.fullName,
      ...body
    });
  return {
    getPullRequestHead: (repository, pullRequestNumber) =>
      call<{ headSha: string; url: string }>("/internal/github/pull-request/head", repository, { pullRequestNumber }),
    listChangedFiles: (repository, pullRequestNumber) =>
      call<{ files: string[]; truncated: boolean }>(
        "/internal/github/pull-request/files",
        repository,
        { pullRequestNumber }
      ),
    /**
     * The one call that cannot go through `call`: the broker streams the archive back, so the
     * response is taken whole rather than parsed as JSON. The tenant still receives no GitHub
     * credential -- the broker spends the token and forwards bytes.
     */
    fetchTarball: (repository, ref) =>
      brokerStream(broker, "/internal/github/repository/tarball", tenantId, {
        installationId,
        repositoryId: repository.id,
        repository: repository.fullName,
        ref
      }),
    fileStatus: async (repository, ref, path) =>
      (await call<{ status: "found" | "missing" | "invalid" }>("/internal/github/repository/manifest", repository, { candidate: ref, path })).status,
    async findCheckRun(repository, input) {
      return (await call<{ checkRun: GitHubCheckRun | null }>(
        "/internal/github/check-runs/find",
        repository,
        { ...input }
      )).checkRun;
    },
    async createCheckRun(repository, input) {
      return (await call<{ checkRun: GitHubCheckRun }>(
        "/internal/github/check-runs/create",
        repository,
        { ...input }
      )).checkRun;
    },
    async updateCheckRun(repository, checkRunId, input) {
      return (await call<{ checkRun: GitHubCheckRun }>(
        "/internal/github/check-runs/update",
        repository,
        { checkRunId, ...input }
      )).checkRun;
    },
    async listComments(repository, pullRequestNumber) {
      return (await call<{ comments: GitHubComment[] }>(
        "/internal/github/comments/list",
        repository,
        { pullRequestNumber }
      )).comments;
    },
    async createComment(repository, pullRequestNumber, body) {
      return (await call<{ comment: GitHubComment }>(
        "/internal/github/comments/create",
        repository,
        { pullRequestNumber, body }
      )).comment;
    },
    async updateComment(repository, commentId, body) {
      return (await call<{ comment: GitHubComment | null }>(
        "/internal/github/comments/update",
        repository,
        { commentId, body }
      )).comment;
    }
  };
}
