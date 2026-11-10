export function syntheticTenantManifest(id: string, publicJwk: string, databaseId: string) {
  return {
    id, name: `Synthetic ${id}`, accountId: "a".repeat(32), publicUrl: `https://${id}.example.invalid`,
    workerName: id, databaseName: id, databaseId, artifactsBucket: `${id}-artifacts`, reproQueue: `${id}-repro`, slackQueue: `${id}-slack`,
    deploymentTier: "canary", resourceClaims: { artifactsBucket: true, reproQueue: true, slackQueue: true },
    migrationExceptions: { directIntegrations: false, passwordAuth: false }, acceptLegacyRunnerCallbacks: false,
    integrationBroker: { mode: "broker", serviceName: "fixture-integrations", publicUrl: "https://broker.example.invalid", publicJwk },
    humanAccess: {
      mode: "cloudflare-access", teamDomain: "https://fixture-team.cloudflareaccess.com", audience: "fixture-access-audience",
      applicationId: "11111111-1111-4111-8111-111111111111", humanPolicyId: "22222222-2222-4222-8222-222222222222",
      serviceTokenId: "33333333-3333-4333-8333-333333333333", servicePolicyId: "44444444-4444-4444-8444-444444444444",
      mcpPublicAccess: {
        metadata: { applicationId: "fixture-metadata-app", policyId: "fixture-metadata-policy" },
        registration: { applicationId: "fixture-register-app", policyId: "fixture-register-policy" },
        token: { applicationId: "fixture-token-app", policyId: "fixture-token-policy" },
        transport: { applicationId: "fixture-transport-app", policyId: "fixture-transport-policy" }
      }
    }
  };
}
