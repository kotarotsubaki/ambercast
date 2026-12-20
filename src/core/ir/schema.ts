/**
 * Defines ambercast's strict, serializable intermediate-representation
 * documents and the smaller values from which they are assembled.
 *
 * This is the trust boundary between the AI generator, committed plan and
 * grounding artifacts, and deterministic replay. It is deliberately the
 * single runtime source of truth: JSON Schema is derived from these zod
 * schemas, never maintained as a hand-written parallel definition. Strict
 * objects keep zod and the generated JSON Schema aligned on rejecting unknown
 * properties. Structural zod constructs preserve the same constraints across
 * both representations. Except for duplicate plan-step identifiers (which
 * JSON Schema 2020-12 cannot express as projected-field uniqueness across
 * array items), no `.refine()`
 * or `.superRefine()` may encode a constraint that would vanish when this
 * module is converted to JSON Schema.
 *
 * The exported schemas and inferred aliases include the deliberate
 * JSON-Schema-inexpressible refinement for duplicate `PlanDocument` IDs.
 */
import { z } from 'zod';
import { validateConfirms } from './confirms-validation.js';

// A dotted-path resolver must use own-property-safe access (Object.hasOwn or Map), never plain-object bracket access.
/**
 * Matches the unanchored source text of a valid secret reference.
 *
 * Keeping this grammar in one exported fragment prevents generation policy
 * from duplicating the schema's allowed reference syntax. Consumers that scan
 * larger text use it unanchored, while this module anchors it for whole-value
 * validation.
 */
const SECRET_NAME_SOURCE = String.raw`[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*`;
export const SECRET_REF_SOURCE = String.raw`\{\{secrets\.${SECRET_NAME_SOURCE}\}\}`;
const SECRET_REF_PATTERN = new RegExp(`^${SECRET_REF_SOURCE}$`);
const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/;
// This flag-independent pattern keeps zod's runtime validator and the generated public JSON Schema aligned: JSON Schema's `pattern` keyword carries no flags, and `z.toJSONSchema()` emits only a regex's source. It rejects a contiguous `{{secrets.` marker at the start of a multi-line string, immediately after an embedded newline, or anywhere later, while accepting a near-miss with a newline inside the marker such as `{{secrets\n.TOKEN}}` because the marker text is not contiguous.
const NO_SECRETS_LITERAL_PATTERN = /^(?![\s\S]*\{\{secrets\.)[\s\S]*$/;
const HTTP_URL_PATTERN = /^https?:\/\/[^\s/?#]\S*$/;
// Character classes admit only scheme://host[:port], including ports 1–65535, so path/query/fragment/wildcard/userinfo need no `.refine()`; IPv6 literals are deliberately out of scope here while `baseUrl` keeps its separate, more permissive HTTP_URL_PATTERN.
const SECRET_SINK_ORIGIN_PATTERN = /^https?:\/\/[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*(?::(?:6553[0-5]|655[0-2][0-9]|65[0-4][0-9]{2}|6[0-4][0-9]{3}|[1-5][0-9]{4}|[1-9][0-9]{0,3}))?$/;
export const STEP_ID_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const RUN_VARIABLE_NAME_PATTERN = /^[a-z][a-zA-Z0-9]*$/;
const RUN_REF_PATTERN = /^\{\{run\.[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*\}\}$/;

/**
 * The only Plan IR version accepted or emitted by the instruction-coverage
 * contract.
 *
 * @remarks
 * Plan version 4 makes every step target a required field (to select the
 * session pool entry) and renames all element locators from `target` to
 * `element`. The Plan's `browser` field is removed from the schema and
 * `targetDefinitions` digest; `surface: 'web'` is required instead.
 * Grounding version 2 updates its trace records to use `element` instead
 * of `target` for element locators.
 * Plan version 5 replaces resolved `ElementRef` values in element-bearing
 * steps with source-backed `ElementIntent | QuotedElementIntent` values and
 * adds optional `confirms: StepId[]` to assert and AI steps.
 *
 * Every Plan schema and digest caller shares this literal.
 */
export const PLAN_SCHEMA_VERSION = 5 as const;

/**
 * The Grounding IR version after element-locator renaming.
 *
 * Grounding construction and validation share this literal. Version 2
 * updates trace records to use `element` instead of `target` for element
 * locators, matching the Plan v4 changes.
 * Version 3 replaces bare fingerprint-only element entries with intent-bound
 * accessibility locators carrying `locator`, `intentDigest`, and `provenance`.
 * Version 4 lets an element entry's locator carry an empty accessible name.
 * Version 5 adds optional component evidence and ignored neighboring names.
 */
export const GROUNDING_SCHEMA_VERSION = 5 as const;

/** Legacy versions accepted by the declared-version reader, without migration. */
export const READABLE_OLD_GROUNDING_SCHEMA_VERSIONS = [4] as const;

/**
 * Grounding versions treated as stale rather than eligible for compatibility reads.
 *
 * @remarks
 * Inspection and replay share this authority so retirement does not depend on
 * either an independently maintained literal or arithmetic on the current version.
 */
export const RETIRED_GROUNDING_SCHEMA_VERSIONS = [2, 3] as const;

/**
 * Determines whether an unvalidated schema version identifies retired grounding.
 *
 * @param value - The raw schema version read from an artifact.
 * @returns Whether the value is the numeric version 2 or 3; strings and all
 * other values are not retired-version matches.
 * @remarks
 * Both inspection and replay use the shared retirement set. A false result
 * does not establish that an artifact is valid or current; callers still
 * validate its schema and provenance.
 */
export function isRetiredGroundingSchemaVersion(value: unknown): boolean {
  return (RETIRED_GROUNDING_SCHEMA_VERSIONS as readonly unknown[]).includes(value);
}

/**
 * Validates a whole secret reference.
 *
 * Whole-value references keep secret-bearing fields unambiguous and prevent
 * surrounding prose from carrying a literal secret into logs or traces. A
 * regex instead of a refinement preserves the same restriction in generated
 * JSON Schema.
 */
export const SecretRef = z.string().regex(SECRET_REF_PATTERN);

/**
 * The static value accepted by {@link SecretRef}; consumers should obtain it
 * by parsing untrusted data through the schema rather than casting strings.
 */
export type SecretRef = z.infer<typeof SecretRef>;

/**
 * Validates the logical name inside a secret reference.
 *
 * Separating this from {@link SecretRef} lets configuration and provider
 * naming choices use the same dotted grammar without accepting interpolation
 * syntax where a plain name is required.
 */
export const SecretName = z.string().regex(new RegExp(`^${SECRET_NAME_SOURCE}$`));
/** A schema-validated logical secret name used by naming and consent policy. */
export type SecretName = z.infer<typeof SecretName>;

/**
 * Validates the constrained provider hint admitted by deterministic naming.
 *
 * The compact lowercase-underscore grammar makes a hint usable directly as a
 * stable reference component, avoiding later locale-sensitive normalization.
 */
export const SecretNameHint = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
/** A provider-supplied fallback name candidate, not yet a committed reference. */
export type SecretNameHint = z.infer<typeof SecretNameHint>;

/**
 * Accepts either an explicit projected name or a constrained local hint.
 *
 * These alternatives stay structurally exclusive so a provider cannot claim
 * both precedence rungs at once; local policy decides whether an explicit
 * name belongs to the projected set before it becomes committed.
 */
export const SecretNameChoice = z.union([
  z.strictObject({ allowedName: SecretName }),
  z.strictObject({ nameHint: SecretNameHint }),
]);
export type SecretNameChoice = z.infer<typeof SecretNameChoice>;

/**
 * Validates one configuration-authored HTTP(S) origin permitted to receive a
 * secret value.
 *
 * @remarks
 * Separate `.regex()` calls keep the origin shape and literal-secret ban
 * independently visible in generated JSON Schema. This follows `baseUrl`'s
 * same combination because an origin is authored configuration, not an
 * interpolation target. The schema validates authoring shape only; runtime
 * comparison is parsed and normalized by `URL` in `core/secrets/sink-policy.ts`.
 * Keeping that comparison outside this schema preserves this module's
 * invariant against JSON-Schema-invisible `.refine()` constraints.
 */
export const SecretSinkOrigin = z.string()
  .regex(SECRET_SINK_ORIGIN_PATTERN)
  .regex(NO_SECRETS_LITERAL_PATTERN);

/** The static origin value accepted by {@link SecretSinkOrigin}. */
export type SecretSinkOrigin = z.infer<typeof SecretSinkOrigin>;

/**
 * Validates the canonical lowercase SHA-256 digest encoding used by IR
 * provenance fields.
 *
 * Sharing one schema keeps digest syntax consistent across fields with
 * different provenance roles as the IR evolves.
 */
export const HexSha256 = z.string().regex(HEX_SHA256_PATTERN);

/**
 * The static digest type accepted by {@link HexSha256}.
 */
export type HexSha256 = z.infer<typeof HexSha256>;

/**
 * Validates free text that supports run interpolation without allowing secret
 * interpolation.
 *
 * Generic text only enforces secret safety: capture names and dotted run
 * references have distinct contracts. Keeping this separate from
 * {@link SecretRef} prevents values surfaced in traces, assertions, or
 * generator instructions from embedding secret tokens.
 */
export const InterpolatableText = z.string().regex(NO_SECRETS_LITERAL_PATTERN);

/**
 * The static output type of {@link InterpolatableText}; it represents text
 * that is safe for non-secret IR fields after runtime validation.
 */
export type InterpolatableText = z.infer<typeof InterpolatableText>;

/**
 * Validates the web target definition shared by `PlanDocument.targets`.
 *
 * The `surface` field identifies the platform family, while `baseUrl` provides
 * the entry point URL. Executor choice (`browser` in config, `kind: 'playwright'`
 * in reports) remains a live runtime decision, not a Plan commitment.
 *
 * @remarks
 * A separate `.regex()` composes the HTTP(S) restriction with a
 * secrets-literal check, rather than combining patterns or using `.refine()`.
 * Separate regex constraints remain visible in generated JSON Schema, while a
 * refinement would violate this module's invariant against
 * JSON-Schema-invisible constraints. A `baseUrl` rejects those references
 * because target URLs are human-authored configuration rather than
 * interpolation inputs, preventing unresolved references from entering
 * committed IR or runtime requests.
 *
 * `secretSinkOrigins` follows the same shared-target contract as `baseUrl`
 * and `browser`, so changing it has the existing target-config digest
 * staleness blast radius rather than creating a new cost category. An absent
 * entry for a secret permits fills only at this target's `baseUrl` origin; a
 * present empty array explicitly denies that secret everywhere; and a
 * non-empty array replaces rather than augments the default origin.
 *
 * The field belongs in this shared schema so plans retain the same target
 * snapshot that contributes to freshness, while execution always reads the
 * live `ResolvedConfig` target rather than the plan's copied value. Its
 * values are configuration-authoring shape checks only: the live target is
 * always the runtime authority for allowed origins.
 */
export const TargetDefinition = z.strictObject({
  surface: z.literal('web'),
  baseUrl: z.string().regex(HTTP_URL_PATTERN).regex(NO_SECRETS_LITERAL_PATTERN),
  secretSinkOrigins: z.record(SecretRef, z.array(SecretSinkOrigin)).optional(),
  locale: z.string().min(1).optional(),
});

/**
 * The parsed web target shape used by plans and digest inputs.
 */
export type TargetDefinition = z.infer<typeof TargetDefinition>;

/**
 * Validates an accessibility locator.
 *
 * Plan and trace references require a role and a non-empty accessible name.
 * The empty-name exception belongs only to {@link GroundingElementLocator},
 * where it denotes an element with no accessible name. Keeping that exception
 * separate preserves the plan, trace, and agentic contracts while allowing
 * locally verified grounding of unnamed elements.
 * A separate variant keeps {@link ElementRef} extensible without a
 * shape-breaking redesign.
 */
export const AccessibilityElementRef = z.strictObject({
  strategy: z.literal('accessibility'),
  role: z.string().min(1),
  name: z.string().min(1),
});

/**
 * The parsed accessibility-locator variant of an element reference.
 */
export type AccessibilityElementRef = z.infer<typeof AccessibilityElementRef>;

/**
 * Validates an accessibility locator stored in a grounding entry, including
 * an empty accessible name for an unnamed element.
 *
 * @remarks
 * This dedicated type contains the empty-name exception without relaxing
 * {@link AccessibilityElementRef} for plans, traces, or agentic execution.
 * A locator records the observed node's role and name after local uniqueness
 * and fingerprint checks; it does not authorize selecting among duplicates
 * by position or fingerprint. Whitespace names remain permitted strings.
 */
export const GroundingElementLocator = z.strictObject({
  strategy: z.literal('accessibility'),
  role: z.string().min(1),
  name: z.string(),
});
/** The parsed grounding locator, whose name may be empty. */
export type GroundingElementLocator = z.infer<typeof GroundingElementLocator>;

/**
 * Validates an element locator used by actions, checks, captures, and traces.
 *
 * A one-member strategy union commits callers to selecting a strategy while
 * leaving additional strategies as additive union branches.
 */
export const ElementRef = z.discriminatedUnion('strategy', [AccessibilityElementRef]);

/**
 * The parsed element-reference union, narrowed by its `strategy` field.
 */
export type ElementRef = z.infer<typeof ElementRef>;

/**
 * The single public spelling of the fingerprint algorithm identifier.
 *
 * The schema, fingerprint producer, and generated tooling manifests share
 * this value so they cannot retype and drift from the same versioned contract.
 */
export const FINGERPRINT_ALGORITHM = 'a11y-neighborhood-v2' as const;

/**
 * Validates the stable accessibility-neighborhood fingerprint recorded for a
 * grounding entry.
 *
 * A local neighborhood avoids cache misses from unrelated UI changes. The
 * algorithm identifier makes fingerprint-format changes explicit and
 * versioned.
 *
 * @remarks
 * Only the v2 algorithm literal is accepted. A v1-tagged fingerprint therefore
 * invalidates its whole grounding document during schema validation; grounding
 * loading deliberately treats that validation failure as a full cache-miss
 * fallback rather than a runtime error, so the loader needs no migration path.
 */
export const Fingerprint = z.strictObject({
  algorithm: z.literal(FINGERPRINT_ALGORITHM),
  hash: HexSha256,
});

/**
 * The parsed fingerprint shape recorded for an `element` grounding entry.
 */
export type Fingerprint = z.infer<typeof Fingerprint>;

/**
 * Validates a human-readable, stable plan-step identifier.
 *
 * The leading-letter rule rejects fragile sequential numeric IDs while still
 * allowing descriptive identifiers such as `fill-otp-6-digit-code`.
 */
export const StepId = z.string().regex(STEP_ID_PATTERN);

/**
 * The parsed, schema-valid identifier for a plan step or grounding entry.
 */
export type StepId = z.infer<typeof StepId>;

export const CITATION_MAX_LENGTH = 4096;

/**
 * Identifies one instruction criterion within its containing AI step.
 *
 * @remarks
 * The schema uses the same stable-slug grammar as a step identifier, but
 * criterion IDs are step-local because each AI grounding entry owns an
 * independent trace. Consumers use this Zod-derived type instead of
 * maintaining a second grammar in policy code.
 */
export const InstructionCriterionId = z.string().regex(STEP_ID_PATTERN);

/** Runtime schema authority for {@link InstructionCriterionId}. */
export type InstructionCriterionId = z.infer<typeof InstructionCriterionId>;

/** Describes whether an instruction clause is terminal success or directed action. */
export type InstructionCriterionKind = 'success' | 'action';

/**
 * Locates an instruction excerpt precisely in normalized Markdown.
 *
 * @remarks
 * Coordinates are one-based UTF-16 code-unit positions with an exclusive end.
 *
 * A strict Zod object defines the public type. Cross-field coordinate,
 * prompt-boundary, and surrogate checks remain usecase policy because public
 * JSON Schema cannot compare positions against source text.
 */
export const InstructionSourceSpan = z.strictObject({
  startLine: z.int().positive(),
  startColumn: z.int().positive(),
  endLine: z.int().positive(),
  endColumn: z.int().positive(),
});

/** Runtime schema authority for {@link InstructionSourceSpan}. */
export type InstructionSourceSpan = z.infer<typeof InstructionSourceSpan>;

/**
 * A provider-authored instruction claim awaiting local source attribution.
 *
 * Text matching cannot establish provenance when natural-language prompt
 * prose repeats, so providers identify a source range by local line anchors
 * and UTF-16 coordinates instead. The coordinates mirror
 * {@link InstructionSourceSpan}'s one-based inclusive-start, exclusive-end
 * contract, allowing a valid claim to become committed provenance without
 * re-deriving positions from an offset. Citation remains a non-authoritative
 * checksum; it never locates the range (Issue #369).
 */
export const GeneratedInstructionCriterion = z.strictObject({
  id: InstructionCriterionId,
  kind: z.enum(['success', 'action']),
  startAnchor: z.string(),
  startColumn: z.number().int(),
  endAnchor: z.string(),
  endColumn: z.number().int(),
  citation: z.string().min(1).max(CITATION_MAX_LENGTH),
});

/** Runtime provider schema authority for {@link GeneratedInstructionCriterion}. */
export type GeneratedInstructionCriterion = z.infer<typeof GeneratedInstructionCriterion>;

/** A literal excerpt and its independently validated source span. */
export const Quote = z.strictObject({
  text: z.string().min(1).max(4096).regex(NO_SECRETS_LITERAL_PATTERN),
  sourceSpan: InstructionSourceSpan,
});
/** The parsed quote shape. */
export type Quote = z.infer<typeof Quote>;

/** A source-backed element description committed to the plan. */
export const ElementIntent = z.strictObject({
  description: z.string().min(1).max(4096).regex(NO_SECRETS_LITERAL_PATTERN),
  sourceSpan: InstructionSourceSpan,
  roleHint: z.string().regex(/^[a-z]+$/).optional(),
  quote: Quote.optional(),
});
/** The parsed source-backed element description. */
export type ElementIntent = z.infer<typeof ElementIntent>;

/** An element intent whose quote is required by the consuming operation. */
export const QuotedElementIntent = ElementIntent.safeExtend({ quote: Quote });
/** The parsed quoted element intent. */
export type QuotedElementIntent = z.infer<typeof QuotedElementIntent>;

/**
 * Provider-authored element attribution awaiting local verification.
 *
 * Anchors and columns use the same L<n>, one-based UTF-16, exclusive-end
 * vocabulary as {@link GeneratedInstructionCriterion}; citation checks text
 * only and cannot establish its own provenance.
 */
export const GeneratedElementIntent = z.strictObject({
  description: z.string().min(1).max(4096).regex(NO_SECRETS_LITERAL_PATTERN),
  roleHint: z.string().regex(/^[a-z]+$/).optional(),
  startAnchor: GeneratedInstructionCriterion.shape.startAnchor,
  startColumn: GeneratedInstructionCriterion.shape.startColumn,
  endAnchor: GeneratedInstructionCriterion.shape.endAnchor,
  endColumn: GeneratedInstructionCriterion.shape.endColumn,
  citation: z.string().min(1).max(CITATION_MAX_LENGTH),
  quote: z.strictObject({
    startAnchor: GeneratedInstructionCriterion.shape.startAnchor,
    startColumn: GeneratedInstructionCriterion.shape.startColumn,
    endAnchor: GeneratedInstructionCriterion.shape.endAnchor,
    endColumn: GeneratedInstructionCriterion.shape.endColumn,
    text: z.string().min(1).max(4096).regex(NO_SECRETS_LITERAL_PATTERN),
  }).optional(),
});
/** The parsed provider element-intent proposal. */
export type GeneratedElementIntent = z.infer<typeof GeneratedElementIntent>;

/** A provider element-intent proposal that must contain a quote. */
export const GeneratedQuotedElementIntent = GeneratedElementIntent.safeExtend({
  quote: GeneratedElementIntent.shape.quote.unwrap(),
});
/** The parsed provider proposal with a required quote. */
export type GeneratedQuotedElementIntent = z.infer<typeof GeneratedQuotedElementIntent>;

/**
 * A strict first-binding answer, including explicit no-match and ambiguity.
 * Wrap it in `ElementBindingProposalResponse` before sending it to a provider.
 *
 * @remarks
 * A found answer may have an empty name because an unnamed element can still
 * be locally verified by role and normalized name. Its role must remain
 * non-empty to identify the proposed accessibility role; a missing or null
 * name is not an unnamed-element answer. The runtime verifies uniqueness and
 * records the observed node rather than trusting the proposal as a locator.
 *
 * Built with `z.union` rather than `z.discriminatedUnion` because it emits
 * JSON Schema `anyOf` under the required object root instead of a nested
 * `oneOf`, which Codex's strict JSON Schema validation rejects.
 */
export const ElementBindingProposal = z.union([
  z.strictObject({ outcome: z.literal('found'), role: z.string().min(1), name: z.string() }),
  z.strictObject({ outcome: z.literal('none') }),
  z.strictObject({ outcome: z.literal('ambiguous') }),
]);
/** The parsed first-binding proposal. */
export type ElementBindingProposal = z.infer<typeof ElementBindingProposal>;

/**
 * The provider-facing element-binding response: one proposal under an object
 * root that both providers accept (#583).
 *
 * @remarks
 * Kept separate from {@link ElementBindingProposal} because this wrapper
 * exists only to satisfy providers' required object-root schema shape and is
 * unwrapped immediately after validation; callers work with the inner
 * three-outcome value.
 */
export const ElementBindingProposalResponse = z.strictObject({ proposal: ElementBindingProposal });
/** The parsed provider-facing element-binding response. */
export type ElementBindingProposalResponse = z.infer<typeof ElementBindingProposalResponse>;

/**
 * A committed instruction criterion with locally derived source provenance.
 *
 * Provider citations are absent from this shape. The committed span is the
 * only serialized provenance and is re-extracted from the current normalized
 * prompt before it becomes trusted metadata.
 */
export const InstructionCriterion = z.strictObject({
  id: InstructionCriterionId,
  kind: z.enum(['success', 'action']),
  sourceSpan: InstructionSourceSpan,
});

/** Runtime committed schema authority for {@link InstructionCriterion}. */
export type InstructionCriterion = z.infer<typeof InstructionCriterion>;

/**
 * Validates the bare variable name written by a `capture` step.
 *
 * Capture produces an identifier, whereas consumers use a separate reference
 * syntax to read run state.
 */
export const RunVariableName = z.string().regex(RUN_VARIABLE_NAME_PATTERN);

/**
 * The static name emitted by a capture for run-state use.
 */
export type RunVariableName = z.infer<typeof RunVariableName>;

/**
 * Validates a whole `{{run.*}}` consumer reference with one or more dotted
 * alphanumeric-or-underscore path segments.
 *
 * This whole-reference schema stays distinct from generic
 * {@link InterpolatableText}, which enforces secret safety without defining
 * token-level run-reference semantics.
 */
export const RunRef = z.string().regex(RUN_REF_PATTERN);

/**
 * The parsed consumer-side run reference, distinct from a producer-side
 * {@link RunVariableName} even though both ultimately identify run state.
 */
export type RunRef = z.infer<typeof RunRef>;

/**
 * Validates a Plan target name, used by every step to select its execution
 * session.
 */
const TargetName = z.string().min(1);

/**
 * The parsed Plan target name used by steps.
 */
export type TargetName = z.infer<typeof TargetName>;

/**
 * The base fields shared by all Plan steps.
 *
 * In v4, every step must include a `target` field that names the Plan target
 * whose session will execute the step. There is no Plan default: an absent
 * assignment fails at the schema boundary.
 */
const StepBase = { id: StepId, target: TargetName };

// Trace records retain concrete element locators; plan steps carry source-backed
// intents until grounding binds them to locators.
const ClickFields = { element: ElementRef };
const NavigateFields = { url: InterpolatableText };
const PressFields = {
  element: ElementRef,
  key: z.enum(['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp']),
};
const FillFields = { element: ElementRef, value: InterpolatableText };
const FillSecretFields = { element: ElementRef, secretRef: SecretRef };
const ClickIntentFields = { intent: ElementIntent };
const PressIntentFields = { intent: ElementIntent, key: PressFields.key };
const FillIntentFields = { intent: ElementIntent, value: FillFields.value };
const FillSecretIntentFields = { intent: ElementIntent, secretRef: FillSecretFields.secretRef };
// Provider-facing and committed AI steps share their execution contract; only
// secret naming intent is unresolved on the provider-facing side. One bundle
// prevents those common fields from drifting across the two representations.
const AiStepFields = {
  ...StepBase,
  kind: z.literal('ai'),
  instruction: InterpolatableText,
};
// Locator-free assertion fields retain the same value contract in plans and
// traces; locator-bearing plan assertions carry intent instead.
const TextVisibleFields = { text: InterpolatableText };
// Trace assertions record concrete locators, while text-visible and
// url-matches need no locator in either representation.
const ElementVisibleFields = { element: ElementRef };
const TextEqualsFields = { element: ElementRef, text: InterpolatableText };
const UrlMatchesFields = { pattern: InterpolatableText };
const ElementCountFields = { element: ElementRef, count: z.int().nonnegative() };
const ElementVisibleIntentFields = { intent: QuotedElementIntent };
const TextEqualsIntentFields = { intent: QuotedElementIntent, text: TextEqualsFields.text };
const ElementCountIntentFields = { intent: QuotedElementIntent, count: ElementCountFields.count };
const ConfirmsField = { confirms: z.array(StepId).min(1).optional() };
// Plan assertions gain an optional timing bundle in v4, shared by all five
// checks but excluded from TraceAssert: a replay observation records evidence,
// not the Plan's polling budget. The bound is an integer from 0 to 120000 ms.
const AssertTimingFields = { timeoutMs: z.int().min(0).max(120000).optional() };

/**
 * Validates an executable `click` action step.
 *
 * Its concrete branch preserves action-specific required fields in the
 * structural nested union, so generated JSON Schema does not need a runtime
 * refinement to express them.
 * A source-backed intent replaces a guessed locator in the plan.
 */
export const ClickAction = z.strictObject({
  ...StepBase,
  kind: z.literal('action'),
  action: z.literal('click'),
  ...ClickIntentFields,
});

/**
 * The parsed `action/click` step branch.
 */
export type ClickAction = z.infer<typeof ClickAction>;

/**
 * Validates an executable `navigate` action step.
 *
 * Navigation is not a secret-bearing operation, so it uses ordinary
 * interpolatable text while retaining that schema's prohibition on embedded
 * secret tokens.
 */
export const NavigateAction = z.strictObject({
  ...StepBase,
  kind: z.literal('action'),
  action: z.literal('navigate'),
  ...NavigateFields,
});

/**
 * The parsed `action/navigate` step branch.
 */
export type NavigateAction = z.infer<typeof NavigateAction>;

/**
 * Validates an executable keyboard `press` action step.
 *
 * Its closed key vocabulary remains small and reviewable, making a new key an
 * explicit schema evolution rather than arbitrary text a replay adapter might
 * not understand.
 * A source-backed intent replaces a guessed locator in the plan.
 */
export const PressAction = z.strictObject({
  ...StepBase,
  kind: z.literal('action'),
  action: z.literal('press'),
  ...PressIntentFields,
});

/**
 * The parsed `action/press` step branch.
 */
export type PressAction = z.infer<typeof PressAction>;

/**
 * Validates an executable non-secret `fill` action step.
 *
 * This branch cannot designate its value as secret. Ordinary literals and
 * run-state text use this path, while secret-bearing input requires the
 * distinct {@link FillSecretAction} branch.
 * A source-backed intent replaces a guessed locator in the plan.
 */
export const FillAction = z.strictObject({
  ...StepBase,
  kind: z.literal('action'),
  action: z.literal('fill'),
  ...FillIntentFields,
});

/**
 * The parsed `action/fill` step branch for non-secret input.
 */
export type FillAction = z.infer<typeof FillAction>;

/**
 * Validates an executable `fill-secret` action step.
 *
 * This dedicated branch is the central structural secret-safety rule: a
 * password cannot masquerade as a secret through a general text field, and a
 * literal or embedded token fails {@link SecretRef} validation. A committed
 * fill action stores exactly one already-resolved reference; naming intent is
 * confined to the separate provider-facing shape so no source provenance or
 * provider choice leaks into reviewed IR.
 * A source-backed intent replaces a guessed locator in the plan.
 */
export const FillSecretAction = z.strictObject({
  ...StepBase,
  kind: z.literal('action'),
  action: z.literal('fill-secret'),
  ...FillSecretIntentFields,
});

/**
 * The parsed `action/fill-secret` step branch.
 */
export type FillSecretAction = z.infer<typeof FillSecretAction>;

/**
 * Validates the action half of the plan-step union.
 *
 * Concrete nested branches, rather than optional fields or `.superRefine()`, keep zod and the
 * derived JSON Schema aligned on action-specific required fields.
 */
export const ActionStep = z.discriminatedUnion('action', [
  ClickAction,
  NavigateAction,
  PressAction,
  FillAction,
  FillSecretAction,
]);

/**
 * The parsed action-step union narrowed by its `action` discriminant.
 */
export type ActionStep = z.infer<typeof ActionStep>;

/**
 * Validates an assertion that a text value is visible anywhere relevant to
 * the current page.
 *
 * It has no element intent because text visibility is not an element check.
 * The shared field contract also keeps this plan assertion semantically
 * identical to its trace-verification counterpart.
 * `confirms` names the earlier actions this check establishes.
 */
export const TextVisibleCheck = z.strictObject({
  ...StepBase,
  kind: z.literal('assert'),
  check: z.literal('text-visible'),
  ...TextVisibleFields,
  ...AssertTimingFields,
  ...ConfirmsField,
});

/**
 * The parsed `assert/text-visible` step branch.
 */
export type TextVisibleCheck = z.infer<typeof TextVisibleCheck>;

/**
 * Validates an assertion that a particular element is visible.
 *
 * A source-backed intent replaces a guessed locator in the plan; the trace
 * retains the concrete locator used for recorded verification.
 * `confirms` names the earlier actions this check establishes.
 */
export const ElementVisibleCheck = z.strictObject({
  ...StepBase,
  kind: z.literal('assert'),
  check: z.literal('element-visible'),
  ...ElementVisibleIntentFields,
  ...AssertTimingFields,
  ...ConfirmsField,
});

/**
 * The parsed `assert/element-visible` step branch.
 */
export type ElementVisibleCheck = z.infer<typeof ElementVisibleCheck>;

/**
 * Validates an assertion that an element's text equals an expected value.
 *
 * Its expected text remains non-secret by construction, as with other
 * displayable assertion content. A shared field contract preserves that
 * secret-safety rule when the assertion is retained as replay evidence.
 * A source-backed intent replaces a guessed locator in the plan.
 * `confirms` names the earlier actions this check establishes.
 */
export const TextEqualsCheck = z.strictObject({
  ...StepBase,
  kind: z.literal('assert'),
  check: z.literal('text-equals'),
  ...TextEqualsIntentFields,
  ...AssertTimingFields,
  ...ConfirmsField,
});

/**
 * The parsed `assert/text-equals` step branch.
 */
export type TextEqualsCheck = z.infer<typeof TextEqualsCheck>;

/**
 * Validates an assertion that the current URL matches an expected pattern.
 *
 * The expected value is text rather than a URL type because it represents a
 * matching expression and retains the common prohibition on embedded secret
 * tokens. Its shared field contract carries that restriction into recorded
 * verification without a separate trace-only interpretation.
 * `confirms` names the earlier actions this check establishes.
 */
export const UrlMatchesCheck = z.strictObject({
  ...StepBase,
  kind: z.literal('assert'),
  check: z.literal('url-matches'),
  ...UrlMatchesFields,
  ...AssertTimingFields,
  ...ConfirmsField,
});

/**
 * The parsed `assert/url-matches` step branch.
 */
export type UrlMatchesCheck = z.infer<typeof UrlMatchesCheck>;

/**
 * Validates an assertion about how many elements match a locator.
 *
 * Zero is a valid and useful expected count; negative and fractional values
 * cannot describe a DOM element count. Sharing the field contract with trace
 * verification ensures a replay cannot weaken that numeric boundary.
 * A source-backed intent replaces a guessed locator in the plan.
 * `confirms` names the earlier actions this check establishes.
 */
export const ElementCountCheck = z.strictObject({
  ...StepBase,
  kind: z.literal('assert'),
  check: z.literal('element-count'),
  ...ElementCountIntentFields,
  ...AssertTimingFields,
  ...ConfirmsField,
});

/**
 * The parsed `assert/element-count` step branch.
 */
export type ElementCountCheck = z.infer<typeof ElementCountCheck>;

/**
 * Validates the assertion half of the plan-step union.
 *
 * Keeping the check discriminator flat avoids an awkward nested property and
 * lets the generated nested `oneOf` describe the valid shapes exactly.
 * The plan's source-backed intents become concrete trace locators when bound.
 */
export const AssertStep = z.discriminatedUnion('check', [
  TextVisibleCheck,
  ElementVisibleCheck,
  TextEqualsCheck,
  UrlMatchesCheck,
  ElementCountCheck,
]);

/**
 * The parsed assertion-step union narrowed by its `check` discriminant.
 */
export type AssertStep = z.infer<typeof AssertStep>;

/**
 * Validates a capture step that records an element's value into run state.
 *
 * Capture produces a bare variable identifier; run-state consumers use the
 * distinct reference syntax.
 * A source-backed intent replaces a guessed locator in the plan.
 */
export const CaptureStep = z.strictObject({
  ...StepBase,
  kind: z.literal('capture'),
  intent: ElementIntent,
  variable: RunVariableName,
});

/**
 * The parsed capture-step branch.
 */
export type CaptureStep = z.infer<typeof CaptureStep>;

/**
 * Validates one resolved secret use recorded on a committed AI step.
 *
 * A committed use stores only its reference. Source authorization is no
 * longer plan metadata: allowlist consent is evaluated at the operation
 * boundary, while duplicate AI uses are normalized after deterministic naming.
 */
export const AiStepSecretUse = z.strictObject({ ref: SecretRef });
export type AiStepSecretUse = z.infer<typeof AiStepSecretUse>;

/**
 * Validates an AI-directed step as a pure generation artifact.
 *
 * Keeping execution results outside the plan preserves digest stability. When
 * a previously replayed trace exists, it lives solely in
 * {@link GroundingDocument}. Secret uses are optional rather than defaulted:
 * omission and an explicit empty list both express no use at this boundary but
 * remain distinct serialized values for deterministic digesting. Canonical
 * ordering and omission policy therefore belong before this schema is used to
 * persist a generated plan, not in validation.
 * `confirms` names the earlier actions this step establishes.
 */
export const AiStep = z.strictObject({
  ...AiStepFields,
  ...ConfirmsField,
  secrets: z.array(AiStepSecretUse).optional(),
  instructionCoverage: z.array(InstructionCriterion).min(1),
});

/**
 * The parsed AI-step branch, preserving the distinction between omitted
 * secret uses and an explicitly empty list.
 */
export type AiStep = z.infer<typeof AiStep>;

/**
 * The Plan IR AI-step contract with required instruction coverage.
 *
 * @remarks
 * This consumer-facing alias preserves the required non-empty field already
 * enforced by {@link AiStep}; it is not a second runtime authority.
 */
export type InstructionCoveredAiStep = AiStep & {
  /** Locally attributed success and action criteria in canonical source order. */
  readonly instructionCoverage: readonly InstructionCriterion[];
};

/**
 * Validates one ordered instruction in a generated plan.
 *
 * Fully enumerated nested branches let JSON Schema express the same action-
 * and check-specific required fields instead of relying on refinements that
 * only zod can execute.
 */
export const Step = z.discriminatedUnion('kind', [ActionStep, AssertStep, CaptureStep, AiStep]);

/**
 * The parsed outer step union narrowed by its `kind` discriminant.
 */
export type Step = z.infer<typeof Step>;

/** The Plan IR step union with instruction-covered AI branches. */
export type InstructionCoveredStep = Step;

/**
 * Represents the intermediate steps after instruction coverage is attributed
 * but before secret names become committed references.
 *
 * A discriminated union mirrors the final step vocabulary rather than using a
 * broad `Omit` over the whole union. Only secret-bearing variants differ:
 * fill-secret exposes an optional naming choice and AI exposes optional
 * per-use choices, while every other branch is already safe to commit. This
 * narrow gap lets instruction provenance and secret naming evolve
 * independently without provider-only fields entering Plan IR.
 */
/** Fill-secret action after instruction attribution, before its secret name is resolved. */
interface AttributedFillSecretAction {
  readonly id: StepId;
  readonly kind: 'action';
  readonly action: 'fill-secret';
  readonly intent: ElementIntent;
  readonly secret?: SecretNameChoice;
}

/** AI step after instruction attribution, before its secret uses are named. */
interface AttributedAiStep {
  readonly id: StepId;
  readonly kind: 'ai';
  readonly instruction: InterpolatableText;
  readonly secrets?: readonly GeneratedAiStepSecretUse[];
  readonly instructionCoverage: readonly InstructionCriterion[];
}

export type InstructionAttributedSteps = readonly (
  | ClickAction
  | NavigateAction
  | PressAction
  | FillAction
  | AttributedFillSecretAction
  | TextVisibleCheck
  | ElementVisibleCheck
  | TextEqualsCheck
  | UrlMatchesCheck
  | ElementCountCheck
  | CaptureStep
  | AttributedAiStep
)[];

/** Validates a provider-authored click with an unattributed element intent. */
export const GeneratedClickAction = z.strictObject({
  ...StepBase,
  kind: z.literal('action'),
  action: z.literal('click'),
  intent: GeneratedElementIntent,
});
/** The provider-facing click proposal. */
export type GeneratedClickAction = z.infer<typeof GeneratedClickAction>;

/** Validates a provider-authored press with an unattributed element intent. */
export const GeneratedPressAction = z.strictObject({
  ...StepBase,
  kind: z.literal('action'),
  action: z.literal('press'),
  intent: GeneratedElementIntent,
  key: PressFields.key,
});
/** The provider-facing press proposal. */
export type GeneratedPressAction = z.infer<typeof GeneratedPressAction>;

/** Validates a provider-authored fill with an unattributed element intent. */
export const GeneratedFillAction = z.strictObject({
  ...StepBase,
  kind: z.literal('action'),
  action: z.literal('fill'),
  intent: GeneratedElementIntent,
  value: FillFields.value,
});
/** The provider-facing fill proposal. */
export type GeneratedFillAction = z.infer<typeof GeneratedFillAction>;

/**
 * Validates a provider-authored `fill-secret` action before local naming.
 *
 * Providers may provide a naming choice while local naming resolves the final
 * secret reference.
 */
export const GeneratedFillSecretAction = z.strictObject({
  ...StepBase,
  kind: z.literal('action'),
  action: z.literal('fill-secret'),
  // Provider output carries an unattributed intent for local verification.
  intent: GeneratedElementIntent,
  secret: SecretNameChoice.optional(),
});

/**
 * The provider-facing `action/fill-secret` branch awaiting local name
 * resolution.
 */
export type GeneratedFillSecretAction = z.infer<typeof GeneratedFillSecretAction>;

/**
 * Validates the action portion of a provider-authored step response.
 *
 * Element actions carry unattributed intents; the secret branch also carries
 * an optional naming choice until local policy resolves the final reference.
 */
export const GeneratedActionStep = z.discriminatedUnion('action', [
  GeneratedClickAction,
  NavigateAction,
  GeneratedPressAction,
  GeneratedFillAction,
  GeneratedFillSecretAction,
]);

/**
 * The provider-facing action union narrowed by its `action` discriminant.
 */
export type GeneratedActionStep = z.infer<typeof GeneratedActionStep>;

/** Validates a provider text-visibility check with no element intent. */
export const GeneratedTextVisibleCheck = z.strictObject({
  ...StepBase,
  kind: z.literal('assert'),
  check: z.literal('text-visible'),
  ...TextVisibleFields,
  ...AssertTimingFields,
  ...ConfirmsField,
});
/** The provider-facing text-visibility proposal. */
export type GeneratedTextVisibleCheck = z.infer<typeof GeneratedTextVisibleCheck>;

/** Validates a provider element-visibility check with an unattributed intent. */
export const GeneratedElementVisibleCheck = z.strictObject({
  ...StepBase,
  kind: z.literal('assert'),
  check: z.literal('element-visible'),
  intent: GeneratedQuotedElementIntent,
  ...AssertTimingFields,
  ...ConfirmsField,
});
/** The provider-facing element-visibility proposal. */
export type GeneratedElementVisibleCheck = z.infer<typeof GeneratedElementVisibleCheck>;

/** Validates a provider text-equality check with an unattributed intent. */
export const GeneratedTextEqualsCheck = z.strictObject({
  ...StepBase,
  kind: z.literal('assert'),
  check: z.literal('text-equals'),
  intent: GeneratedQuotedElementIntent,
  text: TextEqualsFields.text,
  ...AssertTimingFields,
  ...ConfirmsField,
});
/** The provider-facing text-equality proposal. */
export type GeneratedTextEqualsCheck = z.infer<typeof GeneratedTextEqualsCheck>;

/** Validates a provider URL check with no element intent. */
export const GeneratedUrlMatchesCheck = z.strictObject({
  ...StepBase,
  kind: z.literal('assert'),
  check: z.literal('url-matches'),
  ...UrlMatchesFields,
  ...AssertTimingFields,
  ...ConfirmsField,
});
/** The provider-facing URL-match proposal. */
export type GeneratedUrlMatchesCheck = z.infer<typeof GeneratedUrlMatchesCheck>;

/** Validates a provider element-count check with an unattributed intent. */
export const GeneratedElementCountCheck = z.strictObject({
  ...StepBase,
  kind: z.literal('assert'),
  check: z.literal('element-count'),
  intent: GeneratedQuotedElementIntent,
  count: ElementCountFields.count,
  ...AssertTimingFields,
  ...ConfirmsField,
});
/** The provider-facing element-count proposal. */
export type GeneratedElementCountCheck = z.infer<typeof GeneratedElementCountCheck>;

/** Validates provider assertion proposals before local intent attribution. */
export const GeneratedAssertStep = z.discriminatedUnion('check', [
  GeneratedTextVisibleCheck,
  GeneratedElementVisibleCheck,
  GeneratedTextEqualsCheck,
  GeneratedUrlMatchesCheck,
  GeneratedElementCountCheck,
]);
/** The provider-facing assertion union. */
export type GeneratedAssertStep = z.infer<typeof GeneratedAssertStep>;

/** Validates a provider capture with an unattributed element intent. */
export const GeneratedCaptureStep = z.strictObject({
  ...StepBase,
  kind: z.literal('capture'),
  intent: GeneratedElementIntent,
  variable: RunVariableName,
});
/** The provider-facing capture proposal. */
export type GeneratedCaptureStep = z.infer<typeof GeneratedCaptureStep>;

/**
 * Validates one provider-authored AI-step secret naming choice.
 *
 * An empty strict object deliberately means that the provider declines every
 * optional naming rung. Local policy then supplies a deterministic ordinal,
 * so the provider cannot manufacture an unconstrained reference.
 */
export const GeneratedAiStepSecretUse = z.union([SecretNameChoice, z.strictObject({})]);
export type GeneratedAiStepSecretUse = z.infer<typeof GeneratedAiStepSecretUse>;

/**
 * Validates a provider-authored AI step before local secret-name resolution.
 *
 * The shared AI-step fields remain identical to the committed step, leaving
 * only optional secret-name choices to be resolved locally.
 */
export const GeneratedAiStep = z.strictObject({
  ...AiStepFields,
  secrets: z.array(GeneratedAiStepSecretUse).optional(),
  instructionCoverage: z.array(GeneratedInstructionCriterion).min(1),
  verificationIntent: z.array(z.lazy(() => VerificationIntent)).min(1),
});

/**
 * The provider-facing AI-step branch awaiting local instruction coverage and
 * secret-name resolution.
 */
export type GeneratedAiStep = z.infer<typeof GeneratedAiStep>;

/**
 * A full provider-only assertion proposal for one named success criterion.
 *
 * @remarks
 * The assertion is a bounded representability claim, not semantic proof. It
 * is discarded after generation validates the exact success-ID bijection and
 * never enters Plan IR, agentic metadata, or grounding. A strict Zod object
 * validates this provider-only interface.
 */
export interface VerificationIntent {
  /** Success criterion for which the provider proposes terminal evidence. */
  readonly criterionId: InstructionCriterionId;

  /** Complete assertion from the supported serializable vocabulary. */
  readonly assertion: TraceAssert;
}

/** Runtime provider schema authority for {@link VerificationIntent}. */
export const VerificationIntent: z.ZodType<VerificationIntent> = z.lazy(() => z.strictObject({
  criterionId: InstructionCriterionId,
  assertion: TraceAssert,
}));

/**
 * The provider AI-step shape carrying citations and transient verification
 * intents.
 *
 * @remarks
 * This consumer-facing alias reflects both required arrays already enforced
 * by {@link GeneratedAiStep}, the single provider-shape authority.
 */
export type GeneratedInstructionCoveredAiStep = GeneratedAiStep & {
  /** Non-empty provider citations awaiting local attribution. */
  readonly instructionCoverage: readonly GeneratedInstructionCriterion[];

  /** One full transient assertion intent for every success criterion. */
  readonly verificationIntent: readonly VerificationIntent[];
};

/**
 * Validates one complete provider-authored step before locally deterministic
 * fields are assembled into a committed plan.
 *
 * Element actions, assertions, and captures carry unattributed provider
 * intents that local policy verifies before commitment.
 */
export const GeneratedStep = z.discriminatedUnion('kind', [
  GeneratedActionStep,
  GeneratedAssertStep,
  GeneratedCaptureStep,
  GeneratedAiStep,
]);
// In v4 both requested and policy-validated response schemas require each
// GeneratedStep's Target name. A missing name is invalid even with one Target;
// the generation use case does not fill it in after validation.

/**
 * The provider-facing outer step union narrowed by its `kind` discriminant.
 */
export type GeneratedStep = z.infer<typeof GeneratedStep>;

/**
 * Validates a recorded `click` trace action.
 *
 * It reuses executable-click target semantics while keeping trace records
 * distinct from plan-step identification.
 */
export const TraceClick = z.strictObject({
  type: z.literal('click'),
  ...ClickFields,
});

/**
 * The parsed `click` branch of a grounding trace.
 */
export type TraceClick = z.infer<typeof TraceClick>;

/**
 * Validates a recorded `navigate` trace action.
 *
 * Recorded navigation retains the same secret-token exclusion as executable
 * navigation.
 */
export const TraceNavigate = z.strictObject({
  type: z.literal('navigate'),
  ...NavigateFields,
});

/**
 * The parsed `navigate` branch of a grounding trace.
 */
export type TraceNavigate = z.infer<typeof TraceNavigate>;

/**
 * Validates a recorded keyboard `press` trace action.
 *
 * Sharing {@link PressAction}'s closed vocabulary prevents replay recordings
 * from expanding the executable behavior silently.
 */
export const TracePress = z.strictObject({
  type: z.literal('press'),
  ...PressFields,
});

/**
 * The parsed `press` branch of a grounding trace.
 */
export type TracePress = z.infer<typeof TracePress>;

/**
 * Validates a recorded non-secret `fill` trace action.
 *
 * Grounding traces are committed data, so this action receives the same
 * secret-token exclusion as the live fill action.
 */
export const TraceFill = z.strictObject({
  type: z.literal('fill'),
  ...FillFields,
});

/**
 * The parsed non-secret `fill` branch of a grounding trace.
 */
export type TraceFill = z.infer<typeof TraceFill>;

/**
 * Validates a recorded secret fill trace action.
 *
 * Grounding traces are committed, so recording a password keystroke preserves
 * a reference rather than its literal value.
 */
export const TraceFillSecret = z.strictObject({
  type: z.literal('fill-secret'),
  ...FillSecretFields,
});

/**
 * The parsed secret `fill-secret` branch of a grounding trace.
 */
export type TraceFillSecret = z.infer<typeof TraceFillSecret>;

/**
 * Validates one action in a grounding trace.
 *
 * Shared field bundles mirror action-step bundles so plans and traces cannot
 * drift on the meaning of an executable verb.
 */
export const TraceAction = z.discriminatedUnion('type', [
  TraceClick,
  TraceNavigate,
  TracePress,
  TraceFill,
  TraceFillSecret,
]);

/**
 * The parsed trace-action union narrowed by its `type` discriminant.
 */
export type TraceAction = z.infer<typeof TraceAction>;

/**
 * Validates an assertion observation retained in an AI trace.
 *
 * Assertion traces use the same two discriminator levels as plan assertions:
 * the outer trace category keeps them distinct from executable actions, while
 * the check branch selects its required evidence fields. Reusing the plan
 * field bundles prevents a recorded verification from accepting a shape that
 * the equivalent plan assertion rejects, and strict branches keep every
 * requirement visible to generated JSON Schema.
 *
 * Criterion identifiers deliberately do not belong to this serializable
 * union. Agentic controllers carry the optional tag as separate journal
 * metadata so replay assertions retain one stable public shape.
 */
export const TraceAssert = z.discriminatedUnion('check', [
  z.strictObject({
    type: z.literal('assert'),
    check: z.literal('text-visible'),
    ...TextVisibleFields,
  }),
  z.strictObject({
    type: z.literal('assert'),
    check: z.literal('element-visible'),
    ...ElementVisibleFields,
  }),
  z.strictObject({
    type: z.literal('assert'),
    check: z.literal('text-equals'),
    ...TextEqualsFields,
  }),
  z.strictObject({
    type: z.literal('assert'),
    check: z.literal('url-matches'),
    ...UrlMatchesFields,
  }),
  z.strictObject({
    type: z.literal('assert'),
    check: z.literal('element-count'),
    ...ElementCountFields,
  }),
]);

/**
 * The parsed assertion-observation union narrowed by its `check`
 * discriminant.
 */
export type TraceAssert = z.infer<typeof TraceAssert>;

/**
 * Validates one chronological entry in an AI trace.
 *
 * A single outer discriminator gives the trace an ordered journal containing
 * both actions and observations without blurring their different replay
 * roles. Its structural branches deliberately replace optional payload
 * fields or refinement logic, preserving the same contract in JSON Schema.
 */
export const TraceEntry = z.discriminatedUnion('type', [TraceAction, TraceAssert]);

/**
 * The parsed chronological trace-entry union narrowed by its `type`
 * discriminant.
 */
export type TraceEntry = z.infer<typeof TraceEntry>;

/**
 * Validates the replayable journal recorded for an AI-directed step.
 *
 * Event history can be empty when an agent needs only to observe and verify
 * the page, but replayable success requires at least one verification
 * assertion. The minimum is structural rather than a refinement so derived
 * JSON Schema preserves the requirement. Keeping event history and terminal
 * verification in one shared record prevents grounding storage and agentic
 * replay inputs from growing independent, subtly different trace shapes.
 */
export const TraceRecord = z.strictObject({
  events: z.array(TraceEntry),
  verification: z.array(TraceAssert).min(1),
  verificationCoverage: z.record(InstructionCriterionId, z.int().nonnegative()).optional(),
});

/**
 * The parsed replayable AI-trace record, including its non-empty terminal
 * verification evidence.
 */
export type TraceRecord = z.infer<typeof TraceRecord>;

/** Criterion-to-terminal-verification indices stored in canonical trace data. */
export const VerificationCoverage = z.record(InstructionCriterionId, z.int().nonnegative());

/** Runtime schema authority for {@link VerificationCoverage}. */
export type VerificationCoverage = z.infer<typeof VerificationCoverage>;

/**
 * The additive Grounding-v1 trace storage shape.
 *
 * @remarks
 * Optionality exists only so coverage-less historical traces remain
 * parseable. It does not make proof optional for newly persisted or replayed
 * traces. {@link TraceRecord} owns the optional storage field directly; this
 * alias names that compatibility boundary without creating another authority.
 */
export type TraceRecordWithCoverageStorage = TraceRecord;

/**
 * Validates grounding v4 evidence for an intent-bound accessibility locator.
 *
 * @remarks
 * The digest binds the locator to the committed intent preimage; provenance
 * distinguishes a literal quote match from an AI-proposed first binding.
 * The locator uses {@link GroundingElementLocator} so a confirmed unnamed
 * binding survives document validation and replay. Keeping the shared
 * non-empty-name reference here would reject that binding at persistence,
 * even if the entry itself carried the current version's name.
 */
export const ElementGroundingEntryV4 = z.strictObject({
  kind: z.literal('element'),
  locator: GroundingElementLocator,
  fingerprint: Fingerprint,
  intentDigest: HexSha256,
  provenance: z.enum(['quoted-match', 'ai-proposed']),
});
/** The parsed grounding v4 element entry. */
export type ElementGroundingEntryV4 = z.infer<typeof ElementGroundingEntryV4>;

/** Identifies a neighboring accessible-name contribution. */
export type FingerprintNameSlot = 'parent' | 'siblingBefore' | 'siblingAfter';
/** Validates a neighboring accessible-name slot. */
export const FingerprintNameSlot = z.enum(['parent', 'siblingBefore', 'siblingAfter']);

/** Separates target structure from independently changing neighboring names. */
export type FingerprintComponents = {
  readonly algorithm: 'a11y-components-v1';
  readonly structure: string;
  readonly parentName: string;
  readonly siblingBeforeName: string | null;
  readonly siblingAfterName: string | null;
};
/**
 * Validates the complete, strict component record.
 *
 * @remarks All hashes use HexSha256. Missing siblings require null
 * name hashes, never omitted fields; a synthetic-root parent still has a hash.
 */
export const FingerprintComponents = z.strictObject({
  algorithm: z.literal('a11y-components-v1'),
  structure: HexSha256,
  parentName: HexSha256,
  siblingBeforeName: HexSha256.nullable(),
  siblingAfterName: HexSha256.nullable(),
});

// One strict shared record owns field validation and unknown-key rejection;
// the branches below constrain only the relationships between optional fields.
const ElementGroundingEntryFields = z.strictObject({
  ...ElementGroundingEntryV4.shape,
  components: FingerprintComponents.optional(),
  ignoredNames: z.array(FingerprintNameSlot).optional(),
}).meta({ id: 'ElementGroundingEntryFields' });

// Both intersection operands reject unknown keys. The shared record validates
// these fields; branches merely admit them without repeating their definitions.
const SharedElementFieldPresence = {
  kind: z.unknown(),
  locator: z.unknown(),
  fingerprint: z.unknown(),
  intentDigest: z.unknown(),
  provenance: z.unknown(),
};

const ComponentsWithSiblingBeforeName = FingerprintComponents.extend({ siblingBeforeName: HexSha256 });
const ComponentsWithSiblingAfterName = FingerprintComponents.extend({ siblingAfterName: HexSha256 });
const ComponentsWithBothSiblingNames = FingerprintComponents.extend({
  siblingBeforeName: HexSha256,
  siblingAfterName: HexSha256,
});

/**
 * Validates an element record without accepting unknown fields.
 *
 * @remarks Enumerated structural branches require components whenever
 * ignoredNames exists, with non-null hashes for every named slot. Enumerating
 * ordered nonempty tuples preserves uniqueness and ordering in public JSON
 * Schema as well as runtime validation.
 * One invalid entry invalidates the whole document. Shape validation does
 * not prove that fingerprint and components came from the same observation.
 */
export const ElementGroundingEntryV5 = z.intersection(ElementGroundingEntryFields, z.union([
  z.strictObject({
    ...SharedElementFieldPresence,
    components: FingerprintComponents.optional(),
    ignoredNames: z.never().optional(),
  }),
  z.strictObject({
    ...SharedElementFieldPresence,
    components: FingerprintComponents,
    ignoredNames: z.tuple([z.literal('parent')]),
  }),
  z.strictObject({
    ...SharedElementFieldPresence,
    components: ComponentsWithSiblingBeforeName,
    ignoredNames: z.tuple([z.literal('siblingBefore')]),
  }),
  z.strictObject({
    ...SharedElementFieldPresence,
    components: ComponentsWithSiblingAfterName,
    ignoredNames: z.tuple([z.literal('siblingAfter')]),
  }),
  z.strictObject({
    ...SharedElementFieldPresence,
    components: ComponentsWithSiblingBeforeName,
    ignoredNames: z.tuple([z.literal('parent'), z.literal('siblingBefore')]),
  }),
  z.strictObject({
    ...SharedElementFieldPresence,
    components: ComponentsWithSiblingAfterName,
    ignoredNames: z.tuple([z.literal('parent'), z.literal('siblingAfter')]),
  }),
  z.strictObject({
    ...SharedElementFieldPresence,
    components: ComponentsWithBothSiblingNames,
    ignoredNames: z.tuple([z.literal('siblingBefore'), z.literal('siblingAfter')]),
  }),
  z.strictObject({
    ...SharedElementFieldPresence,
    components: ComponentsWithBothSiblingNames,
    ignoredNames: z.tuple([z.literal('parent'), z.literal('siblingBefore'), z.literal('siblingAfter')]),
  }),
]));

/** An element record with structurally validated component and slot combinations. */
export type ElementGroundingEntryV5 = z.infer<typeof ElementGroundingEntryV5>;

/**
 * Validates grounding recorded for an AI-directed step.
 *
 * Requiring a complete trace makes an `ai` entry evidence of a successful
 * agentic execution; an absent record expresses that no trace has been
 * recorded yet. Its events may be empty only when verification is non-empty;
 * an empty verification list, including a record with both lists empty, is
 * invalid. As a strict object, the entry also rejects unknown keys, keeping
 * all four trace-container boundary cases explicit and portable to JSON
 * Schema.
 */
export const AiGroundingEntry = z.strictObject({
  kind: z.literal('ai'),
  trace: TraceRecord,
});

/**
 * The parsed `ai` grounding branch with replayable terminal verification.
 */
export type AiGroundingEntry = z.infer<typeof AiGroundingEntry>;

/**
 * Validates the distinct grounding records for element-based and AI-directed
 * steps.
 *
 * The kind separates intent-bound element evidence (locator,
 * fingerprint, intent digest, and provenance) from an AI execution trace.
 */
export const GroundingEntry = z.union([
  ElementGroundingEntryV5,
  AiGroundingEntry,
]);

/**
 * The parsed grounding-entry union narrowed by its `kind` discriminant.
 */
export type GroundingEntry = z.infer<typeof GroundingEntry>;

/**
 * Represents every value that can exist in RFC 8259 JSON and therefore in a
 * serializable generator-metadata record.
 *
 * The recursive definition deliberately excludes `undefined`, bigint,
 * functions, symbols, and other JavaScript-only values before they can reach
 * canonical JSON serialization. Cycles are not separately detected: real IR
 * documents originate from parsed JSON and therefore cannot be cyclic; a
 * hand-constructed cyclic test double is a caller error, not a product input
 * this schema needs a special traversal solely to reject.
 */
export type JsonValueT =
  | string
  | number
  | boolean
  | null
  | JsonValueT[]
  | { [key: string]: JsonValueT };

/**
 * Validates {@link JsonValueT} recursively for `generatorMeta` values.
 *
 * The explicit `z.ZodType<JsonValueT>` annotation breaks TypeScript's
 * self-referential inference cycle. `z.unknown()` would admit values that
 * cannot live in a committed JSON artifact.
 */
export const JsonValue: z.ZodType<JsonValueT> = z.lazy(() => z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(JsonValue),
  z.record(z.string(), JsonValue),
]));

/**
 * Validates the complete generated plan document that is reviewed and
 * committed beside its source test prompt.
 *
 * Duplicate step IDs are the sole semantic rule outside JSON Schema: projected
 * uniqueness cannot be expressed by `uniqueItems`, which compares complete
 * values. The refinement reports a duplicate at the later step's ID so the
 * generator can direct a repair to the offending location.
 *
 * This implementation accepts and emits only the current literal version.
 * That version enters `inputsDigest`; older versions are rejected rather than
 * retained as compatibility union branches.
 */
// The v4 refinement also rejects a step naming an absent Target and a Target
// key unused by every step. These two directions keep the Plan's Target set
// exact before config projection or digest comparison; no default fills a gap.
export const PlanDocument = z.strictObject({
  schemaVersion: z.literal(PLAN_SCHEMA_VERSION),
  source: z.strictObject({ inputsDigest: HexSha256 }),
  generatorMeta: z.record(z.string(), JsonValue).optional(),
  targets: z.record(z.string(), TargetDefinition),
  steps: z.array(Step),
}).superRefine((plan, ctx) => {
  const seen = new Set<string>();
  const targetNames = new Set(Object.keys(plan.targets));

  for (const [index, step] of plan.steps.entries()) {
    if (seen.has(step.id)) {
      ctx.addIssue({
        code: 'custom',
        message: `duplicate step id: ${step.id}`,
        path: ['steps', index, 'id'],
      });
    }
    if (!targetNames.has(step.target)) {
      ctx.addIssue({
        code: 'custom',
        message: `step target is not defined: ${step.target}`,
        path: ['steps', index, 'target'],
      });
    }
    seen.add(step.id);
  }

  for (const targetName of targetNames) {
    const usedByStep = plan.steps.some((step) => step.target === targetName);
    if (!usedByStep) {
      ctx.addIssue({
        code: 'custom',
        message: `unused target: ${targetName}`,
        path: ['targets', targetName],
      });
    }
  }

  for (const issue of validateConfirms(plan.steps)) {
    // Carry the closed-set cause in params.confirmsCode so generation can report and retry a specific violation instead of schema-mismatch.
    ctx.addIssue({ code: 'custom', message: issue.message, path: [...issue.path], params: { confirmsCode: issue.code } });
  }
});

/**
 * The parsed generated plan used for canonical serialization and digest
 * computation. Callers must not hand-edit an IR object to bypass validation.
 */
export type PlanDocument = z.infer<typeof PlanDocument>;

/**
 * Complete current Plan IR shape at the instruction-coverage boundary.
 *
 * @remarks
 * {@link PlanDocument} itself uses the current literal version and derives its
 * static type from Zod. Older versions are not union branches and therefore
 * have no compatibility path through Plan validation.
 */
export type InstructionCoveredPlanDocument = PlanDocument;

/**
 * Validates only the provider-authored portion of a generated plan response.
 *
 * In v4, every response step must include a target name selected by the
 * provider. The generation use case projects the available Target definitions
 * into the provider context and does not fill in missing step targets. Local
 * provenance and schema versioning are added before validating the completed
 * {@link PlanDocument}.
 */
export const GeneratedPlanResponse = z.strictObject({
  steps: z.array(GeneratedStep),
  generatorMeta: z.record(z.string(), JsonValue).optional(),
  // Ambiguities describe steps whose target cannot be determined; the
  // optional assumptions field describes every other dependency of the plan
  // that the prompt does not state. The ambiguity value contract stays unchanged.
  // Optionality preserves existing provider and fake responses, but null,
  // non-arrays, and non-string assumption items remain schema mismatches
  // rather than being coerced. Policy and Request variants inherit the field
  // through extend. Heal Stage 2 advertises it through this shared response
  // schema but discards the accepted value.
  ambiguities: z.array(JsonValue),
  assumptions: z.array(z.string()).optional(),
});

/**
 * Validates the provider response at the local generation-policy boundary.
 *
 * The policy accepts an empty transient intent for an action-only AI step so
 * it can report the actionable missing-success-criterion diagnostic,
 * while retaining the strict generated-response contract for every other
 * provider field. Keeping this acceptance contract beside the requested
 * response shape lets producer provenance diagnose changes to either side of
 * the provider boundary independently (Issue #204).
 */
export const GeneratedPlanResponseForPolicy = GeneratedPlanResponse.extend({
  steps: z.array(z.union([
    GeneratedStep,
    GeneratedAiStep.extend({
      verificationIntent: z.array(z.strictObject({
        criterionId: InstructionCriterionId,
        assertion: JsonValue,
      })),
    }),
  ])),
});

/**
 * Defines the provider request schema sent to {@link AiExecutor.execute}.
 *
 * Both adapters validate the structured response with this JSON Schema through
 * AJV before {@link GeneratedPlanResponseForPolicy} or any local policy sees
 * it. It must admit an empty transient intent for a genuinely action-only AI
 * step; otherwise the generic transport boundary rejects that response before
 * instruction coverage can report its specific missing-success-criterion
 * diagnostic. This is deliberately distinct from
 * {@link GeneratedPlanResponseForPolicy}, whose local acceptance boundary
 * accepts strict and relaxed AI shapes for a separate purpose (Issue #214).
 * The steps union reuses {@link GeneratedStep}'s own non-AI members alongside
 * one relaxed AI branch, rather than embedding {@link GeneratedStep} itself
 * (which still carries the strict AI branch): each `kind` maps to exactly one
 * schema, so the compiled JSON Schema carries no competing AI alternatives.
 * Only `verificationIntent`'s
 * minimum length differs from {@link GeneratedAiStep};
 * `instructionCoverage` keeps its minimum length, `secrets` and shared
 * `AiStepFields` remain identical, and {@link VerificationIntent}'s element
 * shape is unchanged. {@link GeneratedPlanResponse} remains the committed-plan
 * provider-shape authority, while
 * {@link GeneratedPlanResponseForPolicy} remains the separate local
 * acceptance contract.
 */
export const GeneratedPlanResponseRequest = GeneratedPlanResponse.extend({
  steps: z.array(z.discriminatedUnion('kind', [
    GeneratedActionStep,
    GeneratedAssertStep,
    GeneratedCaptureStep,
    GeneratedAiStep.extend({
      verificationIntent: z.array(z.lazy(() => VerificationIntent)),
    }),
  ])),
});
/** Provider request-response shape used for `AiExecutor.execute()`'s `responseSchema` type parameter. */
export type GeneratedPlanResponseRequest = z.infer<typeof GeneratedPlanResponseRequest>;

/**
 * The validated, provider-authored portion from which a complete plan is
 * assembled locally.
 */
export type GeneratedPlanResponse = z.infer<typeof GeneratedPlanResponse>;

/** The provider step union with required coverage fields on every AI branch. */
export type GeneratedInstructionCoveredStep =
  | Exclude<GeneratedStep, GeneratedAiStep>
  | GeneratedInstructionCoveredAiStep;

/**
 * Provider response shape whose AI steps carry complete instruction-coverage
 * citations and transient verification intents, prior to local attribution.
 *
 * This type is never a parse target on its own — no schema `.safeParse`s it
 * directly. It names the shape a generated response takes between three
 * separate runtime boundaries a response crosses in order. First, each
 * adapter's AJV check validates the raw provider payload against
 * {@link GeneratedPlanResponseRequest}'s compiled JSON Schema, the strict
 * transport contract; it admits an empty `verificationIntent` array (without
 * loosening `instructionCoverage` or the retained intent-element shape) so a
 * genuinely action-only AI step, which has no success criterion to attach an
 * intent to, is not rejected before it can reach a more specific local
 * diagnosis. Second, {@link GeneratedPlanResponseForPolicy}'s `.safeParse` is
 * the local generation-policy boundary. It also admits the empty array —
 * every response reaching it already passed the transport boundary above —
 * and it independently widens each intent's `assertion` to `JsonValue`
 * rather than reusing that boundary's stricter element shape, keeping this
 * contract self-sufficient instead of assuming an AJV pass already happened.
 * The specific `success-criterion-missing` and `intent-id-missing`
 * diagnostics for an admitted empty array are reported afterward, by
 * {@link prepareInstructionCoveredSteps}'s instruction-coverage validation,
 * not by this `.safeParse` step itself. Third, {@link PlanDocument}'s
 * `.safeParse` is the committed-plan authority, reached only once local
 * attribution replaces this type's provider-facing citations and transient
 * intents with committed `sourceSpan` provenance —
 * {@link GeneratedInstructionCoveredStep} is therefore a pre-attribution,
 * provider-facing shape, not the committed one.
 */
export type GeneratedInstructionCoveredPlanResponse = Omit<
  GeneratedPlanResponse,
  'steps'
> & {
  readonly steps: readonly GeneratedInstructionCoveredStep[];
};

/**
 * Validates the committed grounding cache associated with one plan digest.
 *
 * Entry keys associate grounding with descriptive plan steps instead of
 * fragile positions, while the plan digest makes stale grounding detectable
 * by provenance validation. Grounding is the sole authority for an AI step's
 * trace: {@link AiStep} has no execution-result field, and only an `ai` entry
 * records its trace.
 *
 * A run-pipeline implementation must leave an entry unchanged after
 * successfully replaying its existing trace, must write a new `ai` entry —
 * creating one where none exists or overwriting an existing one — after a
 * successful `executeAgentic` call, and must leave any existing entry
 * untouched when `executeAgentic` fails or aborts. This preserves a
 * previously good trace and prevents a failed or partial execution from
 * becoming replay data.
 *
 * Legacy document reads use a separate schema so the write boundary always
 * validates the current format.
 */
export const GroundingDocument = z.strictObject({
  schemaVersion: z.literal(GROUNDING_SCHEMA_VERSION),
  planDigest: HexSha256,
  entries: z.record(StepId, GroundingEntry),
});

/**
 * The parsed grounding cache for a particular generated plan.
 */
export type GroundingDocument = z.infer<typeof GroundingDocument>;

/**
 * Preserves the declared v4 document shape independently of the current-version
 * document type so advancing the write version cannot change legacy reads.
 * The legacy element entry and AI entry may be reused without coupling the
 * document's version discriminator to the current write format.
 */
export type GroundingDocumentV4 = {
  readonly schemaVersion: 4;
  readonly planDigest: string;
  readonly entries: Record<string, ElementGroundingEntryV4 | AiGroundingEntry>;
};
/**
 * Validates the frozen legacy document shape.
 *
 * @remarks A document declaring v4 rejects components and ignoredNames,
 * even though these fields are legal in the current write format.
 */
export const GroundingDocumentV4: z.ZodType<GroundingDocumentV4> = z.strictObject({
  schemaVersion: z.literal(READABLE_OLD_GROUNDING_SCHEMA_VERSIONS[0]),
  planDigest: HexSha256,
  entries: z.record(StepId, z.discriminatedUnion('kind', [ElementGroundingEntryV4, AiGroundingEntry])),
});

/** A validated document retaining its declared version for canonical checks. */
export type ReadGroundingDocument = GroundingDocumentV4 | GroundingDocument;

/**
 * Reads grounding using the schema for its declared version.
 *
 * @param value - Decoded, untrusted grounding JSON.
 * @returns A validated document preserving the read version and shape.
 * @throws When the version or document shape is unsupported or invalid.
 * @remarks Callers compare coverage-bearing source text against this
 * read-version form before using it in the current format. Reading alone
 * never migrates or rewrites the artifact.
 */
export function readGroundingDocument(value: unknown): ReadGroundingDocument {
  return z.union([GroundingDocumentV4, GroundingDocument]).parse(value);
}

/** AI grounding entry whose trace may carry additive coverage storage. */
export type AiGroundingEntryWithCoverageStorage = Omit<AiGroundingEntry, 'trace'> & {
  /** Legacy-compatible trace storage before semantic coverage narrowing. */
  readonly trace: TraceRecordWithCoverageStorage;
};

/** Grounding entry union with coverage-aware AI trace storage. */
export type GroundingEntryWithCoverageStorage =
  | Exclude<GroundingEntry, AiGroundingEntry>
  | AiGroundingEntryWithCoverageStorage;

/**
 * Grounding-v1 projection after strict coverage-aware schema validation.
 *
 * @remarks
 * This projection retains document version 1 and names the nested AI trace
 * extension already owned by {@link TraceRecord}. The Zod-inferred
 * {@link GroundingDocument} remains the sole runtime authority.
 */
export type GroundingDocumentWithCoverageStorage = GroundingDocument;
