export const sensitiveEnvironmentNames = [
  "BUGSPRAY_ADMIN_PASSWORD",
  "BUGSPRAY_BACKUP_KEY",
  "BUGSPRAY_BROKER_SIGNING_JWK",
  "BUGSPRAY_BROKER_TOKEN",
  "BUGSPRAY_DATA_KEY",
  "BUGSPRAY_GITHUB_APP_PRIVATE_KEY",
  "BUGSPRAY_GITHUB_WEBHOOK_SECRET",
  "BUGSPRAY_LINEAR_CLIENT_SECRET",
  "BUGSPRAY_SLACK_CLIENT_SECRET",
  "BUGSPRAY_SLACK_SIGNING_SECRET",
  "BUGSPRAY_CURSOR_API_KEY",
  "CF_ACCESS_CLIENT_ID",
  "CF_ACCESS_CLIENT_SECRET",
  "QA_SUITE_TOKEN"
] as const;

export function cleanSensitiveEnvironment(
  allowedSecrets: readonly string[] = [],
  overrides: Record<string, string> = {}
) {
  const environment = { ...process.env };
  for (const name of sensitiveEnvironmentNames) {
    if (!allowedSecrets.includes(name)) delete environment[name];
  }
  return { ...environment, ...overrides };
}
