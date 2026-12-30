/**
 * Declares the generation-time semantic inputs that stale committed plans.
 *
 * This core-owned boundary represents static prompt and response contracts
 * directly, while revision counters stand in for usecase-layer transforms
 * that core must not import. One closed manifest serves both aggregate
 * freshness and compact diagnostics (Issue #204).
 */

import {
  GENERATE_PLAN_TASK_INSTRUCTION,
  GENERATOR_PROMPT_TEMPLATE,
} from '#core/ai/prompt-envelope.js';
import { typedJsonSchema } from '#core/ai/typed-json-schema.js';
import { sha256HexOfCanonicalJson } from '#core/ir/digest.js';
import {
  GeneratedPlanResponseRequest,
  GeneratedPlanResponseForPolicy,
  type JsonValueT,
} from '#core/ir/schema.js';

/**
 * Records human-maintained revisions for producer transforms outside core.
 *
 * The counters change only when their corresponding transform can change a
 * committed plan's meaning. The secret-policy counter therefore covers the
 * provider-facing naming-choice contract as well as local policy validation;
 * otherwise a changed response shape could evade freshness detection. Hashing
 * source files would violate architecture layering, so explicit revisions make
 * that semantic dependency reviewable.
 */
export const PLAN_PRODUCER_SEMANTIC_REVISIONS = Object.freeze({
  instructionCoveragePolicy: 3,
  generatorSecretPolicy: 5,
  elementIntentPolicy: 1,
} as const);

/**
 * Contains every declared semantic input to the producer bundle.
 *
 * Required members make omissions visible to TypeScript at manifest and
 * diagnostic call sites instead of allowing a wider runtime object to add
 * unreviewed provenance inputs.
 */
export interface PlanProducerBundleInputs {
  readonly generatorPromptTemplate: string;
  readonly generatorTaskInstruction: string;
  readonly generatedPlanResponseSchema: JsonValueT;
  readonly generatedPlanResponseLocalContract: JsonValueT;
  readonly instructionCoveragePolicyRevision: number;
  readonly generatorSecretPolicyRevision: number;
  readonly elementIntentPolicyRevision: number;
}

/**
 * Names the fixed manifest components for inventory and diagnostic checks.
 *
 * This list reflects semantic inputs rather than source-module names, so it
 * stays aligned with the closed input contract even when implementation files
 * are reorganized.
 */
export const PLAN_PRODUCER_BUNDLE_COMPONENT_NAMES = Object.freeze([
  'generatorPromptTemplate',
  'generatorTaskInstruction',
  'generatedPlanResponseSchema',
  'generatedPlanResponseLocalContract',
  'instructionCoveragePolicyRevision',
  'generatorSecretPolicyRevision',
  'elementIntentPolicyRevision',
] as const satisfies readonly (keyof PlanProducerBundleInputs)[]);

/**
 * Represents the exact JSON-shaped producer manifest.
 *
 * The mapped type preserves the required input keys rather than widening to a
 * string record, allowing the fingerprint preimage to remain closed.
 */
export type PlanProducerBundleManifest = { readonly [K in keyof PlanProducerBundleInputs]: JsonValueT };

/**
 * Reconstructs the closed manifest from declared producer inputs.
 *
 * Each declared member is copied into a fixed preimage rather than hashing
 * `inputs` directly, so extra runtime properties can
 * never silently affect committed-plan freshness.
 *
 * @param inputs - The complete semantic producer contract.
 * @returns The JSON-shaped provenance manifest.
 */
export function planProducerBundleManifest(inputs: PlanProducerBundleInputs): PlanProducerBundleManifest {
  return {
    generatorPromptTemplate: inputs.generatorPromptTemplate,
    generatorTaskInstruction: inputs.generatorTaskInstruction,
    generatedPlanResponseSchema: inputs.generatedPlanResponseSchema,
    generatedPlanResponseLocalContract: inputs.generatedPlanResponseLocalContract,
    instructionCoveragePolicyRevision: inputs.instructionCoveragePolicyRevision,
    generatorSecretPolicyRevision: inputs.generatorSecretPolicyRevision,
    elementIntentPolicyRevision: inputs.elementIntentPolicyRevision,
  };
}

/**
 * Computes the canonical aggregate fingerprint of a producer manifest.
 *
 * This reuses the IR canonical-JSON hash primitive so producer provenance and
 * other artifact digests share serialization
 * invariants rather than duplicating hashing behavior.
 *
 * @param inputs - The complete semantic producer contract.
 * @returns The lowercase SHA-256 producer-bundle fingerprint.
 */
export function computePlanProducerBundleFingerprint(inputs: PlanProducerBundleInputs): string {
  return sha256HexOfCanonicalJson(planProducerBundleManifest(inputs));
}

/**
 * Computes the fingerprint for the live generation producer configuration.
 *
 * This convenience wrapper centralizes static prompt, schema, and
 * transform-revision assembly so use cases cannot diverge from the manifest
 * recorded in generated-plan provenance.
 *
 * @returns The current lowercase SHA-256 producer-bundle fingerprint.
 */
export function planProducerBundleFingerprint(): string {
  return computePlanProducerBundleFingerprint(liveProducerBundleInputs());
}

/**
 * Assembles the semantic inputs for the live generation producer.
 *
 * This factory is the assembly point for static templates, response contracts,
 * and transform revisions. Sharing it with diagnostics
 * prevents the recorded component breakdown from describing different inputs
 * than the convenience fingerprint used for freshness.
 *
 * @returns The current complete producer-bundle input contract.
 */
export function liveProducerBundleInputs(): PlanProducerBundleInputs {
  return {
    generatorPromptTemplate: GENERATOR_PROMPT_TEMPLATE,
    // The two target-instruction branches mirror generate.ts with runtime
    // interpolations as placeholders. The architecture coverage test enforces
    // the match so freshness describes the instructions actually sent to
    // providers.
    generatorTaskInstruction: JSON.stringify([
      GENERATE_PLAN_TASK_INSTRUCTION,
      '${…} ${…}',
      '${…} Assign target: ${…} to every step. Leave ambiguities empty. In assumptions, list each assumption the plan depends on that the prompt does not state, such as an inferred page path or URL. Never put secret values or secret references in assumptions. If the prompt requires a browser state that the plan does not establish, such as being signed out after an earlier step signed in on the same target, add one item to assumptions that starts with "Not covered by this plan: " and names that requirement. A target with savedBrowserState: true loads a saved browser state; whether it is signed in is unknown.',
      '${…} Assign a target name to every step using the prompt and context.targets. If a step does not identify a target, use context.defaultTarget when provided. List a step in ambiguities only when its target still cannot be determined; the steps may then be empty. In assumptions, list each other assumption the plan depends on that the prompt does not state, such as an inferred page path or URL. Never put secret values or secret references in assumptions. If the prompt requires a browser state that the plan does not establish, such as being signed out after an earlier step signed in on the same target, add one item to assumptions that starts with "Not covered by this plan: " and names that requirement. A target with savedBrowserState: true loads a saved browser state; whether it is signed in is unknown.',
    ]),
    generatedPlanResponseSchema: typedJsonSchema(GeneratedPlanResponseRequest) as unknown as JsonValueT,
    generatedPlanResponseLocalContract: typedJsonSchema(GeneratedPlanResponseForPolicy) as unknown as JsonValueT,
    instructionCoveragePolicyRevision: PLAN_PRODUCER_SEMANTIC_REVISIONS.instructionCoveragePolicy,
    generatorSecretPolicyRevision: PLAN_PRODUCER_SEMANTIC_REVISIONS.generatorSecretPolicy,
    elementIntentPolicyRevision: PLAN_PRODUCER_SEMANTIC_REVISIONS.elementIntentPolicy,
  };
}

/**
 * Provides a compact, per-component explanation of a bundle fingerprint.
 *
 * Large prompt and schema values are represented by individual hashes, while
 * compact revision integers remain readable raw values. This avoids
 * duplicating complete schemas and templates into every generated artifact.
 */
export interface PlanProducerBundleComponentDiagnostics {
  readonly generatorPromptTemplate: string;
  readonly generatorTaskInstruction: string;
  readonly generatedPlanResponseSchema: string;
  readonly generatedPlanResponseLocalContract: string;
  readonly instructionCoveragePolicyRevision: number;
  readonly generatorSecretPolicyRevision: number;
  readonly elementIntentPolicyRevision: number;
}

/**
 * Derives the compact diagnostic breakdown for `generatorMeta`.
 *
 * Diagnostics remain non-authoritative: they explain a freshness mismatch but
 * never participate in replay plan digests.
 *
 * @param inputs - The complete semantic producer contract.
 * @returns Per-component hashes and revision values for diagnostics.
 */
export function planProducerBundleComponentDiagnostics(
  inputs: PlanProducerBundleInputs,
): PlanProducerBundleComponentDiagnostics {
  return {
    generatorPromptTemplate: sha256HexOfCanonicalJson(inputs.generatorPromptTemplate),
    generatorTaskInstruction: sha256HexOfCanonicalJson(inputs.generatorTaskInstruction),
    generatedPlanResponseSchema: sha256HexOfCanonicalJson(inputs.generatedPlanResponseSchema),
    generatedPlanResponseLocalContract: sha256HexOfCanonicalJson(inputs.generatedPlanResponseLocalContract),
    instructionCoveragePolicyRevision: inputs.instructionCoveragePolicyRevision,
    generatorSecretPolicyRevision: inputs.generatorSecretPolicyRevision,
    elementIntentPolicyRevision: inputs.elementIntentPolicyRevision,
  };
}
