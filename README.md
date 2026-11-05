# Bugspray

**Connected QA for developers and AI agents.**

Bugspray brings product expectations, exploratory testing, reproducible findings and automated validation into one place. Define how your product should work, give agents that context, and review what actually happened—with evidence you can inspect and regressions you can replay.

[Get started](#local-quickstart) · [Documentation](docs-site/index.mdx) · [Connect an agent](docs-site/guides/ai-agents.mdx) · [Self-hosting](docs-site/self-hosting/overview.mdx)

![Bugspray's workflow catalog showing the expected account-filter behavior, ordered steps and saved version history in a synthetic Atlas Workspace.](docs/readme-assets/workflow.png)

*Actual local Bugspray UI with fictional product data. Saved expectations give people and agents a shared reference for QA.*

## From expected behavior to evidence

Consider a simple expectation: **an account filter should stay active after opening an account and returning to the list.** Bugspray helps carry that expectation through the QA process:

1. **Describe the behavior.** Organize your product into areas and workflows. Save the expected result, prerequisites, steps and optional reference videos. Each edit preserves an immutable definition so earlier expectations remain inspectable.
2. **Explore and capture problems.** Developers and MCP-connected agents can read the catalog, investigate the product and submit findings with reproduction steps, analysis, screenshots, video, logs and Playwright scripts. Review findings together, track remediation and optionally link GitHub or Linear issues and notify Slack.
3. **Replay a regression.** On an execution-enabled deployment, run a trusted finding's repro to verify a fix. The PR quality gate can replay relevant findings against a candidate preview and record advisory exploration separately. Candidate replays do not change the finding's canonical remediation status.
4. **Connect repository tests.** Register an existing executable suite such as `accounts-navigation` and declare the workflows it intends to cover. PR planning and reporting preserve the proposed selection, reasons, gaps and actual CI evidence as separate records.

A **workflow ID** identifies the enduring behavior; a **definition ID** identifies its exact saved expectation. A **suite ID** identifies repository-owned executable tests. Workflows and suites can have many-to-many links: those links declare intended coverage, while actual run records bind results to an exact candidate, environment and definitions. A saved plan or successful finding replay is not a suite pass.

Read more about the [catalog](docs-site/concepts/catalog.mdx), [workflows and saved definitions](docs-site/concepts/workflows.mdx), [test suites](docs-site/concepts/test-suites.mdx), and [findings and replay](docs-site/guides/findings-and-replay.mdx).

**PR suite validation is experimental.** Inventory, planning, the plan/CI bridge and reporting are implemented; CI execution support is currently limited to a fixed pilot provider with independent human approval and operator setup. A general label → plan → CI → report flow is not yet proven end to end. Bugspray does not automatically execute arbitrary repository suites, authorize test skipping or auto-merge. See [PR validation](docs-site/guides/pr-validation.mdx) and the [implementation boundaries](docs/records-ci-provider.md).

## Local quickstart

Run the UI, API and MCP server locally with **Node.js 22.19.0** and **pnpm 11.1.2**, the versions verified for this guide on macOS. The package declares Node `>=22.12`; other versions and native Windows development have not been validated here.

```sh
git clone https://github.com/SynclyUS/bugspray.git
cd bugspray
pnpm install --frozen-lockfile
BUGSPRAY_ENABLE_REPRO_EXECUTION=0 pnpm dev
```

Open **[http://127.0.0.1:3737](http://127.0.0.1:3737)**. Go to **Products → New product** to start your catalog. The findings inbox starts empty; use the [synthetic HTTP submission example](docs/api.md#submit-through-http) to try adding a finding without running code. Stop the server with Ctrl-C.

No Cloudflare account, provider credentials or browser installation is needed to browse and author local catalog records or store findings. Repository access is currently required. This is preparation for a future public release; licensing and bundled AgentFlow package redistribution remain owner decisions. See the [release policy](docs/releases.md).

Local data lives in `data/qa.sqlite` and `data/artifacts/`. Keep it private and backed up. For disposable experiments or another checkout, set `QA_SUITE_DATA_DIR` to a distinct absolute directory. If port 3737 is occupied, use `PORT=3738 BUGSPRAY_ENABLE_REPRO_EXECUTION=0 pnpm dev` and open that port.

## Choose your next step

| I want to… | Start here |
| --- | --- |
| Give an agent product context and a place to report findings | [AI agent guide](docs-site/guides/ai-agents.mdx). Streamable HTTP MCP is at `http://127.0.0.1:3737/mcp`; a local stdio bridge is also available. Use live tool discovery for the running deployment's capabilities. |
| Submit findings from scripts or tooling | [HTTP API, upload schema and `pnpm qa-submit`](docs/api.md). Attach evidence and repro scripts to a structured finding. |
| Verify fixes and replay regressions | [Findings and replay](docs-site/guides/findings-and-replay.mdx). Read the [trust model](docs/trust-model.md), install Chromium with `pnpm exec playwright install chromium`, then explicitly enable trusted repro execution. Recording/transcoding paths also need `ffmpeg`; Linux native capture needs Xvfb. |
| Connect tests my repository already owns | [Test suites](docs-site/concepts/test-suites.mdx) and the [registry reference](docs/suite-registry.md). Register candidate-bound manifests, then inspect declarations and validation evidence. |
| Link my team's tools | [Configuration](docs/configuration.md) for optional GitHub, Linear and Slack integrations. |

Hosted and local deployments expose different authentication and browser capabilities. Settings shows the supported setup: hosted interactive MCP uses its generated OAuth configuration; unattended hosted agents need dedicated, tenant-bound, `mcp`-scoped service tokens. The ordinary loopback quickstart needs no login.

## Run it your way

| Runtime | What you need |
| --- | --- |
| **Local Node** | The quickstart above. SQLite and filesystem storage on one trusted workstation. |
| **Self-hosted Node** | A production build, private persistent storage, an explicit HTTPS origin, access credentials and an operator-managed reverse proxy. Compose is available, but its current Dockerfile needs the vendor-input packaging fix and image validation before use. |
| **Operator-hosted Cloudflare** | Provisioned Worker, D1, private R2, Queue and Container runner, plus Access policies, keys and integration broker configuration. Local startup does not create these resources. |

Follow the [self-hosting overview](docs-site/self-hosting/overview.mdx), [deployment reference](docs/deployment.md), and [upgrade and recovery guide](docs/upgrading.md) for prerequisites and operational steps. Linux is the container target; validate the exact image and platform before deployment.

## Documentation and contributing

Start with the [documentation home](docs-site/index.mdx) or [full quickstart](docs-site/quickstart.mdx). The [API reference](docs/api.md), [configuration](docs/configuration.md), [trust model](docs/trust-model.md) and [observability guide](docs/observability.md) cover deeper setup and operation.

To contribute, read [Contributing](CONTRIBUTING.md), the [contributor guide](docs-site/contributing.mdx), [agent instructions](AGENTS.md) and [domain vocabulary](CONCEPTS.md). See [Security](SECURITY.md), the [Code of Conduct](CODE_OF_CONDUCT.md), and [release and publication policy](docs/releases.md) for reporting and release decisions.

The [scheduled cloud QA prompt](docs/cloud-agent-instructions.md) and [PR sweep prompt](docs/pr-sweep-agent-instructions.md) are repository-specific automation references.
