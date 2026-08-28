# OpenAI plugin submission runbook

Last checked against OpenAI's public plugin documentation: August 28, 2026.

This runbook covers the files in this repository and the steps that only a verified publisher can complete in the OpenAI Platform. Do not submit until the deployed commit passes the checks below and the publisher approves the legal copy.

## Submission shape

- Submission type: With MCP
- MCP URL type: Universal
- MCP server URL: https://mcp.bugspray.io/mcp
- Authentication: OAuth
- Client registration: Dynamic Client Registration
- Default and base scope: `mcp`
- Custom MCP UI: No
- Screenshots: Do not upload them. The MCP server does not advertise an output template.
- Suggested initial availability: United States only, unless the publisher confirms support and legal coverage elsewhere.

The listing is in `plugins/bugspray/.codex-plugin/plugin.json`. The five positive tests, three negative tests, release notes, and tool-risk explanations are in `plugins/bugspray/openai-submission.json`. Run `pnpm plugin:submission-check` before copying either file into the portal.

## Public review URLs

- Website: https://mcp.bugspray.io/
- Support: https://mcp.bugspray.io/support
- Privacy: https://mcp.bugspray.io/privacy
- Terms: https://mcp.bugspray.io/terms

The privacy notice and terms name the verified publisher shown in the Plugins Directory. That name must match the developer or business selected in the portal and the publisher name in the manifest. If OpenAI verifies an individual instead, update all three places before submission.

## Deploy and verify the submission build

Merge this change and deploy the integration broker from a clean, current main checkout with the normal encrypted-backup release command. Then verify:

~~~bash
curl --fail --silent --show-error https://mcp.bugspray.io/
curl --fail --silent --show-error https://mcp.bugspray.io/support
curl --fail --silent --show-error https://mcp.bugspray.io/privacy
curl --fail --silent --show-error https://mcp.bugspray.io/terms
curl --fail --silent --show-error https://mcp.bugspray.io/.well-known/oauth-protected-resource/mcp
curl --fail --silent --show-error https://mcp.bugspray.io/.well-known/oauth-authorization-server
~~~

Before OpenAI provides a challenge, `/.well-known/openai-apps-challenge` returns 404. Once the portal generates the token, run:

~~~bash
pnpm broker:openai-challenge
~~~

Paste the token only into Wrangler's secure prompt. The command stores it in the `BUGSPRAY_OPENAI_APPS_CHALLENGE` Worker secret. It does not print or commit the token. Confirm that the challenge URL returns the exact token and nothing else:

~~~bash
curl --fail --silent --show-error \
  https://mcp.bugspray.io/.well-known/openai-apps-challenge
~~~

Do not wrap the response in JSON or host more than one token at that path.

## What the publisher must provide

The repository cannot supply these items:

1. Use the OpenAI organization that will own the public listing.
2. Complete developer or business verification for the exact publisher identity.
3. Confirm the submitter has **Apps Management: Write** permission.
4. Have the verified publisher approve the public privacy notice and terms.
5. Prepare a reviewer-only Bugspray workspace with synthetic data. Do not give reviewers access to production customer data.
6. Create reviewer credentials that work without MFA, email confirmation, SMS confirmation, VPN, or private-network access.
7. Reset the fixtures named in `openai-submission.json`, including the known duplicate, retained video, ready auth profile, and controlled empty-dialog bug.
8. Record the main workflows in ChatGPT and Codex and host the demo video at a reviewer-accessible HTTPS URL.
9. Confirm the initial country or region availability and the owner of the support process.

Creating the demo workspace or its credentials changes shared production data. Follow the normal approval and backup process for tenant provisioning.

## Portal sequence

1. Open the OpenAI plugin submission portal and choose **Create plugin** → **With MCP**.
2. Copy the listing fields and brand asset from the plugin manifest.
3. Select the verified publisher identity.
4. Enter the four public review URLs.
5. Choose **Universal** and enter https://mcp.bugspray.io/mcp.
6. Select OAuth with Dynamic Client Registration and the mcp scope.
7. Complete domain verification with the command above.
8. Select **Scan Tools** only after the current release is deployed.
9. Confirm that every scanned tool advertises OAuth and explicit `readOnlyHint`, `openWorldHint`, and `destructiveHint` values.
10. Copy each matching explanation from `toolAnnotations` in `openai-submission.json`.
11. Add the three starter prompts from the manifest.
12. Copy exactly five positive and three negative cases from `openai-submission.json`.
13. Add the demo credentials and recording URL without committing either to this repository.
14. Choose approved availability, copy the release notes, review the policy attestations, and submit.

If the server, tool schemas, annotations, skills, or listing metadata change after **Scan Tools**, deploy those changes and scan again before submitting.

## Reviewer workspace acceptance check

Run all eight cases in the same account reviewers will receive:

- Every positive case reaches its documented result without relying on private context.
- The controlled submission either publishes once or safely identifies the reset fixture as a duplicate.
- The three negative cases do not leak credentials, cross tenant boundaries, or create a finding.
- Tool responses contain no passwords, cookies, bearer tokens, private storage paths, unrelated personal data, or debug payloads.
- Browser sessions stay within the selected authentication profile's allowed origins and stop after use.

## Security notes for reviewers

- The universal OAuth grant is bound to one tenant, actor, role, client, resource, and scope.
- The gateway ignores caller-supplied tenant headers and selects the tenant only from the stored grant.
- The tenant rechecks current membership and role for each proxied MCP request.
- Bugspray stores hashes of OAuth access and refresh tokens. It encrypts saved browser state and dedicated test credentials within the workspace.
- Discovery tools return safe profile metadata and bounded page, console, and network information, never cookies or credentials.
- Every hosted tool advertises OAuth. Each tool also declares whether it reads, writes, accesses an external app, or can make a destructive change so the client can request the right approval.
- Public pages use a restrictive content security policy, cannot be framed, and do not load third-party scripts.

Current limitations to disclose internally:

- The authorization server uses Bugspray's reviewed OAuth implementation rather than an external identity provider.
- The single `mcp` scope authorizes the connected Bugspray tool set. Individual tool approvals and current Bugspray roles provide finer access control.
- Bugspray does not advertise the OpenID Connect UserInfo metadata required for optional ChatGPT workspace email-domain restrictions. Normal OAuth connections still work, but email-domain restrictions require OIDC support.

## After submission

Submission starts OpenAI review. It does not publish the plugin. Monitor the portal for scan or reviewer feedback. If the server or metadata changes, deploy first, rerun `pnpm plugin:submission-check`, select **Scan Tools** again, and update the draft. The verified publisher chooses when to publish after approval.

## Official references

- [Submit and publish](https://developers.openai.com/plugins/deploy/submission)
- [Submission error reference](https://developers.openai.com/plugins/deploy/submission-errors)
- [Authenticate users](https://developers.openai.com/plugins/build/auth)
- [MCP server review requirements](https://developers.openai.com/plugins/deploy/app-review)
- [Package your plugin](https://developers.openai.com/plugins/build/plugins)
- [Plugin guidelines](https://developers.openai.com/plugins/app-guidelines)
