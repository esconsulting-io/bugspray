# Bugspray

**AI-powered QA you can watch and replay.**

Connect your AI agent to Bugspray to explore your app, reproduce bugs, and show you what went wrong—with video evidence, clear reproduction steps, and tests you can run again to verify a fix.

[Get started](#local-quickstart) · [Connect an agent](docs-site/guides/ai-agents.mdx) · [Test pull requests](#test-pull-requests-with-github) · [Documentation](docs-site/index.mdx)

![Bugspray showing a synthetic bug report with a recorded reproduction, synchronized steps and run result.](docs/readme-assets/finding-video.png)

*Actual local Bugspray UI with synthetic demo findings and recording.*

## Explore. Reproduce. Watch. Verify.

Give an agent a real user flow to exercise—creating a task, completing a checkout, or editing a profile. Bugspray connects the investigation to evidence your team can review and replay.

- **Explore your app in a browser.** On a browser-enabled deployment, connected agents can navigate pages, click, type and drag, inspect the UI, and investigate console and network activity. Authentication profiles let them exercise signed-in workflows with dedicated test accounts.
- **See the bug happen.** Agents submit deterministic Playwright reproductions. Bugspray validates the submitted script and records the reproduction as video, with steps you can follow and seek through. Findings keep the observed behavior, expected result, analysis and supporting evidence together.
- **Replay it after a fix.** Run the saved reproduction again to check whether the bug remains. Configured PR testing can replay known findings against a candidate preview, while keeping new exploratory observations separate from regression results.
- **Bring the team into the loop.** Review findings, discuss them, assign remediation, and optionally connect GitHub, Linear and Slack for issue tracking and notifications.

### Give agents context about your product

The catalog is a shared reference for how your app should behave. Organize products into areas and workflows, describe expected outcomes, and attach optional walkthrough videos. Saved versions preserve earlier expectations so people and agents can inspect what changed. You can also connect repository-owned test suites and browse their declared coverage.

Learn about the [catalog](docs-site/concepts/catalog.mdx), [workflows](docs-site/concepts/workflows.mdx), and [test suites](docs-site/concepts/test-suites.mdx).

## Local quickstart

Run the UI, API and MCP server with **Node.js 22.19.0** and **pnpm 11.1.2**, the versions verified for this guide on macOS. The package declares Node `>=22.12`; other versions and native Windows development have not been validated here.

```sh
git clone https://github.com/esconsulting-io/bugspray.git
cd bugspray
pnpm install --frozen-lockfile
BUGSPRAY_ENABLE_REPRO_EXECUTION=0 pnpm dev
```

Open **[http://127.0.0.1:3737](http://127.0.0.1:3737)**. The findings inbox starts empty; try the [synthetic HTTP submission example](docs/api.md#submit-through-http) to add a finding without running code. Stop the server with Ctrl-C.

This starts local storage, the UI and agent connections with repro execution disabled. Browser exploration and recorded reproductions need the additional agent, browser and execution setup described below. No Cloudflare account or integration credentials are needed for this first run.

Local data lives in `data/qa.sqlite` and `data/artifacts/`. Keep it private and backed up. For disposable experiments or another checkout, set `QA_SUITE_DATA_DIR` to a distinct absolute directory. If port 3737 is occupied, use `PORT=3738 BUGSPRAY_ENABLE_REPRO_EXECUTION=0 pnpm dev` and open that port.

Review the [license terms](#license) before self-hosting.

## Choose your next step

| I want to… | Start here |
| --- | --- |
| Give my agent the Bugspray skills and MCP server | Install the [Bugspray plugin](plugins/bugspray/README.md) in Claude Code or Codex: `/plugin marketplace add esconsulting-io/bugspray`, then `/plugin install bugspray@bugspray`. |
| Have an agent explore my app and report bugs | [Connect an AI agent](docs-site/guides/ai-agents.mdx). Local Streamable HTTP MCP is at `http://127.0.0.1:3737/mcp`; a stdio bridge is also available. Use live tool discovery for the running deployment's browser and reporting capabilities. |
| Record reproductions and verify fixes | [Findings and replay](docs-site/guides/findings-and-replay.mdx). Read the [trust model](docs/trust-model.md), install Chromium with `pnpm exec playwright install chromium`, then explicitly enable trusted repro execution. Recording/transcoding paths also need `ffmpeg`; Linux native capture needs Xvfb. |
| Test a pull request preview | [GitHub setup below](#test-pull-requests-with-github) and the [PR validation guide](docs-site/guides/pr-validation.mdx). |
| Submit findings from scripts or tooling | [HTTP API, upload schema and `pnpm qa-submit`](docs/api.md). Attach evidence and repro scripts to a structured finding. |
| Connect existing tests or document expected behavior | [Test suites](docs-site/concepts/test-suites.mdx) and [product workflows](docs-site/concepts/workflows.mdx). |
| Link my team's tools | [Configuration](docs/configuration.md) for optional GitHub, Linear and Slack integrations. |

Hosted interactive MCP uses the deployment's Settings-generated OAuth configuration; unattended hosted agents need dedicated, tenant-bound, `mcp`-scoped service tokens. The ordinary loopback quickstart needs no login. Browser tools and authentication capabilities depend on the deployment.

## Test pull requests with GitHub

With the PR workflow configured, a `bugspray` label or `@bugspray` comment requests QA against a pull request's preview. Bugspray can replay relevant known bugs and report results back to GitHub; a connected agent can explore the preview and file new findings with evidence.

Your CI builds and publishes the preview. The **GitHub App** delivers repository events and gives Bugspray permission to read changes, publish checks and update PR comments. Agent and browser execution are configured separately. Installing the App or starting the local server alone does not create that complete workflow.

### Set up the GitHub App when self-hosting

For an independent installation, create and install your own GitHub App on the repositories you want to connect:

1. Configure its App ID, slug and private key on your Bugspray deployment, or on your operator-managed integration broker. Keep the key in secret storage.
2. Configure the installation callback and signed webhook delivery for that deployment. Enable the repository permissions and events required by the features you use.
3. Connect and select the repository in Bugspray Settings. Configure your preview URL pattern and authorize the test authentication profile for those preview origins.
4. Set up the agent and browser runner that will exercise the preview, then verify the complete flow with a test PR.

See [GitHub configuration](docs/configuration.md#optional-provider-credentials), [deployment](docs/deployment.md), and [PR validation](docs-site/guides/pr-validation.mdx) for the supported paths. The integrated webhook/replay gate currently runs through the Cloudflare Worker and runner deployment; the plain Node quickstart does not provide that orchestration. Repository-test selection and CI dispatch have additional provider-specific setup and limited pilot support, described in the guide.

## Run it your way

| Runtime | What you need |
| --- | --- |
| **Local Node** | The quickstart above. SQLite and filesystem storage on one trusted workstation; optional browser and repro setup. |
| **Self-hosted Node** | A production build, private persistent storage, an explicit HTTPS origin, access credentials and an operator-managed reverse proxy. Compose currently needs the documented vendor-input packaging fix and image validation before use. |
| **Operator-hosted Cloudflare** | Provisioned Worker, D1, private R2, Queue and Container runner, plus Access policies, keys and integration configuration. Local startup does not create these resources. |

Follow the [self-hosting overview](docs-site/self-hosting/overview.mdx), [deployment reference](docs/deployment.md), and [upgrade and recovery guide](docs/upgrading.md). Linux is the container target; validate the exact image and platform before deployment.

## Documentation and contributing

Start with the [documentation home](docs-site/index.mdx) or [full quickstart](docs-site/quickstart.mdx). The [API reference](docs/api.md), [configuration](docs/configuration.md), [trust model](docs/trust-model.md) and [observability guide](docs/observability.md) cover deeper setup and operation.

To contribute, read [Contributing](CONTRIBUTING.md), the [contributor guide](docs-site/contributing.mdx), [agent instructions](AGENTS.md) and [domain vocabulary](CONCEPTS.md). See [Security](SECURITY.md), the [Code of Conduct](CODE_OF_CONDUCT.md), and [release and publication policy](docs/releases.md).

The [scheduled cloud QA prompt](docs/cloud-agent-instructions.md) and [PR sweep prompt](docs/pr-sweep-agent-instructions.md) are repository-specific automation references.

## License

Bugspray-owned source code and accompanying project documentation are available under the [MIT License](LICENSE.md). MIT permits self-hosting, internal QA at for-profit companies, and commercial reuse and redistribution of covered material. Copies or substantial portions must include the copyright and permission notices.

The [project notice](NOTICE) lists separately licensed components. The five proprietary Acorn and AgentFlow archives in `vendor/` remain subject to their own terms. Permission to redistribute those archives must come from their rights holders.
