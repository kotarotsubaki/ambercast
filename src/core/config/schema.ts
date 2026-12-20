/*
 * Centralizes configuration vocabulary that lower-level consumers can share
 * without depending on the configuration-loading layer. The target schema is
 * imported from core IR rather than recreated here so plans, digest inputs,
 * browser ports, and config files have one target definition to evolve.
 */

import { z } from 'zod';
import { type SecretName, TargetDefinition, SecretName as SecretNameSchema } from '#core/ir/schema.js';
import { UI_EXECUTOR_KINDS, type UiExecutorKind as CoreUiExecutorKind } from '#core/executor/kinds.js';

/** Shared explanation for the incremental repair dispatch budget. */
export const HEAL_MAX_STEP_REPAIRS_DESCRIPTION = 'Hard limit on real provider dispatches started during incremental repair. Charged at dispatch time regardless of outcome. Includes element confirmation dispatches. Excludes the cache-only baseline and Stage 3.';

/**
 * Describes the bounded provider-attempt policy exposed by configuration.
 *
 * This shared literal keeps the generated JSON Schema and every configuration
 * surface aligned on the same user-facing contract. Heal repairs are excluded
 * because their one-shot dispatch policy is intentionally independent from
 * regular generation.
 */
export const AI_MAX_GENERATE_ATTEMPTS_DESCRIPTION = 'Maximum provider attempts per prompt during generate when the local validators reject a response. Between 1 and 5, default 2. Never applies to heal repairs.';

/**
 * Describes the per-dispatch deadline shared by every provider call.
 *
 * Keeping the literal here makes the configuration schema, CLI help, and
 * reference documentation one byte-identical public contract rather than
 * independently maintained paraphrases.
 */
export const AI_TIMEOUT_MS_DESCRIPTION = 'Deadline in milliseconds for one provider dispatch. Applies to every generate, run, and heal dispatch. The heal case deadline is an admission boundary only, so an admitted dispatch may still run up to this value. Default 600000.';

/**
 * The executor kind vocabulary for UI executors.
 *
 * @remarks
 * Validation derives its closed vocabulary from the core executor tuple so
 * config, ports, and registry cannot drift as new kinds are added.
 */
export const UiExecutorKind = z.enum(UI_EXECUTOR_KINDS);
export type UiExecutorKind = CoreUiExecutorKind;

/**
 * The executor configuration shape for a target.
 *
 * @remarks
 * The kind is explicit so a configuration file selects an executor, while
 * the browser may be omitted. Loading supplies the browser default before
 * runtime consumers receive {@link ResolvedUiExecutorConfig}.
 */
export const UiExecutorConfig = z.strictObject({
  kind: UiExecutorKind,
  browser: z.literal('chromium').optional(),
});
export type UiExecutorConfig = z.infer<typeof UiExecutorConfig>;

/**
 * Schema for a target as it may appear in a partial configuration file.
 *
 * @remarks
 * `healReplayIsolation` is optional only at this boundary so existing files
 * remain valid. Loading supplies the conservative `stateful` default before
 * any runtime consumer receives the target; keeping that defaulting out of
 * the IR target schema prevents live replay policy from becoming a plan or
 * input-digest dependency.
 * Like `healReplayIsolation`, `resolveTimeoutMs` is optional at this raw
 * configuration-file boundary. `copyTargets` supplies its resolved 5000 ms
 * default before any runtime consumer receives the target, while
 * `toTargetDefinition` keeps its three-field projection free of this
 * live-only setting so it never becomes a plan or input-digest dependency.
 * In v4 configuration accepts an optional web surface and description while
 * using `executor` for runtime UI executor selection.
 * The Plan projection omits description and executor; the optional surface
 * resolves to web before the strict Plan definition is formed.
 */
// storageState accepts an optional nonempty path string. It is runtime-only:
// neither path nor content enters TargetDefinition, plans, or inputsDigest.
// Configuration validation never reads the file; case preflight owns that
// check so commands which only inspect artifacts need no state file.
export const TargetConfigEntry = z.strictObject({
  storageState: z.string().min(1).optional(),
  surface: z.literal('web').optional(),
  description: z.string().optional(),
  baseUrl: TargetDefinition.shape.baseUrl,
  secretSinkOrigins: TargetDefinition.shape.secretSinkOrigins,
  locale: TargetDefinition.shape.locale,
  executor: UiExecutorConfig.optional(),
  healReplayIsolation: z.enum(['idempotent', 'stateful']).optional(),
  resolveTimeoutMs: z.int().min(0).max(60000).optional(),
});

/**
 * Fully resolved target settings available to command and runtime selection.
 *
 * Unlike {@link TargetConfigEntry}, this type requires
 * `healReplayIsolation` and `executor`: callers use it to reject healing
 * against a stateful target before executor work starts, and the executor
 * default is resolved during loading.
 * `resolveTimeoutMs` is likewise required here because `copyTargets` resolves
 * an omitted configuration value to 5000 ms before runtime selection. Like
 * `healReplayIsolation`, it stays outside `toTargetDefinition`'s three-field
 * projection, so no plan or input digest carries the live-only timeout.
 */
// Resolved storageState retains an optional config-directory absolute path,
// without exposing authentication content to the plan projection.
export type ResolvedTargetConfigEntry =
  Omit<z.infer<typeof TargetConfigEntry>, 'healReplayIsolation' | 'resolveTimeoutMs'> & {
    readonly healReplayIsolation: 'idempotent' | 'stateful';
    readonly resolveTimeoutMs: number;
    readonly executor: ResolvedUiExecutorConfig;
  };

/**
 * The fully resolved executor configuration.
 *
 * @remarks
 * This is a plain type because loading has already parsed the untrusted
 * {@link UiExecutorConfig} and supplied its browser default. Runtime consumers
 * can therefore rely on both fields being present without parsing them again.
 * Its kind follows the shared executor vocabulary rather than a local literal.
 */
export type ResolvedUiExecutorConfig = {
  readonly kind: UiExecutorKind;
  readonly browser: 'chromium';
};

/**
 * Validates the parsed contents of a present Ambercast configuration file.
 *
 * @remarks
 * A file that exists must identify its schema through `$schema`, while every
 * setting remains optional to support partial overrides. The no-file case is
 * a separate valid input handled outside this schema. Its `targets` member
 * extends the IR target contract only at the configuration boundary by adding
 * the configuration-only `healReplayIsolation` field.
 */
export const RawConfig = z.strictObject({
  $schema: z.string(),
  testDir: z.string().optional(),
  runsDir: z.string().optional(),
  testMatch: z.array(z.string()).optional(),
  testIgnore: z.array(z.string()).optional(),
  targets: z.record(z.string(), TargetConfigEntry).optional(),
  defaultTarget: z.string().optional(),
  // Secret consent is optional only in raw configuration so existing projects
  // retain their no-secret default; loading supplies the resolved empty set.
  // Reusing SecretName prevents this boundary from growing a third spelling
  // grammar beside Plan IR and report validation.
  secrets: z.strictObject({
    allow: z.union([z.array(SecretNameSchema), z.literal('*')]),
  }).optional(),
  ai: z.strictObject({
    provider: z.enum(['claude', 'codex', 'auto']).optional(),
    timeoutMs: z.int().positive().optional().describe(AI_TIMEOUT_MS_DESCRIPTION),
    /**
     * Lets a partial configuration override regular generation's bounded
     * validation-retry policy without making heal repairs inherit it.
     *
     * Loading supplies the stable default when this field is absent, so the
     * schema keeps it optional at the configuration-file boundary while every
     * runtime consumer receives a resolved number.
     */
    maxGenerateAttempts: z.int().min(1).max(5).optional().describe(AI_MAX_GENERATE_ATTEMPTS_DESCRIPTION),
  }).optional(),
  viewer: z.strictObject({
    port: z.int().min(1).max(65_535).optional(),
  }).optional(),
  ci: z.strictObject({
    heal: z.boolean().optional(),
    updateGroundingCache: z.boolean().optional(),
  }).optional(),
  /*
   * Repository policy makes grounding a required committed companion or a
   * local, uncommitted cache. Check uses it to map a fresh plan's grounding
   * lifecycle finding, and a future init command uses the same contract
   * when it scaffolds .gitignore; schema validation keeps both consumers on
   * one finite vocabulary.
   *
   * Local write-back chooses whether run may persist changed grounding
   * automatically outside CI or only after its --update-cache request. It is
   * separate from repository policy because a project may waive committed
   * grounding while still choosing an explicit local persistence boundary.
   */
  grounding: z.strictObject({
    repositoryPolicy: z.enum(['committed', 'uncommitted']).optional(),
    localWriteBack: z.enum(['auto', 'explicit']).optional(),
  }).optional(),
  heal: z.strictObject({
    maxStepRepairs: z.int().positive().optional().describe(HEAL_MAX_STEP_REPAIRS_DESCRIPTION),
    caseTimeoutMs: z.int().positive().optional(),
  }).optional(),
});

/**
 * Represents the validated shape of a present partial configuration file.
 *
 * This inferred type stays coupled to {@link RawConfig}, so a schema change
 * cannot quietly leave parsed configuration consumers on a different shape.
 */
export type RawConfig = z.infer<typeof RawConfig>;

/**
 * Supplies only the resolved paths required to derive test companion layout.
 *
 * @remarks
 * Keeping this surface to two absolute, normalized, dot-segment-free paths
 * lets core layout remain independent of targets, AI settings, viewer
 * settings, and CI policy, which do not affect path derivation.
 */
export interface LayoutConfig {
  readonly testDir: string;
  readonly runsDir: string;
}

/**
 * Describes the complete, resolved configuration supplied to application
 * consumers.
 *
 * @remarks
 * This type structurally extends {@link LayoutConfig}, allowing a complete
 * configuration to satisfy the layout resolver without an adapter or a
 * duplicate path representation. Nested values are readonly so loading can
 * establish one stable configuration snapshot. Its `projectRoot` identifies
 * the basis used to relativize report paths before they become public.
 */
export interface ResolvedConfig extends LayoutConfig {
  readonly projectRoot: string;
  readonly testMatch: readonly string[];
  readonly testIgnore: readonly string[];
  readonly targets: Readonly<Record<string, Readonly<ResolvedTargetConfigEntry>>>;
  readonly defaultTarget?: string;
  /**
   * Resolved execution-consent policy for committed secret names.
   *
   * An explicit array remains readonly because normalization deduplicates and
   * UTF-16-sorts it once during loading; `'*'` means authorization without
   * supplying a projected naming candidate.
   */
  readonly secrets: Readonly<{ allow: readonly SecretName[] | '*' }>;
  /**
   * AI-provider policy with a positive, resolved per-call timeout and a
   * bounded generation retry budget.
   *
   * The fully resolved shape makes command composition name the normal
   * generation policy explicitly instead of reinterpreting optional raw
   * configuration. Heal keeps its one-attempt repair policy at its own call
   * boundary.
   */
  readonly ai: Readonly<{
    readonly provider: 'claude' | 'codex' | 'auto';
    readonly timeoutMs: number;
    /** Maximum provider attempts for one prompt during regular generation. */
    readonly maxGenerateAttempts: number;
  }>;
  readonly viewer: Readonly<{ port: number }>;
  readonly ci: Readonly<{ heal: boolean; updateGroundingCache: boolean }>;
  /*
   * Check reads repositoryPolicy to turn a fresh plan's grounding
   * inspection into its lifecycle status, while a future init command
   * reads it when choosing its .gitignore scaffold. Outside CI, localWriteBack
   * gates the grounding persistence run performs after a case completes:
   * auto permits local
   * persistence by default, whereas explicit requires the invocation's
   * --update-cache request. CI ignores localWriteBack and permits a write
   * only through --update-cache or ci.updateGroundingCache. Keeping the pair
   * together makes those separate
   * repository and persistence choices available without reinterpreting raw
   * configuration at either consumer.
   */
  readonly grounding: Readonly<{
    repositoryPolicy: 'committed' | 'uncommitted';
    localWriteBack: 'auto' | 'explicit';
  }>;
  /**
   * Resolved limits for one healing case.
   *
   * `caseTimeoutMs` is always available because healing establishes one
   * case-wide deadline before baseline replay. It establishes an admission
   * boundary for starting a new repair phase or dispatch, without interrupting
   * work already in flight or invalidating a commit already produced. See
   * {@link HEAL_MAX_STEP_REPAIRS_DESCRIPTION} for the dispatches controlled
   * when `maxStepRepairs` is present.
   */
  readonly heal: Readonly<{ maxStepRepairs?: number; caseTimeoutMs: number }>;
}

/**
 * Captures configuration-related environment values before domain validation.
 *
 * @remarks
 * `aiProviderRaw` remains a plain string because the system adapter that reads
 * the environment only captures external data. Configuration loading owns
 * validation against the supported provider vocabulary, keeping that adapter
 * free of configuration-domain policy.
 */
export interface ConfigEnvSnapshot {
  readonly configPathOverride?: string;
  readonly aiProviderRaw?: string;
}
