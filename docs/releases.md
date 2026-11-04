# Release and publication policy

The repository currently has no announced maintained release series, security backport window or support SLA. Development is coordinated on `main`; a green commit is not a support commitment. Use exact commit and image digests in deployments and reports. Before declaring a maintained release, the owner must publish its scope, supported runtime/platforms, update channel, maintenance period and security contact responsibility. Do not describe `0.1.0` in package.json as an independently maintained release.

A release candidate should carry release notes with configuration/default changes, migrations and ordering, provider permission changes, known limitations, upgrade/recovery instructions and the exact tested artifact identities. Suite execution must remain described as experimental/blocked until its dispatch and pilot acceptance are established.

## Preparing a public source export

Review the exact candidate tree and all history intended for publication. Inventory docs and plans, review screenshots and capture scripts, synthetic sample data and media, bundled package archives, plugin metadata, workflow prompts, internal links, customer names, tenant/operator manifests and cloud resource identifiers. Confirm provenance and publication permission for each retained asset; a synthetic-data label is useful context, not permission to publish every associated file.

If existing history is unsuitable, prepare a **new, unpushed export in a separate directory/repository** from an allowlist of reviewed files at a recorded commit. Store the exact approved tracked file paths in a private review record; export only those paths from that commit (for example, with `git archive`), inspect the extracted tree, and initialize fresh history there after owner approval. Include the application, dependency inputs, migrations and generic configuration needed to reproduce the quickstart; do not copy `.git`, working data or untracked files. Use the generic `examples/operations/` material for a new operator store, not preserved customer manifests. Do not change visibility on the existing repository, rewrite shared history, delete operator manifests or remove user artifacts to make an export. Keep operational manifests and recovery material outside that export. Review the resulting tree, paths, binaries, archive contents and links again; then test from a clean checkout with no organization credentials. Retain a private mapping from source commit to export and a record of approved inclusions. Publication is a separate owner action.

Before publishing:

- Resolve the project's license and the independent AgentFlow dependency redistribution/access decisions; include approved notices. Installation success does not prove rights.
- Assign maintainers and confirm a functioning security/conduct reporting route. Add CODEOWNERS only with verified, consenting GitHub owners or teams that have repository access.
- Review the selected tree and any included history for secrets, customer data, identifiers and internal-only material. Keep sensitive findings in private review notes. Scanner output is one input and cannot prove all sensitive content is absent.
- Exercise clean installation with a fresh package store and no private registry credentials, plus the documented supported-runtime build and local quickstart with isolated data. If vendor archives are excluded, supply an approved accessible dependency path and regenerate/retest the lockfile.
- Verify container builds and declared Linux/runtime targets, upgrade/restore and relevant checks on the exact candidate; record what remains unverified.
- Establish release ownership and required review/check gates, then publish only the approved source/artifacts and release notes. No public release is implied by this checklist.
