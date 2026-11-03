import type { BugsprayBindings } from "./cloudflare-storage.js";
import { getGitHubSuiteEvidence, githubAppConfig, type GitHubAppConfig, type GitHubRepositoryRef } from "./github-app.js";
import { brokerRequest, readIntegrationBrokerConfig } from "./integration-broker.js";
import { suiteEvidenceSchema, type SuiteEvidence } from "../../shared/suite-planning-evidence.js";
export type SuiteEvidenceProvider = (repository: GitHubRepositoryRef, pr: number, candidate: string) => Promise<SuiteEvidence>;
export const directSuiteEvidenceProvider = (config: GitHubAppConfig, installationId: number): SuiteEvidenceProvider =>
  (repository, pr, candidate) => getGitHubSuiteEvidence(config, installationId, repository, pr, candidate);
export async function readSuiteEvidenceProvider(env: BugsprayBindings, installationId: number): Promise<SuiteEvidenceProvider | null> {
  const broker = await readIntegrationBrokerConfig(env);
  if (broker) return async (repository, pullRequestNumber, candidate) => suiteEvidenceSchema.parse(await brokerRequest(broker,
    "/internal/github/pull-request/suite-evidence", env.BUGSPRAY_TENANT_ID,
    { installationId, repositoryId: repository.id, repository: repository.fullName, pullRequestNumber, candidate }));
  const app = githubAppConfig(env);
  return app ? directSuiteEvidenceProvider(app, installationId) : null;
}
