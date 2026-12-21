// Secrets that `broker:secrets` writes to the integration broker Worker, in write order.
export const brokerSigningSecretName = "BUGSPRAY_BROKER_SIGNING_JWK";
export const brokerPromptedSecretNames = [
  "BUGSPRAY_SLACK_CLIENT_ID",
  "BUGSPRAY_SLACK_CLIENT_SECRET",
  "BUGSPRAY_SLACK_SIGNING_SECRET",
  "BUGSPRAY_GITHUB_APP_ID",
  "BUGSPRAY_GITHUB_APP_SLUG",
  "BUGSPRAY_GITHUB_APP_PRIVATE_KEY",
  "BUGSPRAY_LINEAR_CLIENT_ID",
  "BUGSPRAY_LINEAR_CLIENT_SECRET",
  "CF_ACCESS_CLIENT_ID",
  "CF_ACCESS_CLIENT_SECRET"
] as const;
export const personalGitHubSecretNames = ["BUGSPRAY_GITHUB_USER_CLIENT_ID", "BUGSPRAY_GITHUB_USER_CLIENT_SECRET"] as const;
export const brokerSecretNames: readonly string[] = [brokerSigningSecretName, ...brokerPromptedSecretNames, ...personalGitHubSecretNames];

const externallyManagedFlag = "--externally-managed";

// Names listed here have another single writer (for example an external secret manager), so the
// command must neither prompt for nor write them. The list is validated before any write.
export function parseExternallyManagedSecrets(args: readonly string[]) {
  const lists: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === externallyManagedFlag) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${externallyManagedFlag} requires a comma-separated list of secret names.`);
      lists.push(value);
      index += 1;
    } else if (arg.startsWith(`${externallyManagedFlag}=`)) {
      lists.push(arg.slice(externallyManagedFlag.length + 1));
    } else {
      throw new Error(`Unknown broker:secrets argument ${JSON.stringify(arg)}. Use --personal-github-only or ${externallyManagedFlag} NAME[,NAME...].`);
    }
  }
  if (lists.length > 1) throw new Error(`Pass ${externallyManagedFlag} once with a comma-separated list.`);
  const names = new Set<string>();
  if (lists.length === 0) return names;
  for (const raw of lists[0].split(",")) {
    const name = raw.trim();
    if (!name) throw new Error(`${externallyManagedFlag} contains an empty secret name.`);
    if (!brokerSecretNames.includes(name)) {
      throw new Error(`${externallyManagedFlag} lists unknown broker secret ${name}. Known names: ${brokerSecretNames.join(", ")}.`);
    }
    if (names.has(name)) throw new Error(`${externallyManagedFlag} lists ${name} more than once.`);
    names.add(name);
  }
  return names;
}
