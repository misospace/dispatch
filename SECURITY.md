# Security Policy

## Reporting a vulnerability

Report suspected security vulnerabilities privately through **GitHub Private
Vulnerability Reporting**, which is enabled for this repository: open the
repository's **Security** tab and choose **Report a vulnerability**.

Do not open a public issue, discussion, or pull request with exploit details,
and do not disclose details publicly until a coordinated disclosure date has
been agreed where practical.

Reports are acknowledged within **3 business days** and receive an initial
triage or status response within **7 business days**. Remediation and
disclosure are coordinated privately with the reporter. Resolution time
depends on severity and complexity, so no fixed patch deadline is promised.

## Supported versions

- The `main` branch is supported.
- The most recent published Dispatch release is supported; older releases are
  not guaranteed security fixes.

## Scope

Dispatch is a harness-agnostic Kanban and work dispatch layer for AI agents.
It turns GitHub Issues and PR follow-ups into claimable queues, tracks agent
runs, and keeps an audit trail. GitHub is the authoritative source for issue
and PR data. Dispatch stores cached issue metadata, project metadata, agent
runs, and audit logs in Postgres.

Reports that cross a security boundary are in scope, for example:

- authorization bypass or privilege escalation in the web API or agent run
  flows;
- leakage of GitHub tokens, app credentials, or database credentials into
  logs, audit records, or API responses;
- an agent run identity exceeding its intended authority, such as merging,
  pushing to a protected branch, or acting outside its claimed task;
- audit trail tampering or forgery that hides who ran what;
- untrusted issue or PR content crossing a boundary into privileged
  execution.

The distinction is impact, not whether an LLM was involved. Model output with
no boundary bypass is not a security vulnerability. Content that crosses an
authorization, credential, or audit boundary is.

## Not security vulnerabilities

These belong in normal GitHub issues instead:

- poor model output or generated code with no boundary bypass;
- ordinary CI failures;
- feature requests;
- ordinary bugs with no security impact.
