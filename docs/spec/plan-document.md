# Plan document

This chapter defines `PlanDocument`, the committed plan file's top-level object, its minimal example, and the generation response that local generation turns into it.

## Document shape {#document-shape}

`PlanDocument` is a strict object. A producer MUST emit literal `5` and a consumer MUST reject unknown properties and other versions. [repo:src/core/ir/schema.ts:62] [repo:src/core/ir/schema.ts:1653-1658]

| field | type | required/optional | constraint | description | evidence |
| --- | --- | --- | --- | --- | --- |
| `schemaVersion` | integer | required | literal `5` | Plan format version. | repo:src/core/ir/schema.ts:62,1654 |
| `source` | strict object | required | exactly `inputsDigest` | Freshness wrapper. | repo:src/core/ir/schema.ts:1655 |
| `source.inputsDigest` | string | required | `/^[0-9a-f]{64}$/` | Digest of generation inputs. | repo:src/core/ir/schema.ts:35,1655 |
| `generatorMeta` | record string → `JsonValue` | optional | JSON only | Metadata excluded from `planDigest`. | repo:src/core/ir/schema.ts:1656; repo:src/core/ir/digest.ts:153-157 |
| `targets` | record string → `TargetDefinition` | required | strict value; [[spec/value-types#shared-types]] | Referenced Target snapshot; every key must be used by a step. | repo:src/core/ir/schema.ts:1657,1681-1690 |
| `steps` | `Step[]` | required | ordered strict branches | Plan sequence; [[spec/steps#step-union]]. | repo:src/core/ir/schema.ts:1658 |

Omission and `{}` for `generatorMeta` remain distinct serialized Plan values, but neither affects `planDigest`: the digest view excludes `generatorMeta` as a whole. [repo:src/core/ir/schema.ts:1656] [repo:src/core/ir/digest.ts:153-157]

## Complete minimal document {#complete-minimal-document}

Digest strings are illustrative placeholders. The Grounding example uses the same illustrative `planDigest`, declared to refer to this exact Plan example.

```json
{
  "schemaVersion": 5,
  "source": {"inputsDigest": "0000000000000000000000000000000000000000000000000000000000000000"},
  "targets": {"app": {"surface": "web", "baseUrl": "https://example.test"}},
  "steps": [{"id": "open-home", "kind": "action", "action": "navigate", "target": "app", "url": "https://example.test"}]
}
```

## Semantic constraints {#semantic-constraints}

Step IDs MUST be unique; a duplicate reports `duplicate step id: <id>` at the later `steps[index].id`. [repo:src/core/ir/schema.ts:1663-1670] Instruction coverage requires prompt-bound local attribution and set checks in [[spec/conformance#semantic-validation]]. [repo:src/usecases/instruction-coverage-policy.ts:422-585]

## Provider-only generation response {#provider-generation-response}

The provider does not author `schemaVersion`, `source`, or `targets`; local generation adds them before committed-plan validation. Provider secret naming intent is resolved locally before a committed `SecretRef` is formed. [repo:src/core/ir/schema.ts:1723-1736] [repo:src/core/ir/schema.ts:1026-1033,1150]

Provider element-bearing step proposals use transient `GeneratedElementIntent` and `GeneratedQuotedElementIntent` with anchor coordinates matching `GeneratedInstructionCriterion`, rather than committed `ElementIntent` and `QuotedElementIntent`. [repo:src/core/ir/schema.ts:396-404,439-461]

| object | field | type | required/optional | constraint | description | evidence |
| --- | --- | --- | --- | --- | --- | --- |
| `GeneratedPlanResponse` | `steps` | `GeneratedStep[]` | required | generated forms in [[spec/steps#generated-forms]] | Provider proposal. | repo:src/core/ir/schema.ts:1724 |
|  | `generatorMeta` | record string → `JsonValue` | optional | JSON only | Provider metadata. | repo:src/core/ir/schema.ts:1725 |
|  | `ambiguities` | `JsonValue[]` | required | none | Steps whose target cannot be assigned. | repo:src/core/ir/schema.ts:1734 |
|  | `assumptions` | `string[]` | optional | string items only | Other assumptions absent from the prompt or browser states that the prompt requires and the plan fails to establish. The report shows them as warnings, and the plan never stores them. | repo:src/core/ir/schema.ts:1735 |
| `VerificationIntent` | `criterionId` | `InstructionCriterionId` | required | step-ID regex | Proposed success criterion. | repo:src/core/ir/schema.ts:1191 |
|  | `assertion` | `TraceAssert` | required | strict trace assertion | Transient terminal evidence. | repo:src/core/ir/schema.ts:1192 |

`GeneratedPlanResponseForPolicy` relaxes an AI `verificationIntent` assertion to `JsonValue`; `GeneratedPlanResponseRequest` permits an empty `verificationIntent`. Both are transient, never committed Plan forms. [repo:src/core/ir/schema.ts:1748,1784]

## Saved browser state {#saved-browser-state}

Configuration MAY set `targets.<name>.storageState` to a non-empty path such as `auth/admin.json`. Relative paths resolve from the configuration file's directory; absolute paths remain absolute. Dot segments and duplicate separators are rejected as `CONFIG_INVALID`. Tilde and environment-variable expansion are not performed. This option and file contents are excluded from `TargetDefinition` and `inputsDigest`. [repo:src/config/load.ts] [repo:src/core/config/schema.ts]

`run` and `heal` read only state for referenced targets, before browser or AI work. A command memoizes the first read or failure per target, and each browser context receives a detached copy. The source file is not rewritten. The supported content is Playwright cookies and `origins[].localStorage`, including origins outside the target base URL. Non-empty extra top-level or origin fields, including IndexedDB and OPFS, are rejected; empty arrays, empty objects, and null extra values are dropped. [repo:src/usecases/storage-state.ts]

Report 3.14 adds `STORAGE_STATE_INVALID`, a case-scoped usage error (exit 2), with details exactly `{target, reason}`. Diagnostics omit the configured path, contents, and original exception. The reason is one of:

| Reason | Meaning |
| --- | --- |
| `missing` | The file was not found. |
| `unreadable` | The file could not be read. |
| `invalid-json` | The file is not valid JSON. |
| `invalid-shape` | Required cookies or origins/localStorage structures or field types are invalid. |
| `unsupported-content` | Non-empty unsupported content is present. |
| `apply-failed` | The browser rejected the supplied state when creating its context. |

Recreate or fix the configured file; never paste its contents into diagnostics. These failures stop the case; heal does not attempt AI repair for them. [repo:src/core/errors/storage-state-invalid-error.ts] [repo:src/runtime/error-details.ts] [repo:src/usecases/heal.ts]

A final failed or error `run` result adds `{kind: "storage-state-unverified", target}` for each acquired target session with applied state, once per target in name order. Passed cases and heal rows do not receive this warning. It does not change status, summary, or exit code, and loading state does not verify authentication. If sign-in is required, recreate the state file and rerun the case. [repo:src/usecases/run.ts] [repo:src/report/schema.ts] [repo:src/cli/main.ts]

## Rationale {#rationale}

The problem is preserving reviewed test intent while allowing generated execution details to be reproducible. A plan is derived data, so it exposes generation provenance without becoming the source prompt. 

The selected strict, versioned document captures target snapshots and ordered steps while leaving results outside it. That makes plan digests stable across replay and regeneration explicit when inputs change. 

One rejected alternative merged traces into the plan; it was rejected because successful execution would rewrite reviewed intent. Another migrated old plans in place; it was rejected because a derived artifact with changed semantics is safer to regenerate than silently reinterpret.
