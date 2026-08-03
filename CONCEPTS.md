# Concepts

Shared domain vocabulary for this project — entities, named processes, and status concepts with project-specific meaning. Seeded with core domain vocabulary, then accretes through ctx-domain-modeling, ctx-compound, and ctx-compound-refresh; direct edits are fine. Glossary only, not a spec or catch-all.

## Remediation status

`open`, `in_progress`, and `fixed` describe a finding's remediation lifecycle. `in_progress` means remediation is actively owned, so a latest canonical `reproduced` outcome confirms the bug remains without cancelling that ownership. A latest canonical `not_reproduced` outcome sets the finding to `fixed`; `reproduced` otherwise sets it to `open`, including reopening a previously fixed finding.
