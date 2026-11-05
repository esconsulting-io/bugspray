import { recordsBrokerOperationMs } from "./records-ci-timing.js";
import type { RegistryScope } from "../../shared/suite-registry.js";
import type { GitHubRepositoryRef } from "./github-app.js";
import { githubAppConfig } from "./github-app.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { brokerRequest, readIntegrationBrokerConfig } from "./integration-broker.js";
import { directRecordsActions, type RecordsActions } from "./records-github-actions.js";
import { createRecordsPilotAdapters } from "./records-pilot-adapter.js";

export async function workerRecordsActions(env: BugsprayBindings, scope: RegistryScope, connection: { installationId: number; repository: GitHubRepositoryRef }) {
  if (scope.workspaceId !== "syncly" || scope.repository !== "synclyus/snc-spa" || scope.productId !== "87f62a55-8d3a-4a29-bad8-bbf07da8328e" || connection.repository.id !== 341532874) return undefined;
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
    if (connection.repository.fullName.toLowerCase() !== "synclyus/snc-spa" || connection.repository.id !== 341532874) return undefined;
    actions = directRecordsActions(config, connection.installationId, connection.repository);
  }
  return actions;
}

export async function workerRecordsPilotAdapters(env: BugsprayBindings, scope: RegistryScope, connection: { installationId: number; repository: GitHubRepositoryRef }) {
  const actions = await workerRecordsActions(env, scope, connection);
  return actions ? createRecordsPilotAdapters({ scope, actions }) : undefined;
}
