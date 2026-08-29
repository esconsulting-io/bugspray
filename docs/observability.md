# Production observability

Bugspray keeps Cloudflare invocation logs disabled because request URLs can contain OAuth state and because full request logging adds volume without much diagnostic value. Instead, the application emits structured events with sanitized paths, samples successful and ordinary client-error requests at 10%, and records every server error and rate-limit response.

Cloudflare traces remain disabled because Bugspray routes can contain OAuth state and signed artifact-download query parameters, while the current Wrangler configuration surface cannot enforce Cloudflare's query-string redaction setting. Do not enable persisted traces until deployment both sets and verifies query-string redaction for every tenant. D1 ingestion events, repro runs, runner jobs, discovery sessions, recovery events, and PR runs remain the durable domain-level evidence.

## Correlation

Every application API response includes `X-Request-Id`. A valid incoming `X-Request-Id` or Cloudflare `Cf-Ray` value is preserved; otherwise Bugspray creates a UUID. Search Worker logs by `requestId` to connect `http_request_failed` with the terminal `http_request` event. Logs use route templates rather than concrete IDs and intentionally exclude query parameters.

## Health checks

- `GET /api/health` is the public liveness check. It verifies D1 and returns the deployed release SHA and tenant ID.
- `GET /api/operational-health` requires normal Bugspray read access. It verifies D1 and R2, then returns time-windowed counts for ingestion failures, repro outcomes, retries, stuck runner work, expired discovery sessions, recovery events, and stalled PR gates. Degraded snapshots return HTTP 503 so an authenticated external monitor can alert without parsing the body.
- The five-minute scheduler emits `operational_health_snapshot`. A snapshot is `degraded` when it finds a recent ingestion server error, work stuck for 30 minutes, an expired live discovery session, a failed discovery recovery, or a PR gate open for two hours. Query failures emit `operational_health_check_failed` and fail the scheduled invocation.

Expected user-driven `failed_to_run`, `inconclusive`, transport-error, and platform-retry counts remain visible in the snapshot but do not independently mark the service degraded.

## Admin dashboard

Tenant owners and backend-assigned admins can open `/admin` for the same operational health signals plus finding status, repro outcomes, runner/discovery/PR activity, ingestion quality, artifact volume, MCP usage, access inventory, and feedback counts. The dashboard refreshes every minute and can be refreshed on demand. Reviewers and read-only members do not receive the navigation entry, and `GET /api/admin/metrics` independently enforces the admin role.

The dashboard reports the Cloudflare usage drivers available inside the tenant, including stored artifact bytes and workflow counts. Actual invoice totals remain authoritative in Cloudflare Billing; the tenant Worker intentionally receives no account-level billing credential.

## Cloudflare alerts

Configure account notifications or the team's external monitor for:

- Worker execution errors above zero for five minutes.
- Queue backlog above zero or oldest-message age above five minutes.
- `operational_health_snapshot` where `status = degraded`.
- `operational_health_check_failed`, `runner_queue_message_rejected`, `runner_claim_recovery_defer_failed`, `runner_capacity_defer_failed`, and `runner_container_cleanup_failed`.
- An external liveness probe for `/api/health` and an authenticated operational probe for `/api/operational-health`.
- A container budget alert at the team's monthly ceiling, plus an early warning around 80% of included memory allocation.

Keep alerts tenant-specific. Route them to an operator-owned destination rather than the finding-notification Slack channel, and include the Worker name, tenant, event, and request or job ID.
