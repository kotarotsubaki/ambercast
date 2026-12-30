---
title: Reports
description: Report envelope, per-command result shapes, error details, and persistence rules for ambercast structured JSON reports.
---

Each command can emit one JSON report with run metadata, a summary, errors, and command-specific results.

## Envelope {#envelope}

All objects in the public report schemas are strict and reject unknown fields. The schema defines a `review` branch, but the CLI has no `review` command.

| field | type and contract |
| --- | --- |
| `schemaVersion` | literal `3.16` |
| `command` | `generate`, `run`, `check`, `heal`, or `review` |
| `startedAt` | UTC string shaped `YYYY-MM-DDTHH:mm:ssZ` |
| `durationMs` | non-negative integer |
| `summary` | strict object with non-negative integers `total`, `passed`, `failed`, `errored`, `skipped` |
| `errors` | array of `ReportError` |
| `results` | command-specific result array |
| `reportPersistence` | `run` only: `persisted`, `failed`, or `not-attempted` |

## Result shapes {#result-shapes}

The `results` array depends on the command. The next sections list each branch, including the ones only the schema defines.

## Generate results {#generate-results}

Every `GenerateResult` branch is strict. The optional fields listed are the only extra fields a branch allows.

| status | required fields | optional fields | forbidden fields |
| --- | --- | --- | --- |
| `generated` | `id`, `file`, `planFile`, `dryRun: false`, `ambiguities: JSON[]`, `secrets` | `durationMs`, `aiCalls`, `warnings` | — |
| `would-generate` | `id`, `file`, `planFile`, `dryRun: true`, `ambiguities: JSON[]`, `secrets` | `durationMs`, `aiCalls`, `warnings` | — |
| `skipped-fresh` (`dryRun: true`) | `id`, `file`, `planFile`, `dryRun: true`, `secrets` | `durationMs`, `aiCalls`, `warnings` | `ambiguities` |
| `skipped-fresh` (`dryRun: false`) | `id`, `file`, `planFile`, `dryRun: false` | `durationMs`, `aiCalls` | `ambiguities`, `secrets`, `warnings` |
| `listed` | `id`, `file`, `dryRun: false` | — | `planFile`, `ambiguities`, `durationMs`, `aiCalls` |
| `failed` | `id`, `file`, `dryRun: boolean` | `durationMs`, `aiCalls` | `planFile`, `ambiguities` |
| `skipped` | `id`, `file` | — | `planFile`, `dryRun`, `ambiguities`, `durationMs`, `aiCalls` |

The AI provider can list assumptions that the prompt does not state, in an optional string array named `assumptions`. On `generated` and `would-generate` results, `generate` adds each nonblank assumption to `warnings` as `{ kind: 'generator-assumption', message }`. Assumptions never stop `generate` or `heal`.

The plan may fail to establish a browser state the prompt requires. In that case, ambercast asks the generator for an assumption starting with `Not covered by this plan: `. The AI writes the assumption, so the wording can vary.

For example, the prompt might require a signed-out state after signing in on the same target.

This AI hint can be missing or wrong. It leaves the result and exit code unchanged. Ambercast keeps the hint out of the plan, so it appears in neither a `skipped-fresh` result nor `run`.

[Configure a separate target](/ambercast/how-to/configure-targets/) for the other state. In the prompt, name that target for both the navigation and the check, and check for something visible only in that state. If the prompt leaves a step's target unspecified, ambercast may use `defaultTarget` for that step.

The human-readable output prints `warning: <message>`, indented by two spaces, right after the result line. If an assumption matches secret detection, ambercast replaces it with `An assumption was omitted because it looked like a secret.`.

ambercast does not store assumptions in the plan. A re-run on a fresh plan returns `skipped-fresh` with no assumption warnings. Pass `--force` to regenerate and see the assumptions again. Regeneration is non-deterministic.

On `generated` and `would-generate` results, `ambiguities` is always `[]`. A provider's `ambiguities` means only that a step's target cannot be assigned.

For a single target, ambercast retries a response with nonempty `ambiguities` as `AI_RESPONSE_INVALID`, and exits 3 when the retries run out. An unresolved assignment across several targets still produces `PROMPT_AMBIGUOUS` and exit 2.

A consumer that validates warning kinds as a closed union needs the report 3.11 schema.

## Run results {#run-results}

Every `RunResult` branch is strict.

| status | required fields | optional fields | forbidden fields |
| --- | --- | --- | --- |
| `passed` / `failed` / `error` | `id`, `file`, `planFile`, `durationMs`, `steps`, `sessions`, `explanation` | `aiCalls`, `replayReadiness`, `warnings` | — |
| `listed` | `id`, `file` | — | `planFile`, `durationMs`, `steps`, `explanation`, `aiCalls` |
| `skipped` | `id`, `file` | — | `planFile`, `durationMs`, `steps`, `explanation`, `aiCalls` |

`run` emits `replayReadiness` for every case that obtained a valid, fresh plan, including `failed` and `error` cases. Cases that stop before obtaining that plan and `heal` rows omit it.

`ready` means the grounding file contains the entries needed for replay without AI. It does not cover page changes that make those entries stop matching. The inspected steps are click, press, fill, fill-secret, capture, and ai; a plan with none of these is `ready`.

| `status` | other fields |
| --- | --- |
| `ready` | none |
| `not-ready` | `reason`: `grounding-missing`, `grounding-invalid`, `grounding-stale`, or `grounding-unreadable` |
| `not-ready` | `reason: 'steps-unresolved'` and a nonempty `steps` array in plan order |

Each `steps` item is `{ id, reason }`. The reason is `no-entry` for a missing entry, `entry-mismatch` for an incompatible kind or intent, or `trace-uncovered` for an AI trace that replay cannot use. Such a trace lacks the required verification, or one of its navigate URLs contains double braces that ambercast does not replace. The assessment looks only at stored content, so it does not guarantee that `--resolve` can record the step again.

The assessment uses the file read again after grounding write-back processing. A `not-ready` result adds `unsavedReason: 'write-back-not-allowed'` only when changes needed saving but write-back permission prevented it. A write failure instead appears as a case error and does not add this field.

`replayReadiness` is optional in the schema. Reports from 3.11 and earlier remain readable without it. Readiness changes neither the case verdict nor the exit code.

### Assertions that already held before actions {#assertion-warnings}

On `run` results, `warnings` identifies an assertion that already held before the preceding actions as `{ kind: 'assert-held-before-actions', stepId }`. The `stepId` names an assert that also passed during execution. That assertion may not verify the effect of the actions between the previous check and this one.

The warning itself changes neither the verdict nor the exit code, so a passing assertion still passes. To improve the assertion, check something that becomes true only when the action takes effect, such as text that appears only afterwards. See the [prompt examples](/ambercast/how-to/write-effective-prompts/#quote-new-text).

A check block is a sequence of consecutive asserts. An interval starts after the preceding check block and ends at the end of the next block; the first interval starts at the case's beginning. A capture separates check blocks but does not count as an action.

If an interval contains click, press, fill, fill-secret, navigate, or an ai step, ambercast evaluates each assert in its final check block once before the first action. This covers text-visible, element-visible, text-equals, url-matches, and element-count. It excludes checks inside AI steps and intervals without actions.

Observation only reads the page and does not add or change actions, AI calls, events, or saved artifacts. If the target's session has not started, ambercast skips observation without starting it. Unavailable observations and expected values that differ after variable expansion at execution time produce no warning.

The behavior is the same with and without `--resolve`. Replays inside heal do not observe assertions, and heal rows do not carry this warning. The `generator-assumption` warnings on `healed` rows are separate.

Cases that obtain a valid, fresh plan include `warnings`, with an empty array when none apply. Cases that later fail or error retain warnings for assertions that already passed, in plan order. Cases that stop before obtaining the plan omit the field.

The schema makes `warnings` optional. Older reports without it remain readable. Human-readable output prints one line per warning below the case row, before any replay-readiness guidance.

```text
  warning: <stepId>: this assertion already held before the preceding actions ran, so it may not verify their effect
```

The warning has these limits:

- Valid checks that state stays unchanged, such as navigating to the same page again, can also trigger it.
- Observation happens only before the interval's first action. If an assertion becomes true midway through the interval, it triggers no warning even if it misses a later action's effect.
- Unfinished rendering from a preceding action can cause observation to miss a warning.
- Observation can delay the start of later steps. In apps that change over time, an action on a briefly visible target can fail because of this delay.

## Check results {#check-results}

Every `CheckResult` branch is strict.

| status | required fields | optional fields | forbidden fields |
| --- | --- | --- | --- |
| `fresh` | `id`, `file`, `planFile`, `reason` | `groundingFile`, `artifactFile`, `replayReadiness` | — |
| `stale`, `orphaned-plan`, `orphaned-grounding`, `missing-plan`, `missing-grounding`, `stale-grounding`, `invalid-grounding`, `fresh-without-grounding` | `id`, `file`, `planFile`, `reason` | `groundingFile`, `artifactFile` | — |
| `invalid-artifact-name` | `id`, `file`, `artifactFile`, `reason` | — | `planFile`, `groundingFile` |
| `listed` | `id`, `file` | — | `planFile`, `reason`, `groundingFile`, `artifactFile` |
| `skipped` | `id`, `file` | — | `planFile`, `reason`, `groundingFile`, `artifactFile` |

Only `fresh` rows carry `replayReadiness`. The value is `{ status: 'ready' }` or an object with `status: 'not-ready'`, `reason: 'steps-unresolved'`, and `steps`. The `steps` shape matches [Run results](#run-results). `check` never emits `unsavedReason`. Other statuses, including `fresh-without-grounding`, omit `replayReadiness`.

## Heal results {#heal-results}

Report 3.16 requires `repairProposal` on each completed `heal` row. `listed` and `skipped` rows carry identity fields only. Errors without a result row carry no proposal.

`repairProposal.application` is `planned`, `applied`, `partially-applied`, or `none`. `changes` describes the difference between the starting and final contents. In a preview, it covers files scheduled for writing. After apply, it covers files that ambercast wrote.

Each change has a project-relative `targetArtifact`, a `kind`, a `reasonCode`, `changeFacets`, `before`, and `after`. A `step-replacement` requires `stepId`. A `trace-update` includes `stepId` when the change affects one step.

`before` and `after` report counts or action kinds. An omitted summary has `availability: omitted` and a `reason`.

| Row `application` | Proposal `application` | `explanationCode` |
| --- | --- | --- |
| `preview-only` | `planned` | `changes-available` with a summary, `proposal-unavailable` with empty `changes` |
| `applied` | `applied` | `changes-available` with a summary, `proposal-unavailable` with empty `changes` |
| `partially-applied` | `partially-applied` | `partial-apply-failed` |
| `apply-failed` | `none` | `apply-failed` |
| `declined` | `none` | `declined` |
| `not-applied-interrupted` | `none` | `interrupted` |
| `no-artifact-change`, `not-eligible` | `none` | `no-accepted-change` |

A partial write retains `partial-apply-failed` even when `changes` is empty.

| Kind | Reason code | Summary |
| --- | --- | --- |
| `grounding-update` | `grounding-mismatch` | Changed grounding entries (`changedEntryCount`) |
| `step-replacement` | `step-failure` | Action kind (`actionKinds`) |
| `plan-regeneration` | `plan-unusable` | Number of plan steps (`stepCount`) |
| `trace-update` | `trace-mismatch` | Changed trace mappings (`mappedStepCount`) |

Every completed `HealResult` branch requires `id`, `file`, `planFile`, `status: completed`, `durationMs`, `steps`, `sessions`, and `explanation`. `aiCalls` is optional.

Only a `healed` row can carry the optional `warnings`, which holds `generator-assumption` items from the `assumptions` of the accepted Stage 3 candidate. Other heal results forbid `warnings`. Assumptions do not fail Stage 3.

| repairOutcome | allowed application | allowed stopReason |
| --- | --- | --- |
| `healed` | `applied`, `preview-only`, `declined`, `not-applied-interrupted`, `apply-failed`, `partially-applied` | `settled`, `attempt-limit`, `deadline` |
| `partially-healed` | `applied`, `preview-only`, `declined`, `not-applied-interrupted`, `apply-failed`, `partially-applied` | `settled`, `attempt-limit`, `deadline` |
| `unresolved` | `no-artifact-change`, `not-eligible` | `settled`, `attempt-limit`, `deadline` |
| `no-changes-needed` | `no-artifact-change` | `settled` |
| `listed` | identity-only: `id`, `file`, `status` | forbidden: `application`, `stopReason`, `planFile`, `durationMs`, `steps`, `explanation` |
| `skipped` | identity-only: `id`, `file`, `status` | forbidden: `application`, `stopReason`, `planFile`, `durationMs`, `steps`, `explanation` |

When Stage 3 rejects a full-plan candidate because its set of logical secret names changes, the completed result has `stage3Rejection: { reason: "secret-set-changed", added: SecretName[], removed: SecretName[] }`. The rejection is hard. No artifact is committed, and you must regenerate with consent instead of silently reassigning the candidate.

Every completed branch can also carry `repairTrace`, an ordered diagnostic array of the case's Stage 1, Stage 2, and Stage 3 attempts. Each entry is strict, so fields from another stage or outcome are not allowed.

| stage | outcome | other fields |
| --- | --- | --- |
| `stage1` | `accepted`, `no-advance` | `stepId` |
| `stage1` | `not-eligible` | `stepId`, `reason`: one of `frontier-out-of-range`, `mode-none`, `trace-current`, `no-confirming-step`, `no-confirms` |
| `stage2` | `accepted` | `stepId` |
| `stage2` | `rejected` | `stepId`, `reason`: one of `provider-error`, `response-shape`, `id-mismatch`, `secret-name-invalid`, `coverage-invalid`, `obligation-mismatch`, `literal-secret`, `no-advance`, `intent-invalid` |
| `stage3` | `accepted` | — |
| `stage3` | `not-passing` | `firstFailureIndex` |
| `stage3` | `failed` | optional `code` |
| `stage3` | `secret-set-rejected` | — |

A phase that admission denies adds no `repairTrace` entry. It shows up only through the case's `stopReason: "attempt-limit"` or `"deadline"`. Interrupted work never reaches a completed result. It is reported as `skipped`, so it has no `repairTrace` entry and no `stopReason`.

## Result statuses {#result-statuses}

Step and review results share these branches.

| branch | required fields | optional fields |
| --- | --- | --- |
| `step` | `id`, `type: action/assert/capture/ai`, `target`, `status: passed/failed/error/skipped` | `variable` on capture only, `kind: assertion/environment`, `expected`, `actual`, `screenshot`, `screenshotOmitted: secret-detected`, `observed`, `binding` |
| `observed` | `note`: the fixed `OBSERVED_NOTE`, `accessibilitySnapshot` | — |
| `review sufficient / insufficient` | `id`, `file`, `planFile`, `concerns[]` | — |
| `review skipped` | `id`, `file`, `status: skipped` | — |

After local verification, an action or capture step can carry `binding: { provenance: "grounding" | "quoted-match" | "ai-proposed", confirmed: boolean, quoteWaitMs?: non-negative integer, aiProposalMs?: non-negative integer, ignoredNames?: FingerprintNameSlot[] }`. For `grounding`, `confirmed` is always `true`, because the binding came from an entry confirmed in an earlier run. It does not mean the entry was written in this run. For `quoted-match` and `ai-proposed`, it holds the value at case end. The timing fields appear only when those stages ran. Earlier binding failures report a case error instead.

When every case step passes, `confirmed` is also `true` for the remaining action and capture bindings. This value remains `true` even if write-back is disallowed or fails. It does not guarantee that the grounding file was updated.

Every executed run result and every completed heal result has a `sessions` entry for each target in the plan. Each value is `{ surface: "web", executor: { kind: "playwright", browser: "chromium" }, state }`, where `state` is `not-opened`, `closed`, or `close-failed`. `not-opened` means the target's launch returned no session, including when execution stopped before its first step. A failed close leaves the case status unchanged.

## Review concerns {#review-concerns}

A review reports its findings as concerns on the plan.

| field | type |
| --- | --- |
| `stepId` | string |
| `concern` | string |
| `suggestion` | string |

## Errors {#errors}

A report error is a strict object scoped to the whole run or to one case. Every entry has `scope`, `kind`, `code`, and `message`. `hint` is optional for every code, and a case-scoped entry also has a non-whitespace `caseId`. Only the sixteen codes below have a `details` field. It is required for `STORAGE_STATE_INVALID` and optional for the other fifteen.

Where `attempts` appears, it is `Array<{ attempt: integer 1–5, code: ReportErrorCode }>`. A `SecretRef` has the syntax `{{secrets.<identifier>(.<identifier>)*}}`.

| code | `details` shape |
| --- | --- |
| `AGENTIC_STEP_FAILED` | `{ stepId: non-whitespace string, actions: non-negative integer, assertions: non-negative integer, passedAssertions: non-negative integer, failedAssertions: non-negative integer, targetRejections: non-negative integer, lastFailedAssertion?: { check: "text-visible" \| "element-visible" \| "text-equals" \| "url-matches" \| "element-count", expected: string } }` Case scope only. The counters describe completed tool calls. |
| `CASE_ABORTED` | `{ reason: "run-reference-invalid" \| "run-value-missing" \| "secret-fill-incomplete" \| "agentic-no-terminal-evidence" \| "agentic-coverage-inexact" \| "agentic-proof-invalid" \| "grounding-secret-contaminated" \| "grounding-snapshot-invalid", stepId: string }` Case scope only. `reason` has eight defined values. |
| `AI_RESPONSE_INVALID` | `{ issues: Array<{ code: instruction-coverage, element-intent, or confirms issue code \| "text-equals-self-quote" \| "invalid-json" \| "schema-mismatch" \| "secret-allowed-name-not-projected" \| "secret-conflicting-target-names", path: Array<string or non-negative integer>, stepId?: StepId }>, attempts?: ... }` The `confirms` issue codes are `confirms-unknown-step`, `confirms-not-earlier`, `confirms-not-action`, and `confirms-duplicate`. The last two non-`confirms` issue codes always carry `stepId`. |
| `SECRET_LITERAL_REJECTED` | `{ detector: credential-prefix-sk \| credential-prefix-ghp \| credential-prefix-aws-access-key \| high-entropy-token \| embedded-secret-reference, path: non-whitespace string, attempts?: ... }` |
| `SECRET_ENV_VAR_COLLISION` | `{ envVar: non-whitespace string, refs: SecretRef[] }` `refs` has at least two entries. |
| `SECRET_CONSENT_REQUIRED` | `{ reason: "consent-required" \| "declined" \| "not-interactive", secrets: Array<{ name: SecretName, stepId: StepId, envVar: non-whitespace string, reason: string }> }` The inner `reason` can be any string. |
| `SECRET_SYNTAX_REJECTED` | `{ occurrences: Array<{ line: positive integer, column: positive integer, kind: "grant-line" \| "reference" }> }` |
| `BROWSER_LAUNCH_FAILED` | `{ reason: "executable-missing" \| "launch-failed", engine: non-whitespace string }` |
| `EXECUTOR_UNSUPPORTED` | `{ target: non-whitespace string, executor: non-whitespace string, reason: "surface-mismatch" \| "capability-missing", missing: UiCapability[], surface?: { target: "web", executor: non-whitespace string } }` |
| `PROMPT_AMBIGUOUS` | `{ ambiguities: integer at least 1 }` Case scope only. |
| `AI_EXECUTOR_UNAVAILABLE` | `{ attempts?: ... }` |
| `UNEXPECTED_CRASH` | `{ cause: { name: "Error" \| "TypeError" \| "RangeError" \| "SyntaxError" \| "ReferenceError" \| "AbortError" \| "TimeoutError" } }` |
| `FS_IO_ERROR` | `{ partiallyWritten: Array<"plan" \| "grounding"> }` Case scope only. |
| `STORAGE_STATE_INVALID` | `{ target: non-whitespace string, reason: "missing" \| "unreadable" \| "invalid-json" \| "invalid-shape" \| "unsupported-content" \| "apply-failed" }` Case scope only. Required. |
| `PROMPT_PATH_INVALID` | `{ path: non-whitespace string, reason: "outside-test-dir" \| "not-test-md" \| "no-name" }` |
| `GROUNDING_UNRESOLVED` | `{ stepId: string, reason: "missing" \| "recoverable-miss" \| "no-candidate" \| "ambiguous" \| "proposal-rejected" \| "candidate-changed", proposalOutcome?: "none" \| "ambiguous" \| "found", proposalRole?: string, proposalName?: string, proposalMatchCount?: non-negative integer, rejection?: "not-unique" \| "snapshot-invalid" \| "fingerprint-unavailable" \| "role-mismatch", difference?: "neighbor-names" \| "structure", changedNames?: FingerprintNameSlot[], verification?: "fingerprint-mismatch" \| "element-not-found" \| "ambiguous-match" \| "snapshot-invalid" \| "secret-contaminated", suggestedFix?: "make-target-unique" \| "specify-element-kind" \| "check-page-state" }` For an element step, `missing` means no grounding entry exists, and `recoverable-miss` means an existing entry does not match the current page. See the tables below for the additional optional fields. |

The additional `GROUNDING_UNRESOLVED` diagnostics appear only when initial target selection fails. At this stage, AI can propose an element, or a quotation can uniquely identify a candidate without an AI call.

| Optional field | Meaning |
| --- | --- |
| `proposalOutcome` | The AI response type: `none` means no candidate, `ambiguous` means an ambiguous response, and `found` means a proposal. |
| `proposalRole`, `proposalName` | The role and name of the element proposed by AI, using the AI response values. An empty name still appears. ambercast redacts secret values and run variable values. |
| `proposalMatchCount` | The number of page matches for the proposal, as a non-negative integer including 0. |
| `rejection` | Why ambercast rejected the proposal: `not-unique` means no unique match; `snapshot-invalid` means an invalid page snapshot. `fingerprint-unavailable` means no candidate fingerprint; `role-mismatch` means the role does not fit the intent. |
| `verification` | The re-observation result when the target changes immediately before the action. Values match grounding refresh reasons: `fingerprint-mismatch`, `element-not-found`, `ambiguous-match`, `snapshot-invalid`, or `secret-contaminated`. |
| `suggestedFix` | A recommended next action based on the page ambercast observed. |

In the next table, “proposal fields” means `proposalOutcome: "found"`, `proposalRole`, and `proposalName`.

| Stop point | Additional fields |
| --- | --- |
| AI returns no candidate or an ambiguous response | `proposalOutcome` set to `none` or `ambiguous`. Includes `suggestedFix` when ambercast can evaluate matches. |
| The AI proposal has no unique page match | Proposal fields, `rejection: "not-unique"`, `proposalMatchCount`, and `suggestedFix`. |
| The page snapshot is invalid when matching the AI proposal | Proposal fields and `rejection: "snapshot-invalid"`. |
| The candidate fingerprint is unavailable or its role does not fit the intent | `rejection: "fingerprint-unavailable"` or `rejection: "role-mismatch"`. Proposal fields also appear if AI proposed the candidate. A role mismatch adds `suggestedFix: "check-page-state"`. |
| The target changes during re-observation immediately before the action | `verification`. Proposal fields also appear if AI proposed the candidate. |

Candidates selected uniquely from a quotation have no proposal fields. Human-readable CLI output and viewer errors display existing fields after `stepId` and `reason` in this order: `proposalOutcome`, `proposalRole`, `proposalName`, `proposalMatchCount`, `rejection`, `verification`, and `suggestedFix`.

ambercast selects the hint for each case from the reason and available details. After an AI response of `none` or `ambiguous`, ambercast checks the quoted text on the last valid observation used to select the target.

It narrows matches by the requested role when the intent specifies one. Without a quote, the match count is zero.

For `not-unique`, ambercast uses the matches for the proposed name and role.

Two or more matches with the same role give `make-target-unique`. Matches across roles give `specify-element-kind`.

When the role of an AI proposal differs from the role the intent asks for, two or more matches give `check-page-state` instead. The hint is then the one for a role mismatch.

An AI answer of `none` or `ambiguous` with fewer than two matches gives `check-page-state`. An AI proposal with zero matches also gives `check-page-state`.

The field is absent for `missing`, `recoverable-miss`, and `candidate-changed`.

For `candidate-changed`, a `verification` of `fingerprint-mismatch` or `element-not-found` suggests retrying with `ambercast run --resolve` from the case's first step. With any other value or no `verification`, the hint asks you to check the error details and quote the text as shown on the page if the failure repeats.

If quote matching fails, ambercast keeps `details` and the hint for the reason. It omits only `suggestedFix`. If `details` fail validation, ambercast omits the entire `details` object and uses the default `ambercast run --resolve` hint.

`heal` reports can also carry these details and hints.

The `reason` vocabulary and exit codes stay the same; recoverable fingerprint differences have the messages and hints below. Other `GROUNDING_UNRESOLVED` details, such as those for `missing`, also stay the same.

For `AI_RESPONSE_INVALID`, the issue `code` is any of these values:

| code | family |
| --- | --- |
| `citation-whitespace-only` | instruction coverage |
| `anchor-invalid` | instruction coverage |
| `citation-checksum-mismatch` | instruction coverage |
| `criterion-id-duplicate` | instruction coverage |
| `criterion-range-duplicate` | instruction coverage |
| `criterion-order-invalid` | instruction coverage |
| `source-span-invalid` | instruction coverage |
| `source-span-whitespace-only` | instruction coverage |
| `success-criterion-missing` | instruction coverage |
| `intent-id-duplicate` | instruction coverage |
| `intent-id-missing` | instruction coverage |
| `intent-id-unknown` | instruction coverage |
| `intent-id-action` | instruction coverage |
| `intent-assertion-unsupported` | instruction coverage |
| `terminal-url-matches-forbidden` | instruction coverage |
| `verification-coverage-id-missing` | instruction coverage |
| `verification-coverage-id-unknown` | instruction coverage |
| `verification-coverage-id-action` | instruction coverage |
| `verification-coverage-index-duplicate` | instruction coverage |
| `verification-coverage-index-invalid` | instruction coverage |
| `verification-assertion-repeated` | instruction coverage |
| `intent-span-invalid` | element intent |
| `intent-span-whitespace-only` | element intent |
| `intent-citation-mismatch` | element intent |
| `quote-span-invalid` | element intent |
| `quote-text-mismatch` | element intent |
| `quote-unpaired` | element intent |
| `quote-outside-intent` | element intent |
| `quote-whitespace-only` | element intent |
| `confirms-unknown-step` | confirms |
| `confirms-not-earlier` | confirms |
| `confirms-not-action` | confirms |
| `confirms-duplicate` | confirms |
| `invalid-json` | other |
| `schema-mismatch` | other |
| `secret-allowed-name-not-projected` | other |
| `secret-conflicting-target-names` | other |
| `text-equals-self-quote` | other |

On `generated` and `would-generate` results, `secrets` lists the candidate secret uses that ambercast resolved. A dry-run `skipped-fresh` result includes it too. The optional `warnings` records non-fatal policy warnings of five kinds: `secret-name-reused-across-targets`, `secret-target-changed`, `allowed-names-truncated`, `action-unconfirmed` (with `stepId`), and `generator-assumption`. These fields make consent-related output observable without exposing secret values. For the high-risk `"*"` setting, see [Secret consent](/ambercast/reference/configuration/#secret-consent).

## Report persistence {#persistence}

Only `run` persists a report. It writes `runsDir/runId/report.json` with `JSON.stringify` of the finalized envelope.

The `reportPersistence` property records the write outcome:

- `persisted` follows a successful write whose JSON on disk equals the returned envelope.
- `failed` follows a write failure with no partial content visible.
- `not-attempted` applies when no write is tried, including a command failure before an outcome.

Only the writer is pinned to the current schema version. The viewer reads any 3.x report leniently. The examples below show one envelope per command.

```json
{"schemaVersion":"3.16","command":"generate","startedAt":"2026-09-06T00:00:00Z","durationMs":120,"summary":{"total":1,"passed":1,"failed":0,"errored":0,"skipped":0},"results":[{"id":"checkout.test.md","file":"checkout.test.md","planFile":"checkout.ambercast.plan.json","status":"generated","dryRun":false,"ambiguities":[],"secrets":[{"name":"LOGIN_PASSWORD","stepId":"fill-password","envVar":"AMBERCAST_SECRET_LOGIN_PASSWORD","allowed":true,"selectionSource":"target-slug"}],"durationMs":120,"aiCalls":1}],"errors":[]}
```
```json
{"schemaVersion":"3.16","command":"run","startedAt":"2026-09-06T00:00:00Z","durationMs":0,"summary":{"total":0,"passed":0,"failed":0,"errored":0,"skipped":0},"results":[],"errors":[],"reportPersistence":"not-attempted"}
```
```json
{"schemaVersion":"3.16","command":"check","startedAt":"2026-09-06T00:00:00Z","durationMs":0,"summary":{"total":0,"passed":0,"failed":0,"errored":0,"skipped":0},"results":[],"errors":[]}
```
```json
{"schemaVersion":"3.16","command":"heal","startedAt":"2026-09-06T00:00:00Z","durationMs":0,"summary":{"total":0,"passed":0,"failed":0,"errored":0,"skipped":0},"results":[],"errors":[]}
```

## Persistence compatibility anchor {#report-persistence}

This section keeps an older anchor alive. See [Report persistence](/ambercast/reference/reports/#persistence) for the content.

## See also {#see-also}

- [Error codes](/ambercast/reference/error-codes/#code-vocabulary)
- [Exit codes](/ambercast/reference/exit-codes/#exit-code-table)
- [File layout](/ambercast/reference/file-layout/#run-artifacts)
- [ambercast run](/ambercast/reference/cli/run/#report-and-exits)

## Ignored neighboring names {#neighbor-name-warnings}

A run or heal step's `binding.ignoredNames` lists all slots excluded from cross-run name comparison. It appears whenever that binding has ignored slots, including a stored hit; otherwise ambercast omits it.

On run results, `{ kind: 'neighbor-name-ignored', stepId, names, saved }` warns that this run confirmed an entry with newly ignored slots. No warning appears for an unconfirmed binding or a run that added none. The warning changes neither the verdict nor the exit code.

| Field | Meaning |
| --- | --- |
| `stepId` | The step whose confirmed entry gained ignored slots. |
| `names` | Only newly added slots, absent from the stored list at resolution; nonempty, unique, in `parent`, `siblingBefore`, `siblingAfter` order. |
| `saved` | Whether end-of-run write-back wrote the grounding file. False if permission, secret validation, serialization validation, or a write failure prevented saving. |

The warning survives a write failure that makes the case an error. Existing warnings come first; these new warnings follow in plan step order. Human output uses the same order:

```text
  warning: <stepId>: the text next to this element differed from the stored grounding (<slots>); it is no longer compared for this step
```

If `saved` is false, the same line ends with `; this was not saved, so the next replay stops here again`.

`<slots>` joins the following labels with `, ` in fixed slot order:

| Slot | Human label |
| --- | --- |
| `parent` | `its container` |
| `siblingBefore` | `the element before it` |
| `siblingAfter` | `the element after it` |

The human output does not print `binding.ignoredNames` separately. Stored reports from 3.12 and earlier remain readable without synthesizing new fields. Newly emitted reports and the published report schema accept only 3.16.

## Recoverable fingerprint differences {#recoverable-differences}

A `GROUNDING_UNRESOLVED` error with `reason: 'recoverable-miss'` includes `verification` when a stored entry's verification fails. A fingerprint mismatch with a known difference adds these fields:

| Field | Values and presence |
| --- | --- |
| `difference` | `neighbor-names` or `structure`; omitted when the difference is unknown. |
| `changedNames` | Only for `neighbor-names`: nonempty, unique changed non-ignored slots in `parent`, `siblingBefore`, `siblingAfter` order. |

ambercast omits inapplicable fields rather than emitting null. It adds neither field to `candidate-changed`. These fields contain classifications and slot identifiers, never page text.

For `neighbor-names`, the message and hint are:

```text
The element was found, but the text next to it differs from the stored grounding.
```

```text
If that text changes on every run, such as a date or a counter, run `ambercast run --resolve` again; ambercast then stops comparing it for this step. If it should not have changed, check that the page shows the record you expect.
```

For `structure`, the message is:

```text
The element was found, but the elements around it differ from the stored grounding.
```

The structure hint remains unchanged. Unknown differences and other verification outcomes keep their existing message and hint.

## Saved browser state {#saved-browser-state}

Saved-state failures use `STORAGE_STATE_INVALID` (usage, case scope, exit 2). Details contain only `{target, reason}`. The original exception and file content are omitted.

Report 3.14 adds `STORAGE_STATE_INVALID` and the run warning `storage-state-unverified` with `{target}`. A failed or error case receives one warning per acquired target session that applied saved state, ordered by target name. Passing cases, unacquired sessions, and heal results do not receive this warning. The warning does not change the status, summary, or exit code.

Loading state does not verify authentication. If sign-in is required, recreate the state file and rerun the case. An expired cookie alone does not trigger the warning.
