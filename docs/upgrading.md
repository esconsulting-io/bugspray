# Upgrading and recovery

Record the deployed commit, package/lockfile, configuration, runtime and image digests before upgrading. Review changes to schemas, defaults, provider permissions and supported dependencies. The package version alone does not identify a tested deployment.

## Local Node / SQLite

1. Stop the instance cleanly before making a consistent backup. Preserve the complete private data directory, including SQLite state, artifacts and authentication profiles, plus configuration and any separately stored keys. Do not copy a live SQLite file without accounting for its journal/WAL.
2. Restore that backup into a separate private directory and exercise the candidate there with `QA_SUITE_DATA_DIR` and a free port. Do not run old and new code against the same writable data.
3. Install the candidate with `pnpm install --frozen-lockfile`, run `pnpm build`, and start it with repro execution disabled. Startup initializes/upgrades the local schema. Verify findings, artifacts and catalog records before enabling optional providers or runners.
4. Keep the pre-upgrade backup until recovery has been tested. A successful startup is not a complete restore test.

Do not run the hosted D1 migration commands against SQLite. Local initialization and hosted migrations are separate paths. Never delete `data/` to resolve an upgrade failure.

## Hosted D1 / R2

The operator must review all migrations between the installed and candidate commits, including required code/schema ordering. Back up D1, private R2 objects, tenant configuration, broker state and required encryption/recovery keys. Verify restore into isolated resources and verify both data and artifact access. A database-only export cannot recover missing objects or lost keys.

Before upgrading a checkout that still tracks operator manifests, preserve them into a verified private store using the [deployment preservation procedure](deployment.md). The distributable tree omits actual tenant/broker manifests. Existing deployments must select their private store explicitly with `BUGSPRAY_OPERATIONS_DIR`; a local metadata copy is not proof that live keys or managed backups can be recovered. Use the deployment's explicit private manifest paths and deployment procedure. Apply hosted migrations intentionally as a separate operator action; validate the exact candidate on a non-customer canary before tenant rollout. Do not infer migration completion or launch eligibility from a build or Worker bundle check. Review any migration exception's approved scope and expiry before using it.

## Rollback

Keep the previous application and runner image digests available, but do not assume old code can read a newer schema. Prefer a schema-compatible code rollback or a reviewed forward repair. Restoring a backup can discard writes made after that backup; an operator must decide how to reconcile them before replacement. Do not automatically reverse DDL or delete additive tables on rollback. Verify restored findings, artifacts, profiles and integrations with execution/provider mutations disabled first.
