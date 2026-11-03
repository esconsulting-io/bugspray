# Catalog discovery setup review

Catalog → Test suites → Set up discovery / Discovery settings now opens a modal using the existing Catalog components. Paper file 01M6GCR348J80MVS050BGNSC82, expanded-flow page, artboards26–27 add the setup and disconnected states. Existing approved screens are unchanged apart from the setup entry point. Screenshots here use synthetic fixtures, with no real GitHub provider or credentials.

The modal reuses the existing GitHub connection, selects an active product and repository-relative manifest path, and persists an administrator-controlled workspace setting. Read-only users can inspect it. Deployment defaults remain effective until the first save; disabling preserves prior binding and immutable snapshots. A changed GitHub connection blocks discovery until an administrator reviews and saves a new binding. Version checks reject stale concurrent writes.

Provider and webhook warnings describe missing deployment prerequisites. Saving a binding does not verify live GitHub permissions, create a manifest, or run tests. Suite declarations remain repository-owned and imports remain exact-candidate snapshots.

Hosted rollout requires migration0046_suite_discovery_settings.sql before this application version. Local startup initializes it automatically. No hosted migration or live discovery activation was performed.

Validation: production build and both TypeScript targets; new SQLite and actual local D1 persistence/concurrency/import contracts; hosted password-admin/service-token/read-only/reviewer authorization and origin checks; existing import contract; complete catalog checks; strict duplicate scan. Browser tests cover save/disable, failure-preserved drafts, product pagination, settings navigation, read-only access, loading/retry,390px overflow and scrollable dialog with reachable footer. Root also clicked through an isolated real local server: selected a synthetic product, saved, saw overview update, and reopened to verify persistence. Existing overview overlap regression remains included.

Review runtime: http://127.0.0.1:3783/suite-inventory; isolated /tmp/bugspray-discovery-review database; example/catalog-review repository and Records workspace product, no provider credentials. Use Discovery settings to inspect the configuration. Full-suite unrelated API reproducibility issue from the prior redesign remains documented in ../catalog-visual-review.md; this task runs the relevant catalog and discovery suites.
