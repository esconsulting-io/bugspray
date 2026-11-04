# bugspray

Bugspray is a QA findings inbox with a React UI, HTTP API and self-describing MCP server. It stores reproduction steps, screenshots, browser videos, logs and Playwright scripts, and can connect findings to GitHub, Linear and Slack.

## Local quickstart

Use **Node.js 22.19** and **pnpm 11.1.2**, the versions used to validate this guide. The package declares Node `>=22.12`; this guide makes no compatibility claim for every version in that range. macOS is exercised for local development; Linux is the container target. Windows and other Node majors are not validated support targets.

Repository access is currently required. Publication rights for Bugspray and the bundled AgentFlow packages are separate release decisions; this checkout does not establish an open-source license or redistribution permission.

```sh
git clone https://github.com/SynclyUS/bugspray.git
cd bugspray
pnpm install --frozen-lockfile
BUGSPRAY_ENABLE_REPRO_EXECUTION=0 pnpm dev
```

Open [http://127.0.0.1:3737](http://127.0.0.1:3737). The API is at `/api` and Streamable HTTP MCP at `/mcp` on the same origin. Stop the server with Ctrl-C. No Cloudflare, GitHub, Linear, Slack or organization package-registry credentials are needed for the local inbox. AgentFlow dependencies currently resolve from tracked `vendor/*.tgz` archives; installing them does not settle their publication rights.

The server creates `data/qa.sqlite` and `data/artifacts/` in this checkout. Keep these private and backed up. For another checkout or disposable experiment, set `QA_SUITE_DATA_DIR` to a different absolute directory. If port 3737 is occupied, use `PORT=3738` and open that port. No data reset is required for a first run.

Reproduction scripts are executable code. Keep execution disabled for evaluation and read the [trust model](docs/trust-model.md) before enabling it. Browser authentication and repros additionally need Chromium (`pnpm exec playwright install chromium`); recording/transcoding paths need `ffmpeg`, and Linux native capture needs Xvfb. These are optional for browsing the inbox.

## Capabilities and deployment modes

| Mode / feature | Available behavior | Prerequisites / boundary |
| --- | --- | --- |
| Local Node server | Findings, artifacts, comments, catalog, HTTP and MCP | Single trusted workstation; SQLite and filesystem storage; ordinary loopback UI needs no login |
| Local browser authentication / repros | Visible sign-in and explicitly enabled Playwright execution | Dedicated test accounts, Chromium, recording dependencies; trusted submitted code |
| Self-hosted Node / Compose | Password-protected server behind an operator-managed HTTPS proxy | Explicit public origin, strong password/API token and private storage; Compose currently needs the vendor-input packaging fix and container validation |
| Hosted Cloudflare | Per-tenant Worker, D1, private R2, Queue and Container runner; Access and brokered integrations | Operator-provisioned infrastructure, keys, policy and canary validation; not created by local startup |
| Product catalog | Areas, workflows, immutable history, lifecycle, search and reference videos | Local SQLite or hosted D1; catalog declarations do not prove tests passed |
| Suite inventory and planning | Candidate-bound manifests, catalog links, planning/reporting and bounded CI artifact contracts | Experimental; CI handoff remains blocked, with no automatic suite dispatch or permission to skip tests |
| GitHub / Linear / Slack | Optional issue linking, synchronization and notifications | Provider applications and tenant selections; see [configuration](docs/configuration.md) |

Hosted APIs and local APIs have different authentication and browser-discovery capabilities. Settings shows the setup supported by the running deployment. For an existing hosted service, use its Settings-generated OAuth configuration; unattended MCP clients need a dedicated tenant-bound `mcp`-scoped service token. Local use does not require access to Bugspray's hosted service.

Hosted operators can use `pnpm tenant:onboard` after the [one-time operator setup](docs/deployment.md#operator-configuration). It provisions a new tenant and opens a configuration PR in the separate private infrastructure repository, targeting `dev`. Releases remain separate manual infrastructure workflows.

## Documentation

- [API, MCP, finding submissions and repro reference](docs/api.md)
- [Configuration and optional integrations](docs/configuration.md)
- [Deployment guide](docs/deployment.md), [upgrade and recovery](docs/upgrading.md), [trust model](docs/trust-model.md)
- [Contributing and checks](CONTRIBUTING.md), [security reporting](SECURITY.md), [community conduct](CODE_OF_CONDUCT.md)
- [Release policy and publication checklist](docs/releases.md)
- [Domain concepts](CONCEPTS.md), [tenant architecture](docs/tenant-isolation-plan.md), [observability](docs/observability.md)
- [Suite registry](docs/suite-registry.md), [CI handoff limitations](docs/suite-ci-handoff.md), [suite pilot readiness](docs/suite-pilot-readiness.md)

The [scheduled cloud QA prompt](docs/cloud-agent-instructions.md) and [PR sweep prompt](docs/pr-sweep-agent-instructions.md) describe repository-specific automation, not prerequisites for external local use.
