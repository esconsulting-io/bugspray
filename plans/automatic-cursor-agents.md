# Technical Plan: Automatic Cursor agents for findings

## Backend

### API contract additions and changes

| API operation | Existing behavior | Proposed change | Consumers |
| --- | --- | --- | --- |
| Settings read/update | Exposes and saves automatic Linear and GitHub issue toggles. | Add Cursor availability, configured environment name, and an automatic-launch toggle. Enabling requires Cursor configuration plus automatic Linear issue creation. | Settings UI |
| Finding read | Exposes linked Linear and GitHub issues. | Add the linked Cursor agent and any launch/linking error. | Finding detail UI |
| Cursor launch for a finding | No operation exists. | Add an authenticated, repeat-safe action that launches only after a Linear issue exists. It returns the existing run when already launched and otherwise stores the new run before linking it from Linear. | Automatic publication flow and finding detail retry action |

Add a focused Cursor client beside the existing provider clients. It will authenticate with the deployment's service-account API key, resolve the `GPT-5.6 Luna Extra High` variant from Cursor's model catalog, and create one agent in the configured named cloud environment with automatic pull-request creation enabled. The prompt will contain the finding evidence and both tracking URLs, direct the agent to inspect every available repository, and require separate coordinated pull requests for each repository it changes.

Extend the existing Linear client with comment creation. After Cursor accepts the agent, Bugspray will add the run URL to the issue. A Linear comment failure keeps the Cursor run and is retryable without launching another agent.

Automatic publication will keep the current Linear and GitHub branches independent, but the Linear branch will sequence issue creation before optional Cursor launch. Cursor failures remain non-destructive and do not roll back the issue.

### Database migrations

| Schema | Existing implementation | Required migration |
| --- | --- | --- |
| `settings` | Stores automatic issue toggles. | Add a disabled-by-default automatic Cursor launch toggle. |
| `findings` | Stores Linear and GitHub issue links. | Add nullable Cursor agent id, URL, and error fields. Existing findings remain unchanged. |

The migration is additive and may deploy before the code. Disabling the setting is the rollback path; stored run links remain valid historical evidence.

### Workers and background processing

No queue, schedule, or new background worker is introduced. The existing publication path performs the bounded Cursor launch after creating the Linear issue, with provider timeouts matching the existing synchronous integration style.

## Frontend

### Frontend integration and reuse

Reuse the existing settings `Toggle` used for automatic Linear issue creation. The new toggle stays disabled until Linear automation and Cursor deployment configuration are available, and selecting no Linear team also clears it.

Reuse the existing `Button` and Lucide icon patterns in the finding header. A launched run opens Cursor; a stored error presents a retry action that calls the finding launch endpoint. No new shared component is needed.

## Deployment and risks

Each deployment must provide a Cursor service-account API key and the name of a prepared Cursor cloud environment containing every repository the agent may change. Bugspray reserves Cursor's client-supplied `agentId` before launch, so a retry recovers that exact agent after a lost response instead of creating a duplicate.
