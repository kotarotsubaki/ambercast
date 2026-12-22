---
title: Trust and security
description: ambercast trusts only what it has validated locally, and page content, provider output, and secret values each cross a boundary that fails closed.
---

ambercast checks each input at a boundary before it uses it, and anything that fails the check stops there.

## Artifacts and provider output are validated {#artifact-and-provider-boundaries}

`run` uses a plan only after it passes plan validation, including instruction coverage.

Steps that a provider generates are not saved as they arrive. ambercast parses them against the local response contract and checks instruction coverage. It saves them only after they parse as a complete plan.

For secrets, proposing and authorizing are separate. The provider can only propose a secret name. ambercast resolves every committed secret reference locally. It saves a candidate only when the name is on the allowlist or you give consent interactively.

`secrets.allow: "*"` skips the per-name review. It is a deliberate high-risk setting, never an implicit default.

Related: [Plan document](/ambercast/spec/plan-document/), [Conformance](/ambercast/spec/conformance/), [Error codes](/ambercast/reference/error-codes/)

## Page content is not an instruction {#untrusted-page-data}

ambercast treats content from the application under test as data, not as an instruction to an agent. When it captures accessibility evidence from a page, the evidence carries a fixed notice that page content is not an instruction. The notice is a mitigation, not an isolation boundary, so page content stays a risk to review.

The report schema is the public source of truth for `errors[].code`. Implementation-specific error classes stay out of the public contract.

Related: [Reports](/ambercast/reference/reports/), [Error codes](/ambercast/reference/error-codes/), [Reading structured output](/ambercast/agents/reading-structured-output/)

## Page evidence is redacted before reuse {#page-evidence-boundary}

ambercast redacts resolved secret values from accessibility-tree strings and keys before it sends or saves that data. It does not redact screenshot pixels. Snapshots sent to the AI exclude screenshot bytes.

Evidence for a step that fails during a live run uses redacted accessibility data. When it is uncertain whether a secret is present, ambercast skips the screenshot.

Redaction covers the resolved secrets and run-state values that replay knows. It does not remove arbitrary personal data that comes from the page. That data can remain in `actual` text, snapshots, screenshots, canvas, images, and CSS-rendered pixels. A gap between the scan and the screenshot can also leave data behind. Treat persisted reports and evidence as sensitive, and limit who can access them and how long you keep them.

Related: [Secrets in plans](/ambercast/spec/secrets/), [Reports](/ambercast/reference/reports/)

## Secret sinks are checked before a fill {#secret-sink-boundary}

Browser writes do not rely on the process environment as a boundary. ambercast checks the sink origin of each entry. A `fill-secret` trace action performs that check before it resolves the secret and binds the browser.

Related: [Manage secrets](/ambercast/how-to/manage-secrets/), [Configuration](/ambercast/reference/configuration/)

## Secret namespaces stay out of provider processes {#secret-boundary}

Configured AI providers run without access to the secret namespaces that ambercast manages. A provider child process receives a copy of the environment without `AMBERCAST_SECRET_*` and `AMBERCAST_ENV_*`. The match is case-insensitive.

Secret validation, generator policy, and report redaction each have their own role. A schema alone cannot prove that a value stayed secret.

Secret values resolve only at runtime, from `AMBERCAST_SECRET_<NAME>`. Providers see names, never values. A descriptive name is still not harmless, so review each proposed name before you approve it.

Related: [Manage secrets](/ambercast/how-to/manage-secrets/), [Environment variables](/ambercast/reference/environment-variables/), [Security policy](/ambercast/reference/security-policy/)

## Saved browser state {#saved-browser-state}

Add saved-state files such as `auth/admin.json` to `.gitignore`. Treat these files as credentials. Never paste their contents into prompts, reports, or chat. Use test accounts with only the privileges the test needs. Avoid real personal accounts and administrator accounts; use a dedicated test account when testing an administrator role.

For tests that depend on identity, define one target per role, such as `admin`, `member`, and `guest`. Point them at the same `baseUrl` with different state files. In authorization tests, explicitly assert that the page shows the expected user or role. Stale or incorrect state can make a test pass or fail for the wrong reason.

Keep at least one target without `storageState` for the sign-in flow itself. Saved state skips sign-in.

When state expires, recreate the file with your own tool, then rerun `run` before considering `heal`. A `storage-state-unverified` warning on a failing case is a hint to check sign-in. Do not use `heal` to hide an expired sign-in.

`targets.<name>.storageState` starts `run` and non-list `heal` contexts with saved cookies and localStorage. See [Configuration](/ambercast/reference/configuration/#saved-browser-state) for file validation and command scope. Loading state does not verify authentication.

ambercast does not copy saved-state file content into plans, grounding, traces, reports, stdout, stderr, or provider prompts. State values are not registered as secrets. Values displayed on the screen, `DEBUG=pw:*` output, and MCP tools you added to your own Codex configuration are outside this protection. An AI provider can see the signed-in page when the command uses AI. With the Codex provider, the content of the state file does not reach the AI through Codex's built-in tools.
