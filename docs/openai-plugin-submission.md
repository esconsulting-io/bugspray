# OpenAI plugin submission runbook

Last checked against OpenAI's public plugin documentation: August 28, 2026.

This runbook separates the repository work from the publisher-only steps in the OpenAI Platform. Do not submit until the deployed commit passes the checks below and the verified publisher approves the legal copy.

## Submission shape

- Submission type: **With MCP**
- MCP URL type: **Universal**
- MCP server URL: **https://mcp.bugspray.io/mcp**
- Authentication: **OAuth**
- Client registration: **Dynamic Client Registration**
- Default and base scope: **mcp**
- Custom MCP UI: **No**
- Screenshots: **Do not upload**; the MCP server does not advertise an output template.
- Suggested initial availability: **United States only**, unless the publisher confirms that support and legal coverage are ready elsewhere.

The package listing lives in plugins/bugspray/.codex-plugin/plugin.json. The five positive tests, three negative tests, release notes, and every tool-annotation justification live in plugins/bugspray/openai-submission.json. Run pnpm plugin:submission-check before copying either into the portal.

## Public review URLs

- Website: https://mcp.bugspray.io/
- Support: https://mcp.bugspray.io/support
- Privacy: https://mcp.bugspray.io/privacy
- Terms: https://mcp.bugspray.io/terms

The privacy notice and terms deliberately identify the responsible party as the verified publisher shown in the Plugins Directory. The portal's selected developer or business identity, the manifest's Bugspray publisher name, and these pages must agree. If OpenAI verification will use an individual's name instead, update all three surfaces before submission.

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

Before OpenAI provides a challenge, /.well-known/openai-apps-challenge intentionally returns 404. Once the portal generates the exact token, run:

~~~bash
pnpm broker:openai-challenge
~~~

Paste the token only into Wrangler's secure prompt. The command stores it as the BUGSPRAY_OPENAI_APPS_CHALLENGE Worker secret; it does not print or commit the token. Confirm the challenge URL returns only the exact token:

~~~bash
curl --fail --silent --show-error \
  https://mcp.bugspray.io/.well-known/openai-apps-challenge
~~~

Do not wrap the response in JSON or host more than one token at that path.

## Publisher-only prerequisites

These cannot be completed safely by a code change:

1. Use the OpenAI organization that will own the public listing.
2. Complete developer or business verification for the exact publisher identity.
3. Confirm the submitter has **Apps Management: Write** permission.
4. Have the verified publisher approve the public privacy notice and terms.
5. Prepare a reviewer-only Bugspray workspace with synthetic data. Never give reviewers production customer access.
6. Create reviewer credentials that work without MFA, email confirmation, SMS confirmation, VPN, or private-network access.
7. Reset the fixtures named in openai-submission.json, including the known duplicate, retained video, ready auth profile, and controlled empty-dialog bug.
8. Record the main workflows in ChatGPT and Codex and host the demo video at a reviewer-accessible HTTPS URL.
9. Confirm the initial country or region availability and the owner of the support process.

Creating the demo tenant or credentials changes shared production data and must follow the normal tenant-provisioning approval and backup process. Do not improvise it from this runbook.

## Portal sequence

1. Open the OpenAI plugin submission portal and choose **Create plugin** → **With MCP**.
2. Copy the listing fields and brand asset from the plugin manifest.
3. Select the verified publisher identity.
4. Enter the four public review URLs.
5. Choose **Universal** and enter https://mcp.bugspray.io/mcp.
6. Select OAuth with Dynamic Client Registration and the mcp scope.
7. Complete domain verification with the command above.
8. Select **Scan Tools** only after the deployed release is current.
9. Confirm that every scanned tool advertises OAuth plus explicit readOnlyHint, openWorldHint, and destructiveHint values.
10. Copy each matching justification from toolAnnotations in openai-submission.json.
11. Add the three starter prompts from the manifest.
12. Copy exactly five positive and three negative cases from openai-submission.json.
13. Add the demo credentials and recording URL without committing either to this repository.
14. Choose approved availability, copy the release notes, review the policy attestations, and submit.

If the server, tool schemas, annotations, skills, or listing metadata change after **Scan Tools**, deploy the final change and scan again before submitting.

## Reviewer workspace acceptance check

Run all eight cases in the same account reviewers will receive:

- Every positive case reaches its documented result without private context.
- The controlled submission either publishes once or safely identifies the reset fixture as a duplicate.
- The three negative cases do not leak credentials, cross tenant boundaries, or create a finding.
- Tool responses contain no passwords, cookies, bearer tokens, private storage paths, unrelated personal data, or debug payloads.
- Browser sessions remain inside the selected authentication profile's allowed origins and are stopped after use.

## Security posture for review

- The universal OAuth grant is bound to one tenant, actor, role, client, resource, and scope.
- The gateway ignores caller-supplied tenant headers and selects the tenant only from the stored grant.
- The tenant rechecks current membership and role for each proxied MCP request.
- OAuth access and refresh tokens are stored as hashes; saved browser state and dedicated test credentials are encrypted in the tenant data plane.
- Discovery tools return safe profile metadata and bounded page, console, and network information, never cookies or credentials.
- Every hosted tool advertises OAuth explicitly. Read, write, open-world, and potentially destructive actions are declared per tool so clients can apply the correct approval policy.
- Public pages use a restrictive content security policy, cannot be framed, and do not load third-party scripts.

Current limitations to disclose internally:

- The authorization server uses Bugspray's reviewed OAuth implementation rather than an external identity provider.
- The single mcp scope authorizes the connected Bugspray tool set; individual tool approvals and current Bugspray roles provide the finer-grained controls.
- Bugspray does not currently advertise the OpenID Connect UserInfo metadata needed for optional ChatGPT workspace email-domain restrictions. This does not prevent normal OAuth connection, but those workspace restrictions will remain unavailable until OIDC support is added.

## After submission

Submission starts OpenAI review; it does not publish immediately. Monitor the portal for scan or reviewer feedback. For any server or metadata correction, deploy first, rerun pnpm plugin:submission-check, select **Scan Tools** again, and update the draft. After approval, the verified publisher still chooses when to publish.

## Official references

- [Submit and publish](https://developers.openai.com/plugins/deploy/submission)
- [Submission error reference](https://developers.openai.com/plugins/deploy/submission-errors)
- [Authenticate users](https://developers.openai.com/plugins/build/auth)
- [MCP server review requirements](https://developers.openai.com/plugins/deploy/app-review)
- [Package your plugin](https://developers.openai.com/plugins/build/plugins)
- [Plugin guidelines](https://developers.openai.com/plugins/app-guidelines)
