# jscpd-scoped-i3

This workspace package vendors the `jscpd-scoped-i3` wrapper used by Bugspray's pull-request duplicate-code check. It scans the full configured source tree with the pinned Rust-backed `jscpd` detector, then reports only duplicate blocks that intersect lines changed from the branch base. Explicit file arguments intentionally scan the whole requested file for local review.

The source was copied from `zero-stroke/sn-agents-md` at commit `1ed38925c3e82f0b9bf9890b9f69808178c9f917`. Keep the package self-contained so GitHub-hosted runners do not need credentials for that private repository.

The PR workflow invokes the wrapper with `--no-suppress`; local session marks cannot hide a duplicate from CI.
