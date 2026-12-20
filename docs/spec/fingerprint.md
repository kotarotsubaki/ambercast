# Element fingerprint

This chapter defines the element fingerprint that grounding stores for an element step, how the fingerprint is computed, and how a stored fingerprint is matched.

## Algorithm {#algorithm}

`Fingerprint.algorithm` MUST be `a11y-neighborhood-v2`. [repo:src/core/ir/schema.ts:307] [repo:src/core/ir/schema.ts:324] Its descriptor comprises the target role/name plus direct parent and immediately preceding/following sibling role/name. Only an absent adjacent sibling is `null`; a matching node always has a direct parent, and a top-level node uses the synthetic root as that parent. [repo:src/core/ir/fingerprint.ts:343] [repo:src/core/ir/fingerprint.ts:385] Names MUST be NFC-normalized, whitespace-collapsed, and trimmed; roles remain exact. [repo:src/core/ir/fingerprint.ts:275]

The algorithm [repo:src/core/ir/fingerprint.ts:410] [repo:src/core/ir/fingerprint.ts:517] MUST:

1. Parse a valid accessibility tree.
2. Find exactly one node whose role exactly equals the reference and whose name matches after NFC, whitespace-run collapse, and trim.
3. Build `{role,name,parent,siblingBefore,siblingAfter}`.
4. Encode absent siblings as `null`.
5. Serialize the descriptor as RFC 8785-compatible canonical UTF-8 JSON.
6. SHA-256 those bytes.
7. Store lowercase hexadecimal output with the v2 tag.

Descendants and non-adjacent siblings MUST NOT enter the preimage. [repo:src/core/ir/fingerprint.ts:49-53]

## Components {#components}

The optional `components` record uses `a11y-components-v1` and the same normalized descriptor as the complete fingerprint. Each hash is SHA-256 of canonical UTF-8 JSON using [[spec/canonical-json#digest-form]], encoded as lowercase hexadecimal. [repo:src/core/ir/fingerprint.ts:76-96]

| Field | Canonical JSON preimage |
| --- | --- |
| `structure` | `{ role, name, parentRole, siblingBeforeRole, siblingAfterRole }` |
| `parentName` | `{ slot: "parent", name }` |
| `siblingBeforeName` | `{ slot: "siblingBefore", name }` |
| `siblingAfterName` | `{ slot: "siblingAfter", name }` |

In `structure`, `name` is the target's normalized name. The fields `role`, `parentRole`, `siblingBeforeRole`, and `siblingAfterRole` retain exact roles. An absent sibling's role is `null`.

In each slot preimage, `name` is that neighbor's normalized name. An absent sibling has a `null` name hash instead of a preimage. 

For a top-level target, `parentName` hashes the synthetic root's empty name, so the hash stays stable.

Generation checks every descriptor role and name for secret contamination before producing either the fingerprint or components. Contamination prevents both outputs. An unpaired surrogate also prevents both outputs.

Verification and pre-action re-verification retain their existing checks; they add no secret-contamination rejection. [repo:src/core/ir/fingerprint.ts:195-226,601-605]

Matching without `ignoredNames` MUST compare the complete fingerprint. With `ignoredNames`, matching MUST compare `structure` and every non-ignored slot's name hash. All three slots can be ignored; then only `structure` is compared.

Immediately before acting, ambercast MUST compare the complete fingerprint observed when binding in this run. This check includes ignored slots; a change after binding still prevents the action.

## Digest {#digest}

Implementations MUST serialize the descriptor with [[spec/canonical-json#digest-form]] and SHA-256 it. [repo:src/core/ir/fingerprint.ts:6] [repo:src/core/ir/digest.ts:35]

A tag other than v2 fails strict Grounding schema validation. [repo:src/core/ir/schema.ts:323-326]

In `run`, a current-provenance raw Grounding document that claims `trace.verificationCoverage` turns a subsequent strict or canonical failure into an integrity failure. Without that claim, the unusable companion is a cache miss. [repo:src/usecases/run.ts:877-955]

In `check`, grounding inspection classifies a schema-invalid companion as `invalid` before provenance comparison. The public report status is the repository-policy mapping defined in [[spec/freshness#freshness-consequences]]. [repo:src/usecases/check-grounding.ts:50]

## Matching {#matching}

A fingerprint mismatch MUST be treated as a miss unless the stored `ignoredNames` permits the bounded component comparison above. The target's role and normalized name must still identify exactly one element, including when its name is empty.

For a mismatch with stored components, differing `structure` gives difference kind `structure`. Equal structure with changed, non-ignored name hashes gives `neighbor-names` and the changed slots in fixed order: `parent`, `siblingBefore`, `siblingAfter`.

Without components, ambercast omits the difference kind. If a strict entry's complete fingerprint differs but its components agree, ambercast also omits the difference kind and changed slots. This inconsistent record remains a miss; ambercast neither repairs its components nor relaxes matching.

When resolution is allowed, ambercast can add ignored slots after a fingerprint mismatch for an entry whose intent still matches. The resolved locator must retain the same role and normalized name, and its observed structure must equal the stored structure. ambercast uses the name hashes observed during resolution, adding changed slots to the stored list without duplicates.

If no name hash changed, ambercast keeps the existing list. If these conditions fail, resolution produces a strict entry without ignored slots. A replay that cannot resolve may use saved ignored slots but MUST NOT add any.

ambercast saves the new entry only after confirmation or successful case completion, subject to the write-back gate. A stored hit leaves the entry unchanged. Rebuilding a strict entry is the only way to remove ignored slots.

`hit`, `fingerprint-mismatch`, `element-not-found`, `ambiguous-match`, and `snapshot-invalid` are distinct resolution outcomes. An absent or malformed tree is `element-not-found`; more than one normalized role/name match is `ambiguous-match`; an old or differing hash is `fingerprint-mismatch`. [repo:src/core/ir/fingerprint.ts:517] [repo:src/core/ir/fingerprint.ts:607] An unpaired surrogate produces no fingerprint at generation and `element-not-found` at resolution. [repo:src/core/ir/fingerprint.ts:60-228] [repo:src/core/ir/fingerprint.ts:420-422]

An empty-name reference matches only nodes whose normalized name is empty.

## Quote matching {#quote-matching}

`matchQuotedCandidates(tree, {text, roleHint?})` makes one linear accessibility-tree walk from the synthetic root's children, in fingerprint matching order. It applies `normalizeName` (NFC, whitespace-run collapse, trim) to both literal query text and node names, compares an optional role hint exactly, and never interpolates `{{run.x}}`-shaped strings. It returns ordered `{role, name}` pairs or `{kind: 'snapshot-invalid'}` for an invalid tree. [repo:src/core/ir/fingerprint.ts:275-277] [repo:src/core/ir/fingerprint.ts:294-341]

This primitive serves first binding's literal-quote polling and local verification of an AI proposal, as well as the grounding-free evaluation of element assertions; see [[spec/steps#step-union]].

## Rationale {#rationale}

The problem is detecting local UI drift without allowing a stale locator to replay against a visually similar element. The bounded neighborhood makes that evidence explicit.

The chosen design hashes target, parent, and immediately adjacent siblings after stable text normalization. It distinguishes a miss from a match rather than permitting heuristic reuse.

One rejected alternative was a whole-tree hash; it was rejected because unrelated changes create excessive misses. Another was selector-derived identity; it was rejected because selectors are implementation detail rather than retained intent evidence.

The v1 parser could not provide fail-closed scanning of accessibility evidence. Version 2 changes the algorithm tag so a v1 fingerprint cannot be interpreted as v2 evidence. Its operational outcome follows the current-provenance and coverage-claim rules in [[spec/fingerprint#digest]], rather than unconditionally falling back to re-resolution. [repo:CHANGELOG.md:297] [repo:src/usecases/run.ts:877-955]
