# Executable-code trust model

Bugspray stores findings and evidence, including Playwright scripts. A script is a program, not passive evidence. Validation of its schema, file extension, syntax, steps or result does not establish that it is safe.

Keep `BUGSPRAY_ENABLE_REPRO_EXECUTION=0` for ordinary evaluation. Enable execution explicitly with `BUGSPRAY_ENABLE_REPRO_EXECUTION=1` only after reviewing who may submit scripts and the runner's environment. Local repros spawn processes on the Bugspray host; hosted repros run in a Container. Neither is a supported hostile-code sandbox. A process/container boundary does not prevent exfiltration through network access or misuse of supplied authentication state.

Use dedicated low-privilege test accounts, disposable runner infrastructure and narrowly scoped credentials. Limit network reach and permissions outside the application, keep production secrets and unrelated volumes out of runners, and review scripts before execution. An execution timeout or output cap is a reliability control, not a security boundary. Do not accept arbitrary public executable submissions into a trusted runner.

Browser authentication profiles contain sensitive sessions. Their state is kept separately from finding artifacts and must never be copied into a report, fixture or public export. Hosted automatic reauthentication can also hold encrypted test-account credentials. Preserve the encryption keys separately when backing up data, and treat any artifact that might capture a private page as private.

Local loopback mode is for a trusted workstation. It does not establish user separation between processes or people on that machine. Remote binding requires deliberate access control, a reviewed public origin and operator-managed HTTPS. Hosted Cloudflare mode additionally relies on Access, tenant membership, scoped tokens, per-tenant bindings and broker assertions; configure and test those boundaries before offering access.

Suite manifests describe test locators and intended coverage. They never authorize shell commands. Suite execution remains blocked pending trusted CI adapters, valid plans and readiness evidence; see [CI handoff](suite-ci-handoff.md). A registered suite, generated plan or green ingestion response is not evidence that a test ran.
