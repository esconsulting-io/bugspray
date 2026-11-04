# Security reporting

For a suspected vulnerability, privately contact **developers@syncly.us**, the contact published by the repository-owning [SynclyUS organization](https://github.com/SynclyUS). Use a minimal initial description and ask for an appropriate private channel before sending sensitive evidence. This is the organization's general contact route; a dedicated security intake and its response times have not been confirmed. Do not post vulnerabilities, credentials, customer data or authentication state in public pull requests.

Include the affected commit/version, deployment mode, prerequisites, impact and minimal reproduction using synthetic data. Redact tokens, cookies, signed URLs, user content and provider identifiers. Do not test another tenant or a production system without its operator's authorization.

No security response SLA, bounty or legal safe-harbor promise is made here. GitHub private vulnerability reporting has not been verified as enabled. Repository Issues are currently disabled.

## Versions and execution

There is no announced maintained release series or backport window. See the [release policy](docs/releases.md). Record the exact commit when reporting a problem; do not infer ongoing support from the package version.

Uploaded Playwright scripts run as code with runner capabilities. Read the [trust model](docs/trust-model.md) before accepting executable submissions or enabling execution. Keep local data, browser profiles, integration credentials and recovery material private.
