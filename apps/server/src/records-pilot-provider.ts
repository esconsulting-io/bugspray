import { recordsBrokerOperationMs } from "./records-ci-timing.js";
import type { RegistryScope } from "../../shared/suite-registry.js";
import type { GitHubRepositoryRef } from "./github-app.js";
import { githubAppConfig } from "./github-app.js";
import { RECORDS_REPOSITORY, RECORDS_REPOSITORY_ID } from "../../shared/records-pilot.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { brokerRequest, readIntegrationBrokerConfig } from "./integration-broker.js";
import { directRecordsActions, type RecordsActions } from "./records-github-actions.js";
import { createRecordsPilotAdapters } from "./records-pilot-adapter.js";

export function recordsPilotEnabled(env: Pick<BugsprayBindings, "BUGSPRAY_ENABLE_RECORDS_PILOT">) {
  return env.BUGSPRAY_ENABLE_RECORDS_PILOT === "1";
}

export function recordsPilotMatches(env: Pick<BugsprayBindings, "BUGSPRAY_ENABLE_RECORDS_PILOT">, scope: RegistryScope, repository: GitHubRepositoryRef) {
  return recordsPilotEnabled(env) && scope.workspaceId === "syncly" && scope.repository === RECORDS_REPOSITORY
    && scope.productId === "87f62a55-8d3a-4a29-bad8-bbf07da8328e"
    && repository.id === RECORDS_REPOSITORY_ID && repository.fullName.toLowerCase() === RECORDS_REPOSITORY;
}

export async function workerRecordsActions(env: BugsprayBindings, scope: RegistryScope, connection: { installationId: number; repository: GitHubRepositoryRef }) {
  if (!recordsPilotMatches(env, scope, connection.repository)) return undefined;
  const broker = await readIntegrationBrokerConfig(env);
  let actions: RecordsActions;
  if (broker) actions = (operation, signal) => {
    signal.throwIfAborted();
    const timeoutMs = recordsBrokerOperationMs(operation);
    // Only standing dispatch/passed-check compositions change the existing 30s exchange.
    const options = timeoutMs > 15000 ? { signal, timeoutMs } : {};
    return brokerRequest(broker, "/internal/github/records-actions", env.BUGSPRAY_TENANT_ID,
      { installationId: connection.installationId, repositoryId: connection.repository.id, repository: connection.repository.fullName, operation }, options);
  };
  else {
    const config = githubAppConfig(env); if (!config) return undefined;
    actions = directRecordsActions(config, connection.installationId, connection.repository);
  }
  return actions;
}

export async function workerRecordsPilotAdapters(env: BugsprayBindings, scope: RegistryScope, connection: { installationId: number; repository: GitHubRepositoryRef }) {
  const actions = await workerRecordsActions(env, scope, connection);
  return actions ? createRecordsPilotAdapters({ scope, actions }) : undefined;
}
