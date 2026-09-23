# Automatically launch Cursor agents for findings

## Problem and why it matters

Bugspray can automatically create a Linear issue when a finding is published, but implementation still waits for someone to start a coding agent manually. That delay prevents the finding pipeline from immediately turning verified bugs into reviewable fixes, especially when a fix spans the SPA, API, AgentFlow, or AgentFlow Extensions repositories.

## Who needs this

Syncly engineers need each eligible finding to begin implementation without manually copying its evidence into Cursor. They still retain responsibility for reviewing every pull request before merge.

## Required behavior

- Let a Bugspray administrator opt into launching a Cursor Cloud Agent whenever Bugspray automatically creates a Linear issue.
- Launch one agent with GPT-5.6 Luna Extra High in an operator-configured Cursor environment that provides all repositories the agent may need.
- Give the agent the finding evidence, Bugspray URL, and Linear issue so it can determine the affected repositories and create coordinated pull requests.
- Record the Cursor run on the finding and add its link to the Linear issue.
- Preserve the Linear issue when Cursor cannot launch, and expose an actionable launch error instead of silently losing the failure.
- Keep the feature unavailable until Linear issue automation and the required Cursor deployment configuration are present.

## Scope

### Included

- A separate automatic Cursor launch toggle in Bugspray settings.
- Direct Cursor Cloud Agents API integration using a service-account API key and named multi-repository environment.
- Exact GPT-5.6 Luna Extra High model selection from Cursor's model catalog.
- Automatic pull-request creation by Cursor.
- Finding and Linear links to the launched Cursor run.
- Existing local and Cloudflare Bugspray runtimes.

### Excluded

- Native Linear delegation to Cursor.
- Automatic merge or deployment of agent pull requests.
- Automatic launch for findings that do not create a Linear issue.
- Building a repository classifier in Bugspray; Cursor determines the affected repositories from the full configured environment.

## Acceptance criteria

- With both automatic toggles enabled, publishing a finding creates its Linear issue and starts exactly one Cursor run in the configured multi-repository environment.
- The Cursor request uses GPT-5.6 Luna Extra High and asks Cursor to create pull requests for every repository it changes.
- The finding and Linear issue link to the Cursor run.
- A Cursor API or Linear-linking failure leaves the created Linear issue intact and makes the failure visible on the finding.
- Bugspray rejects enabling automatic Cursor launch when Linear automation or Cursor deployment configuration is unavailable.

## Decisions

- **Launch Cursor directly.** Bugspray uses the Cursor Cloud Agents API so it can enforce the model and multi-repository environment rather than relying on Linear's single-repository agent controls.
- **Use one prepared environment.** Repository access and build setup stay in Cursor, while Bugspray selects that environment by name.
- **Use GPT-5.6 Luna Extra High.** Bugspray resolves the supported API parameters from Cursor's model catalog instead of assuming a mutable parameter encoding.
- **Keep ticket creation independent.** A Cursor failure never rolls back or deletes the Linear issue.
