---
title: Glossary
description: The normative site-wide terms of Ambercast and the index of literal tokens that translators keep verbatim.
---

Every definition here is normative and concise. Follow each linked owner contract for the complete field, flag, status, or error tables. Planned-only tokens have no current runtime semantics and are not available in current releases.

## Artifact terms {#artifact-terms}

These schema- and resolver-bound definitions govern the core artifact model.

| term | normative definition | owning schema / command | not to be confused with |
| --- | --- | --- | --- |
| plan | A plan is a schema-valid `PlanDocument` whose `inputsDigest` records normalized-prompt provenance and whose body records named targets and executable steps. | `PlanDocument`; [Plan document](/ambercast/spec/plan-document/) | prompt or grounding |
| grounding | Grounding is a schema-valid per-plan cache whose `planDigest` binds step-keyed entries to one Plan. | `GroundingDocument`; [Grounding document](/ambercast/spec/grounding-document/) | Plan or run report |
| artifact | An artifact is a derived plan or grounding companion for an in-tree `.test.md` prompt. | layout resolver; [File layout](/ambercast/reference/file-layout/#companions) | run evidence |
| fingerprint | A fingerprint is an element-grounding value containing the literal `a11y-neighborhood-v2` algorithm and a SHA-256 hash. | `Fingerprint`; [Element fingerprint](/ambercast/spec/fingerprint/) | `planDigest` |
| inputs digest | An inputs digest is the canonical SHA-256 provenance digest of normalized prompt, Plan schema version, generator-template fingerprint, producer-bundle fingerprint, and named targets. | `computeInputsDigest`; [Freshness and digests](/ambercast/spec/freshness/) | `planDigest` |
| plan digest | A plan digest is the canonical SHA-256 of a schema-valid Plan excluding `generatorMeta`, used to bind Grounding. | `computePlanDigest`; [Freshness and digests](/ambercast/spec/freshness/) | `inputsDigest` |
| normalized test prompt | A normalized test prompt removes at most one leading U+FEFF and maps CRLF/lone CR to LF while preserving everything else. | `normalizeTestMd`; [Prompt file format](/ambercast/reference/prompt-format/#normalization) | formatting cleanup |

`PlanDocument` and `GroundingDocument` are strict runtime trust boundaries from which JSON Schema is derived.

## Execution terms {#execution-terms}

These command- and report-bound definitions govern execution, target resolution, and reporting contracts.

| term | normative definition | owning schema / command | not to be confused with |
| --- | --- | --- | --- |
| replay | Replay is `run` executing a plan with its grounding; without `--resolve` it makes zero AI calls. | `ambercast run`; [ambercast run](/ambercast/reference/cli/run/) | heal |
| freshness | Freshness is the provenance condition `check` reports for Plan/Grounding artifacts, not an execution outcome. | `ambercast check`; [Freshness and digests](/ambercast/spec/freshness/) | run success |
| stale | Stale is a completed `check` status for an artifact whose freshness cannot be trusted. | `CompletedCheckResult`; [ambercast check](/ambercast/reference/cli/check/#status-vocabulary) | UI drift |
| drift | Drift is a localized change in an element's accessibility neighborhood that changes its fingerprint. | fingerprint resolver; [Element fingerprint](/ambercast/spec/fingerprint/) | stale Plan provenance |
| heal | Heal is the repair command. Outside `--list`, it requires every target the plan references to set `healReplayIsolation: "idempotent"`, and in CI it also requires `ci.heal: true`. | `ambercast heal`; [ambercast heal](/ambercast/reference/cli/heal/#preconditions); [ambercast heal in CI](/ambercast/reference/cli/heal/#ci) | run grounding fallback |
| target | A target is a named configured browser destination. Each plan step names its target, and `generate` chooses it from the configured targets, using `defaultTarget` when the prompt does not identify one. `run`, `check`, and `heal` take targets from the plan. | `defaultTarget`; [Configuration](/ambercast/reference/configuration/#key-table) | prompt |
| replay isolation | Replay isolation is the target policy `healReplayIsolation`; `idempotent` permits heal and `stateful` rejects it, and heal checks every target the plan references. | target config / `ambercast heal` | Plan target definition |
| report envelope | A report envelope is the versioned command-discriminated structured result returned by a reporting command. | `ReportEnvelope`; [Reports](/ambercast/reference/reports/#envelope) | persisted `report.json` |
| report persistence | Report persistence is the run-envelope state `persisted`, `failed`, or `not-attempted` for the finalized envelope write. | run `ReportEnvelope`; [Reports](/ambercast/reference/reports/#persistence) | semantic test result |
| secret reference | A secret reference is a whole-value string accepted by `SecretRef`, with one or more dot-separated segments of ASCII letters, digits, or underscores after `secrets.`. | `SecretRef`; [Prompt file format](/ambercast/reference/prompt-format/#secret-references) | literal secret |
| consent | Consent is the interactive decision required before `generate` persists a candidate whose secret name is outside `secrets.allow`. | `ambercast generate`; [Manage secrets](/ambercast/how-to/manage-secrets/) | runtime secret-value resolution |
| allowlist | An allowlist is the reviewed set of logical secret names accepted by `secrets.allow` before generation persists a candidate. | configuration / `ambercast generate`; [Configuration](/ambercast/reference/configuration/#secret-consent) | secret sink origins |
| `secrets.allow` | `secrets.allow` is the configuration array of pre-approved logical secret names, or the high-risk `"*"` value that accepts every AI-proposed name without per-name review. | `RawConfig`; [Configuration](/ambercast/reference/configuration/#secret-consent) | `AMBERCAST_SECRET_*` values |
| `SecretNameChoice` | `SecretNameChoice` is the provider-facing strict choice between a projected `allowedName` and a new `nameHint`, both resolved locally before a committed `SecretRef` exists. | `SecretNameChoice`; [Value types](/ambercast/spec/value-types/#shared-types) | committed `SecretRef` |

`stale` belongs to check results and is not a run result status. Heal's idempotent-target check is skipped in list mode.

## Translation invariant registry {#translation-invariant-registry}

This registry is the index of literal tokens that translators keep verbatim across the Reference pages. In a version row, the fourth column holds the `REPORT_SCHEMA_VERSION` recorded in that release's release commit.

| invariant | normative sentence | owner | not to be confused with |
| --- | --- | --- | --- |
| `$id` | `$id` is the public JSON Schema identifier published for each generated schema. | [JSON Schemas](/ambercast/reference/json-schemas/#publication-metadata) | config `$schema` |
| `$schema` | `$schema` is the required identifier field of a present config file and the draft declaration in generated schemas. | `RawConfig`; [Configuration](/ambercast/reference/configuration/#key-table) | `$id` |
| `**` | `**` is the discovery wildcard that crosses path separators. | matcher; [Discovery patterns](/ambercast/reference/discovery-patterns/#pattern-language) | one-segment `*` |
| `--` | `--` ends option parsing and leaves following tokens as literal paths. | CLI parser; [CLI overview](/ambercast/reference/cli/overview/#command-flag-matrix) | a filename beginning `--` |
| `--allow-empty` | `--allow-empty` makes an empty selection permissible for commands that parse it. | CLI parser; [CLI overview](/ambercast/reference/cli/overview/#command-flag-matrix) | `--list` |
| `--allow-headless` | `--allow-headless` lifts view's non-interactive refusal; it is a no-op when the terminal is already interactive. | `ambercast view`; [ambercast view](/ambercast/reference/cli/view/#interactive-gate) | implemented `--headed` |
| `--resolve` | `--resolve` opts run into live AI resolution when grounding is missing; without it, run rejects the miss. | `ambercast run`; [ambercast run](/ambercast/reference/cli/run/#flags) | offline test discovery |
| `--clear` | `--clear` is planned-only and has no accepted current baseline parser semantics. | [ambercast baseline and restore](/ambercast/reference/cli/baseline-restore/#planned-boundary) | file deletion by current commands |
| `--config` | `--config` is command-local and parsed by `generate`, `check`, and `view`. | CLI parser; [CLI overview](/ambercast/reference/cli/overview/#command-flag-matrix) | `AMBERCAST_CONFIG` |
| `--dir` | `--dir` names the directory `ambercast init` scaffolds into, and selects the session root of `ambercast mcp`. | `ambercast init`; [ambercast init](/ambercast/reference/cli/init/#flags); [ambercast mcp](/ambercast/reference/cli/mcp/#flags) | config `testDir` |
| `--dry-run` | `--dry-run` withholds artifact writes for generate and heal. | generate/heal; [ambercast generate](/ambercast/reference/cli/generate/#flags) | `--list` |
| `--force` | `--force` opts the implemented generate command out of fresh-Plan reuse; for `ambercast init` it replaces an existing configuration instead of rejecting it. | `ambercast generate`; [ambercast generate](/ambercast/reference/cli/generate/#flags); [ambercast init](/ambercast/reference/cli/init/#flags) | heal `--yes` |
| `--host` | `--host` selects view's bind address; a concrete IP or `localhost`, never a wildcard. | `ambercast view`; [ambercast view](/ambercast/reference/cli/view/#host-binding) | target `baseUrl` |
| `--json` | `--json` selects serialized structured-report output. `generate`, `run`, `check`, and `heal` accept it. | CLI renderer; [Reports](/ambercast/reference/reports/#envelope) | MCP JSON-RPC |
| `--list` | `--list` is parsed by `generate`, `run`, `check`, and `heal`; each command page owns its listing result semantics. `init`, `view`, and `mcp` do not accept it. | CLI parser; [CLI overview](/ambercast/reference/cli/overview/#command-flag-matrix) | `--allow-empty` |
| `--no-reset` | `--no-reset` is planned-only and has no accepted current run parser semantics. | [ambercast baseline and restore](/ambercast/reference/cli/baseline-restore/#planned-boundary) | `--force` |
| `--port` | `--port` fixes view to a single strict port instead of auto-incrementing through candidates. | `ambercast view`; [ambercast view](/ambercast/reference/cli/view/#port-selection) | config `viewer.port` |
| `--yes` | `--yes` authorizes heal settlement without an interactive confirmation, and skips init's confirmation prompt; neither substitutes for the user's own review. | `ambercast heal`; [ambercast heal](/ambercast/reference/cli/heal/#flags); [ambercast init](/ambercast/reference/cli/init/#flags) | generate `--force` |
| `.ambercast.grounding.json` | `.ambercast.grounding.json` is the exact adjacent Grounding companion suffix. | layout resolver; [File layout](/ambercast/reference/file-layout/#companions) | Plan suffix |
| `.ambercast.plan.json` | `.ambercast.plan.json` is the exact adjacent Plan companion suffix. | layout resolver; [File layout](/ambercast/reference/file-layout/#companions) | Grounding suffix |
| `.baseline` | `.baseline` is planned-only and no current layout resolver derives it. | [ambercast baseline and restore](/ambercast/reference/cli/baseline-restore/#planned-storage-and-freshness) | implemented `.runs` |
| `.runs` | `.runs` is the final segment of the default `runsDir`, not an independently resolved root. | configuration / [File layout](/ambercast/reference/file-layout/#run-artifacts) | companion artifacts |
| `.test.md` | `.test.md` is the exact suffix required for a discovered prompt path to receive layout mappings. | layout resolver; [Prompt file format](/ambercast/reference/prompt-format/#file-identity) | arbitrary Markdown |
| `0.1.0` | `0.1.0` names the 2026-09-03 release in the repository changelog. | [Changelog](/ambercast/reference/changelog/#release-010) | artifact schema version |
| `0.12.0` | `0.12.0` is the current package version documented by this Reference set. | package / [Compatibility](/ambercast/reference/compatibility/#compatibility-table) | report `3.14` |
| `2 > 3 > 4 > 1 > 5 > 0` | `2 > 3 > 4 > 1 > 5 > 0` is the fixed process-exit precedence from strongest to weakest. | exit selector; [Exit codes](/ambercast/reference/exit-codes/#aggregation-priority) | numeric order |
| `@ambercast-secret` | `@ambercast-secret` is rejected legacy prompt syntax and must be removed before regenerating a Plan v3 artifact. | prompt parser; [Migrate secret grants](/ambercast/how-to/upgrade/#migrate-secret-grants) | secret reference |
| `AMBERCAST_AI_PROVIDER` | `AMBERCAST_AI_PROVIDER` supplies the environment provider override. | config environment; [Environment variables](/ambercast/reference/environment-variables/#configuration) | CLI `--ai` |
| `AMBERCAST_CONFIG` | `AMBERCAST_CONFIG` supplies the environment configuration-path override. | config environment; [Environment variables](/ambercast/reference/environment-variables/#configuration) | CLI `--config` |
| `AMBERCAST_ENV_*` | `AMBERCAST_ENV_*` is a namespace withheld from AI-provider children and not a listed Ambercast input. | child runner; [Environment variables](/ambercast/reference/environment-variables/#provider-child-environment) | `AMBERCAST_SECRET_*` |
| `AMBERCAST_SECRET_*` | `AMBERCAST_SECRET_*` resolves secret references and is withheld from AI-provider children. | secret adapter / child runner; [Environment variables](/ambercast/reference/environment-variables/#secrets) | `AMBERCAST_ENV_*` |
| `CI` | `CI` is active when defined, nonempty, and not exactly lowercase `false`. | environment info; [Environment variables](/ambercast/reference/environment-variables/#secrets) | generic truthy parsing |
| `CONFIG_INVALID` | `CONFIG_INVALID` is the structured usage-error code for invalid configuration. | report schema; [Error codes](/ambercast/reference/error-codes/#code-vocabulary) | process exit 2 itself |
| `FS_IO_ERROR` | `FS_IO_ERROR` is the structured environment-error code for filesystem I/O failure. | report schema; [Error codes](/ambercast/reference/error-codes/#code-vocabulary) | any rejected artifact |
| `GitHub Security Advisories` | GitHub Security Advisories is the private vulnerability-reporting channel. | `SECURITY.md`; [Security policy](/ambercast/reference/security-policy/#vulnerability-reporting) | public issues |
| `GroundingDocument` | `GroundingDocument` is the strict schema owning Grounding `schemaVersion`, `planDigest`, and entries. | `GroundingDocument`; [Grounding document](/ambercast/spec/grounding-document/) | `PlanDocument` |
| `INTERRUPTED` | `INTERRUPTED` is the structured environment-error code for interrupted execution. | report schema; [Error codes](/ambercast/reference/error-codes/#code-vocabulary) | assertion failure |
| `JSON-RPC` | `JSON-RPC` carries the implemented MCP server's stdio messages. | [ambercast mcp](/ambercast/reference/cli/mcp/#usage) | CLI `--json` |
| `PlanDocument` | `PlanDocument` is the strict schema owning Plan version, provenance, targets, and steps. | `PlanDocument`; [Plan document](/ambercast/spec/plan-document/) | `GroundingDocument` |
| `SECRET_REF_PATTERN` | `SECRET_REF_PATTERN` is the whole-value anchored regular expression built from `SECRET_REF_SOURCE`. | `SecretRef`; [Prompt file format](/ambercast/reference/prompt-format/#secret-references) | unanchored fragment |
| `a11y-neighborhood-v2` | `a11y-neighborhood-v2` is the only accepted element-fingerprint algorithm literal. | `Fingerprint`; [Element fingerprint](/ambercast/spec/fingerprint/) | Plan schema version 2 |
| `ambercast` | `ambercast` is the package binary name and CLI program. | package / CLI overview | an artifact schema |
| `ambercast baseline` | `ambercast baseline` is planned-only and rejected by the current parser. | [ambercast baseline and restore](/ambercast/reference/cli/baseline-restore/#status) | implemented command |
| `ambercast check` | `ambercast check` is the implemented read-only freshness command. | [ambercast check](/ambercast/reference/cli/check/) | `ambercast run` |
| `ambercast generate` | `ambercast generate` is the implemented Plan-generation command. | [ambercast generate](/ambercast/reference/cli/generate/) | `ambercast run` |
| `ambercast heal` | `ambercast heal` is the implemented guarded artifact-repair command. | [ambercast heal](/ambercast/reference/cli/heal/) | run fallback |
| `ambercast init` | `ambercast init` is implemented and plans four scaffold artifacts. | [ambercast init](/ambercast/reference/cli/init/#usage) | `ambercast generate` |
| `ambercast mcp` | `ambercast mcp` starts the implemented stdio MCP server. | [ambercast mcp](/ambercast/reference/cli/mcp/#usage) | MCP tool name |
| `ambercast restore` | `ambercast restore` is planned-only and rejected by the current parser. | [ambercast baseline and restore](/ambercast/reference/cli/baseline-restore/#status) | implemented command |
| `ambercast review` | `ambercast review` is planned-only even though the runtime report schema contains a review branch. | [ambercast review](/ambercast/reference/cli/review/#status) | schema availability |
| `ambercast run` | `ambercast run` is the implemented deterministic replay command. | [ambercast run](/ambercast/reference/cli/run/) | `ambercast generate` |
| `ambercast view` | `ambercast view` is the implemented read-only local results viewer. | [ambercast view](/ambercast/reference/cli/view/) | `ambercast run` |
| `ambercast_check` | `ambercast_check` is the implemented read-only MCP freshness tool. | [MCP Tools](/ambercast/reference/mcp-tools/#tool-table) | CLI `ambercast check` |
| `ambercast_generate` | `ambercast_generate` is the implemented MCP Plan-generation tool. | [MCP Tools](/ambercast/reference/mcp-tools/#tool-table) | CLI `ambercast generate` |
| `ambercast_heal` | `ambercast_heal` is the implemented MCP repair tool, with preview and token-authorized apply. | [MCP Tools](/ambercast/reference/mcp-tools/#tool-table) | CLI `ambercast heal` |
| `ambercast_job_cancel` | `ambercast_job_cancel` requests cancellation of a job in this server process. | [MCP Tools](/ambercast/reference/mcp-tools/#tool-table) | a CLI command |
| `ambercast_job_status` | `ambercast_job_status` lists jobs or retrieves one job's status and result. | [MCP Tools](/ambercast/reference/mcp-tools/#tool-table) | a CLI command |
| `ambercast_review` | `ambercast_review` is a future MCP tool and is absent from the implemented six-tool server. | [MCP Tools](/ambercast/reference/mcp-tools/#tool-table) | planned CLI review |
| `ambercast_run` | `ambercast_run` is the implemented MCP replay tool. | [MCP Tools](/ambercast/reference/mcp-tools/#tool-table) | CLI `ambercast run` |
| `config.schema.json` | `config.schema.json` is the generated config JSON Schema and npm config-schema export target. | [JSON Schemas](/ambercast/reference/json-schemas/#generated-artifacts) | a config instance |
| `dryRun` | `dryRun` is an input field for the CLI/MCP heal preview request; a completed `HealResult` represents preview with `application: preview-only`, not a `dryRun` field. | heal request / [MCP Tools](/ambercast/reference/mcp-tools/#heal-preview-and-apply) | HealResult representation |
| `fresh-without-grounding` | `fresh-without-grounding` is a completed check status distinct from `fresh`. | check result; [ambercast check](/ambercast/reference/cli/check/#status-vocabulary) | missing Plan |
| `grounding.schema.json` | `grounding.schema.json` is the generated Grounding JSON Schema and npm export target. | [JSON Schemas](/ambercast/reference/json-schemas/#generated-artifacts) | Grounding instance |
| `healReplayIsolation` | `healReplayIsolation` is the target policy whose `idempotent` value heal requires on every target the plan references. | target config / heal | browser mode |
| `inputsDigest` | `inputsDigest` records the five-input Plan provenance digest. | `computeInputsDigest`; [Freshness and digests](/ambercast/spec/freshness/) | `planDigest` |
| `isError` | `isError` classifies implemented MCP tool results, with exit-code mappings and MCP-specific failures. | [MCP Tools](/ambercast/reference/mcp-tools/#tool-table) | test-red status |
| `outputSchema` | `outputSchema` is omitted from every implemented MCP tool definition because the report schema is too large for `tools/list`. | [MCP Tools](/ambercast/reference/mcp-tools/#tool-table) | generated npm JSON Schema |
| `plan.schema.json` | `plan.schema.json` is the generated Plan JSON Schema and npm export target. | [JSON Schemas](/ambercast/reference/json-schemas/#generated-artifacts) | Plan instance |
| `planDigest` | `planDigest` binds Grounding to replay-relevant Plan content excluding `generatorMeta`. | `computePlanDigest`; [Freshness and digests](/ambercast/spec/freshness/) | `inputsDigest` |
| `producerBundleFingerprint` | `producerBundleFingerprint` names producer-contract provenance whose change alters `inputsDigest`. | generate provenance / [Compatibility](/ambercast/reference/compatibility/#regeneration-boundary) | element fingerprint |
| `report.json` | `report.json` is the run-only persisted finalized envelope under an invocation directory. | run / [File layout](/ambercast/reference/file-layout/#run-artifacts) | stdout envelope |
| `reportPersistence` | `reportPersistence` is the run-envelope state of its persistence attempt. | run report; [Reports](/ambercast/reference/reports/#persistence) | test status |
| `review` | `review` is a report-schema command branch, not evidence of an implemented CLI command. | `ReportEnvelope`; [Reports](/ambercast/reference/reports/#result-shapes) | available command |
| `schemaVersion` | `schemaVersion` discriminates a versioned Plan, Grounding, or report contract. | IR/report schemas | package version |
| `stderr` | `stderr` carries CLI usage errors, crash diagnostics, persistence warnings, and MCP startup logs rather than successful report output. | CLI runtime / [ambercast mcp](/ambercast/reference/cli/mcp/#usage) | stdout answer |
| `stdio` | `stdio` is the implemented MCP server transport. | [ambercast mcp](/ambercast/reference/cli/mcp/#usage) | a network port |
| `stdout` | `stdout` carries help/version and completed command reports, while process status is assigned separately. | CLI runtime / [Reports](/ambercast/reference/reports/#envelope) | stderr diagnostics |
| `structuredContent` | `structuredContent` carries a report envelope or Job record in implemented MCP responses. | [MCP Tools](/ambercast/reference/mcp-tools/#tool-table) | CLI JSON text |
| `testIgnore` | `testIgnore` excludes a matching relative path after inclusion. | discovery matcher; [Discovery patterns](/ambercast/reference/discovery-patterns/#selection) | `testMatch` |
| `testMatch` | `testMatch` requires at least one inclusion match for a relative path. | discovery matcher; [Discovery patterns](/ambercast/reference/discovery-patterns/#selection) | `testIgnore` |
| `{{secrets.name}}` | `{{secrets.name}}` exemplifies a whole-value secret reference whose body maps to an environment key. | `SecretRef`; [Prompt file format](/ambercast/reference/prompt-format/#secret-references) | literal credential |

## See also {#see-also}

- [CLI overview](/ambercast/reference/cli/overview/)
- [Configuration](/ambercast/reference/configuration/)
- [Reports](/ambercast/reference/reports/)
- [Error codes](/ambercast/reference/error-codes/)
- [Exit codes](/ambercast/reference/exit-codes/)
- [JSON Schemas](/ambercast/reference/json-schemas/)
- [Environment variables](/ambercast/reference/environment-variables/)
- [MCP Tools](/ambercast/reference/mcp-tools/)

## Components {#components}

`components` separates the fingerprint into a structure hash and name hashes for the parent and immediately adjacent siblings. The structure includes the target's role and name, neighboring roles, and whether each sibling exists.

## Ignored names and slots {#ignored-names}

`ignoredNames` lists neighbor-name slots omitted from cross-run comparison: `parent`, `siblingBefore`, and `siblingAfter`. It never excludes the target's name or the complete fingerprint check immediately before acting.

## Difference kind {#difference-kind}

`difference` classifies a fingerprint mismatch with components: `neighbor-names` means only non-ignored neighboring name hashes differ; `structure` means the structure hash differs. Without components, ambercast omits this classification.

## Saved browser state {#saved-browser-state}

`targets.<name>.storageState` starts `run` and non-list `heal` contexts with saved cookies and localStorage. See [Configuration](/ambercast/reference/configuration/#saved-browser-state) for file validation and command scope. Loading state does not verify authentication.
