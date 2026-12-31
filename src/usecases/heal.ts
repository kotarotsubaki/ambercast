import type { AmbercastError } from '#core/errors/types.js';
import type { ResolvedConfig } from '#core/config/schema.js';
import type { FsIoError } from '#core/errors/fs-io-error.js';
import { reportError } from '#report/error-mapping.js';
import type { ExecutedRunResult, GeneratorAssumptionWarning, HealStageOneNotEligibleReason, RepairTraceEntry, StepResult } from '#report/schema.js';
import type { StorageAdapter } from '#ports/storage.js';
import type { RunCaseOutcome, RunDeps } from './run.js';
import { assertStorageStatesReady } from './storage-state.js';
import { StorageStateInvalidError } from '#core/errors/storage-state-invalid-error.js';
import { buildConfirmsIndex, isRetiredPlanVersion, run, validateTrustedInstructionCoveredPlanText } from './run.js';
import { generate, prepareInstructionCoveredSteps, projectAllowedNames } from './generate.js';
import { inspectGroundingArtifactText } from './check-grounding.js';
import { computePlanDigest } from '#core/ir/digest.js';
import { deriveCurrentPlanInputProvenance } from '#core/ai/plan-input-provenance.js';
import { normalizeTestMd, type NormalizedTestMd } from '#core/ir/normalize.js';
import { toCanonicalArtifactText } from '#core/ir/canonical-json.js';
import { dropNavigateConfirms } from '#core/ir/confirms-validation.js';
import { groundingRecoveryModeForStep } from '#core/ir/grounding-recovery-mode.js';
import { GROUNDING_SCHEMA_VERSION, GeneratedPlanResponse, readGroundingDocument, type ReadGroundingDocument, PlanDocument, type JsonValueT, type SecretName, type StepId } from '#core/ir/schema.js';
import { deriveRequiredCapabilities, UI_CAPABILITIES } from '#core/ir/capabilities.js';
import { ExecutorUnsupportedError } from '#core/errors/executor-unsupported-error.js';
import type { LayoutResolver } from '#core/layout/resolve.js';
import { typedJsonSchema } from '#core/ai/typed-json-schema.js';
import { buildGeneratorTask } from '#core/ai/prompt-envelope.js';
import { projectPlanTargets } from '#core/target/resolve.js';
import { TargetUnresolvedError } from '#core/errors/target-unresolved-error.js';
import { ConfigInvalidError } from '#core/errors/config-invalid-error.js';
import { scanLegacySecretSyntax } from '#core/ir/secret-syntax-scan.js';
import { SecretSyntaxRejectedError } from '#core/errors/secret-syntax-rejected-error.js';
import { assertNoEnvVarCollision } from '#core/secrets/env-var-name.js';
import { deriveStage2ReplacementSecretNames } from './secret-naming.js';
import { secretNameFor } from '#core/ir/secret-ref.js';
import { assertNoLiteralSecrets, assertSecretUsesAllowed, enumerateSecretUses } from './generator-secret-policy.js';
import { validateRunReferences } from './run-reference-policy.js';
import type { StageTwoRejectionReason } from '#ports/system.js';
import { buildProposalChanges, type RepairChange } from './heal-proposal.js';
import { isLegacyShapedTrace, validateCommittedInstructionCoverage } from './instruction-coverage-policy.js';
import { FsIoError as FsIoErrorClass } from '#core/errors/fs-io-error.js';
import { MissingPlanError } from '#core/errors/missing-plan-error.js';
import { AmbercastError as AmbercastErrorClass } from '#core/errors/types.js';
import { UnexpectedCrashError } from '#core/errors/unexpected-crash-error.js';
import { BatchInterruptionTracker } from './batch-interruption.js';
import { obligationFingerprintMatches } from '#core/ir/obligation-fingerprint.js';
import { validateCommittedElementIntent } from './element-intent-policy.js';
import { joinPath } from '#core/paths.js';
import { IntegrityViolationError } from '#core/errors/integrity-violation-error.js';
import { StaleIrError } from '#core/errors/stale-ir-error.js';
import { isRepairableNavigationFailure } from '#usecases/run.js';
import { AiExecutorUnavailableError } from '#core/errors/ai-executor-unavailable-error.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { ZodError } from 'zod';
import { SecretConsentRequiredError } from '#core/errors/secret-consent-required-error.js';
import { SecretEnvVarCollisionError } from '#core/errors/secret-env-var-collision-error.js';
import { SecretLiteralRejectedError } from '#core/errors/secret-literal-rejected-error.js';
import {
  buildStage2RepairContext,
  type RepairHistoryEntry,
  type ReplayMeasurement,
  type TrustedPlan,
} from './heal-provider-context.js';
import { createHealAiDispatchBudget } from './heal-ai-dispatch-budget.js';
import { assertPromptPathsEligible } from './prompt-path-eligibility.js';
import { composeAiDeadline, isAiDeadlineTimeout } from '#core/ai/ai-deadline.js';

/**
 * Selection and write-intent choices for one healing batch.
 *
 * @remarks
 * Healing owns discovery-only listing so it can return the same selected-file
 * identities without opening plans, grounding, or a browser. `dryRun` changes
 * persistence rather than measurement: attempts still use their private
 * overlay so their reported evidence describes the candidate that was tried.
 * `yes` is retained here as the caller's authorization input, while the
 * runtime owns the interactive confirmation boundary.
 */
export interface HealOptions {
  /** Already-absolute prompt paths, or an empty list to use configured discovery. */
  readonly files: readonly string[];

  /** Optional explicit target name; an invalid name never falls back. */
  readonly target?: string;

  /** Whether an otherwise empty selected set may succeed. */
  readonly allowEmpty?: boolean;

  /** Whether candidate artifact writes remain buffered for the whole batch. */
  readonly dryRun: boolean;

  /** Whether the runtime may commit pending candidates without prompting. */
  readonly yes: boolean;

  /** Whether to return selected identities without attempting a repair. */
  readonly list: boolean;
}

/**
 * Dependencies available to healing, including its resolved case-wide limits.
 *
 * @remarks
 * Healing deliberately replaces, rather than widens, `RunDeps.config`: ordinary
 * replay must not acquire a heal-specific configuration requirement merely
 * because healing reuses it. The intersection retains the established replay
 * configuration surface while making the resolved `heal` limits available to
 * the state machine before it schedules any repair work. Containment remains
 * an injected capability because filesystem-aware adapter composition belongs
 * to runtime; each case supplies its own evidence-directory root when it
 * needs the capability.
 */
export type HealDeps = Omit<RunDeps, 'config'> & {
  readonly config: RunDeps['config'] & Pick<ResolvedConfig, 'heal'>;

  /**
   * Produces the write-only containment boundary for one case's evidence root.
   *
   * @remarks
   * This remains injected because adapter composition belongs to runtime; it is
   * a function rather than a pre-bound view because every case has a distinct root.
   */
  readonly containWrites: (root: string) => Pick<StorageAdapter, 'writeText' | 'writeBinary' | 'ensureDir'>;
};

/** A selected file retained for discovery-only or interruption reporting. */
export type HealListedFile = { readonly file: string };

/**
 * A case-scoped failure that prevents healing from reaching a replay result.
 *
 * Preconditions such as an untrusted plan or grounding companion remain
 * errors rather than repair candidates: healing changes execution failures
 * against trustworthy artifacts, while artifact lifecycle recovery belongs to
 * generation and ordinary replay.
 */
export interface HealCaseError {
  /** Prompt file whose precondition or storage operation failed. */
  readonly file: string;

  /** Classified failure preserved for common report and exit-code policy. */
  readonly error: AmbercastError;
}

/**
 * The execution-backed result for one healed case.
 *
 * @remarks
 * The two first-failure indices identify the first failed or errored step
 * before and after repair. They equal `plan.steps.length` when every step
 * passed, that step's index when a failed or errored step produces evidence,
 * and `-1` when failure occurs before any step produces evidence.
 * `stage3Error` records failure while producing a full regenerated candidate;
 * `finalReplayError` records the classified failure attached to the last
 * replay actually performed. They remain separate because successful
 * regeneration can still lead to a browser, integrity, AI, or I/O failure
 * while replaying its candidate.
 *
 * Warnings exist only on a healed outcome and carry generator-assumption
 * warnings from an accepted Stage 3 candidate.
 *
 * Heal owns warning filtering and typing; report validation is defensive,
 * since a warnings key on another outcome would replace the report with an
 * emergency envelope. Application policy remains independent of warnings.
 */
interface HealCaseOutcomeBase {
  /** Stable case identity shared by report rows and pending commits. */
  readonly id: string;

  /** Source prompt for the completed repair attempt. */
  readonly file: string;

  /** Companion plan path retained for execution-backed report identity. */
  readonly planFile: string;

  /**
   * Conservative progress classification for this repair attempt.
   *
   * The name distinguishes measured repair progress from the later runtime
   * application decision represented by report schema 3.0.
   */
  readonly repairOutcome: 'healed' | 'partially-healed' | 'unresolved' | 'no-changes-needed';

  /** Evidence returned by the last replay that was actually performed. */
  readonly steps: readonly StepResult[];

  /** Final state of every Target session from the retained replay. */
  readonly sessions: ExecutedRunResult['sessions'];

  /** Human-readable replay explanation paired with the retained evidence. */
  readonly explanation: string;

  /** Measured case duration before report-boundary integer normalization. */
  readonly durationMs: number;

  /** Counts admissions at the case budget so nested run/generate work cannot be double-counted. */
  readonly aiCalls: number;

  /** Baseline first-failure index: all passed → N (`plan.steps.length`); first failed/error step → its index; pre-evidence failure → -1 (below every real index). */
  readonly baselineFirstFailureIndex: number;

  /** Final first-failure index: all passed → N (`plan.steps.length`); first failed/error step → its index; pre-evidence failure → -1 (below every real index). */
  readonly finalFirstFailureIndex: number;

  /**
   * Completed-loop exit cause, kept separate from the measured repair result.
   *
   * A deadline and an attempt ceiling constrain whether another dispatch may
   * start; neither changes whether the retained measurement advanced beyond
   * the baseline. Consumers can therefore distinguish a settled repair from
   * an otherwise identical partial result stopped by a resource boundary.
   */
  readonly stopReason: 'settled' | 'attempt-limit' | 'deadline';

  /** Classified failure encountered while constructing a full-plan candidate. */
  readonly stage3Error: AmbercastError | undefined;

  /**
   * A Stage 3 candidate rejected because its logical secret-name set changed.
   *
   * The delta is set-based, deliberately ignoring moves that preserve a name;
   * Stage 3 cannot make a new secret consent decision while healing
   * (SPEC-C3-2).
   */
  readonly stage3Rejection?: {
    readonly reason: 'secret-set-changed';
    readonly added: readonly SecretName[];
    readonly removed: readonly SecretName[];
  };

  /** Classified failure attached to the replay supplying the retained evidence. */
  readonly finalReplayError: AmbercastError | undefined;

  /**
   * Ordered Stage 1/2/3 attempt-and-outcome entries recorded during this case's repair loop.
   *
   * Unlike the mode-independent measured fields, this diagnostic evidence lets
   * a report alone explain a `--dry-run` versus `--yes` divergence. The
   * producer always populates it, including an empty array for
   * `no-changes-needed`, while the report schema remains optional to tolerate
   * external and legacy input.
   */
  readonly repairTrace: readonly RepairTraceEntry[];
}

/** Execution-backed repair evidence, with assumptions only for an accepted Stage 3 plan. */
export type HealCaseOutcome = HealCaseOutcomeBase & (
  | { readonly repairOutcome: 'healed'; readonly warnings?: readonly GeneratorAssumptionWarning[] | undefined }
  | { readonly repairOutcome: Exclude<HealCaseOutcomeBase['repairOutcome'], 'healed'>; readonly warnings?: undefined }
);

/**
 * Ordered healing observations, lifecycle failures, and batch facts.
 *
 * This is deliberately neither a `RunOutcome` nor a `CheckOutcome` mirror:
 * healing needs replay-style listed and skipped identities as well as a
 * check-style top-level error channel for preconditions that must not become
 * repair attempts.
 */
export interface HealOutcome {
  readonly results: readonly HealCaseOutcome[];
  readonly errors: readonly HealCaseError[];
  readonly noTestsFound: boolean;
  readonly listed: readonly HealListedFile[];
  readonly skipped: readonly HealListedFile[];
  readonly interrupted: boolean;
}

/**
 * Result of applying one case's buffered artifact changes.
 *
 * A two-file transaction is unavailable at the storage boundary, so a failed
 * commit reports every artifact that became visible instead of attempting an
 * unreliable compensating write. Its `error.details.partiallyWritten` carries
 * the same list as this outcome so report mapping can preserve the evidence
 * after command settlement discards the capability wrapper. Integrity failures
 * form a separate arm so their zero-write guarantee remains checked by the
 * type system rather than depending on callers to interpret an error class.
 */
export type HealCommitOutcome =
  | { readonly outcome: 'committed' }
  | {
      readonly outcome: 'failed';
      readonly error: FsIoError;
      readonly partiallyWritten: readonly ('plan' | 'grounding')[];
    }
  | {
      readonly outcome: 'failed';
      readonly error: IntegrityViolationError;
      readonly partiallyWritten: readonly [];
    };

/**
 * The narrowly scoped capability for persisting one improved case.
 *
 * @remarks
 * `commit` closes over the case's overlay rather than exposing it, preventing
 * the runtime from inspecting, mutating, or flushing another case's buffered
 * state. `healingSummary` lets confirmation describe the concrete repair kind
 * without turning internal numbered attempts into an external wording
 * contract.
 */
export interface HealCaseCommit {
  /** Prompt file whose buffered artifacts this capability may persist. */
  readonly file: string;

  /** Plan companion updated by a successful commit. */
  readonly planFile: string;

  /** Neutral repair description for a confirmation prompt. */
  readonly healingSummary: string;

  /**
   * The lazy `proposalChanges(): RepairChange[]` member measures the accepted
   * delta so callers can guard summary failures independently of the write.
   */
  proposalChanges(): RepairChange[];

  /** Flushes this case's buffered artifacts once the caller has authorized it. */
  commit(): Promise<HealCommitOutcome>;
}

/**
 * Two-phase healing result returned before any real artifact write.
 *
 * The outcome is sufficient for reporting, while commits preserve only the
 * per-case capabilities eligible for confirmation. Returning both keeps
 * measurement and user authorization separate: `heal` never chooses to flush
 * real storage itself.
 */
export interface HealBatchResult {
  readonly outcome: HealOutcome;
  readonly commits: ReadonlyMap<string, HealCaseCommit>;
}

/** Immutable buffered contents for the tracked artifact pair. */
export type OverlaySnapshot = ReadonlyMap<string, string>;

/**
 * Path-scoped storage decorator for candidate plan and grounding artifacts.
 *
 * @remarks
 * Only the current case's artifact pair is buffered. Other storage operations,
 * including diagnostic evidence, pass through so replay retains its normal
 * observability. This intentionally small overlay defers the only writes that
 * require an explicit commit decision without shadowing another case.
 */
export interface HealOverlayStorage {
  /** Storage view supplied to internal replay and generation calls. */
  readonly storage: StorageAdapter;

  /** Whether either tracked artifact has buffered content awaiting a decision. */
  hasBufferedWrites(): boolean;

  /**
   * Writes buffered tracked artifacts only while their validated snapshot preimage is intact.
   *
   * @remarks
   * The pre-pass compares plan and grounding in that order before selecting an
   * outcome. A mismatch or missing artifact on either side takes precedence over
   * any non-missing read failure, preserving the zero-write guarantee. Only when
   * neither side establishes a changed preimage does the first ordinary I/O
   * failure propagate. This accepts the existing boundary after comparison
   * finishes and before a write completes.
   */
  flush(): Promise<void>;

  /** Captures immutable buffered contents before an all-or-nothing stage attempt. */
  snapshot(): OverlaySnapshot;

  /** Discards stage-local buffering by restoring a prior in-memory snapshot. */
  restore(snapshot: OverlaySnapshot): void;

  /** Returns the validated (original) artifact texts before any buffering. */
  validatedSnapshot(): { readonly plan: string; readonly grounding: string };

  /** Returns the currently buffered artifact texts. */
  buffered(): { readonly plan: string | undefined; readonly grounding: string | undefined };
}

/**
 * Capability produced only after a case has validated the exact artifacts it
 * may later repair.
 *
 * @remarks
 * Preflight retains detached plan and grounding bytes in this capability's
 * closure and exposes no argument through
 * which a caller can substitute a preimage. Overlay creation is delayed until
 * this value exists, so an invalid artifact cannot acquire buffered-write
 * authority merely by entering the healing path. The module-private raw
 * factory below remains an implementation detail for the same reason.
 */
interface ValidatedHealPreflight {
  // Retain the original plan's preflight targetNames as this case's target
  // boundary (S0). Carry it independently of the evolving plan so Stage 3
  // cannot derive a different boundary from an earlier repair's progress.
  readonly targetNames: readonly string[];
  readonly normalized: NormalizedTestMd;
  readonly digest: string;
  readonly plan: TrustedPlan;

  /**
   * Creates the write-capable overlay associated with this validation.
   *
   * @param containedWrites - Evidence-directory writer already contained by
   * the runtime for this case.
   * @returns An overlay whose tracked reads return detached
   * validated snapshots before buffering and detached buffered bytes after it.
   *
   * @remarks
   * The narrow argument intentionally excludes both base storage and preimage
   * data. That keeps snapshot ownership inside the successful-preflight
   * closure, while allowing the runtime to retain its established evidence
   * containment boundary. Repeated creation is tolerated while preserving
   * that boundary.
   */
  createOverlay(containedWrites: Pick<StorageAdapter, 'writeText' | 'writeBinary' | 'ensureDir'>): HealOverlayStorage;
}

/**
 * Creates a per-case view that buffers only a plan and its grounding companion.
 *
 * @param base - Real storage used for reads, untracked operations, and commits.
 * @param trackedPaths - The sole artifact pair whose text writes are deferred.
 * @param containedWrites - Write-only storage constrained to this case's evidence directory.
 * @returns A storage view with snapshot, restore, and explicit flush controls.
 * @remarks
 * Buffering makes dry runs and non-improving candidates safe without changing
 * the storage port. A flush is intentionally an explicit capability: callers
 * decide whether it is authorized after observing the completed batch. The
 * containment view is deliberately narrower than `StorageAdapter` because it
 * only guards binary writes, directory creation, and untracked text writes.
 * It remains separate from `base`: tracked plan and grounding writes are
 * committed through the unwrapped base storage because they legitimately lie
 * outside the evidence directory.
 */
function createHealOverlayStorage(
  base: StorageAdapter,
  trackedPaths: { readonly planPath: string; readonly groundingPath: string },
  containedWrites: Pick<StorageAdapter, 'writeText' | 'writeBinary' | 'ensureDir'>,
  validatedSnapshots: { readonly plan: { readonly text: string; readonly bytes: Uint8Array }; readonly grounding: { readonly text: string; readonly bytes: Uint8Array } },
): HealOverlayStorage {
  let buffered = new Map<string, string>();
  const tracked = (path: string) => path === trackedPaths.planPath || path === trackedPaths.groundingPath;
  const snapshotFor = (path: string) => path === trackedPaths.planPath ? validatedSnapshots.plan : validatedSnapshots.grounding;
  const bufferedBytes = (path: string) => new TextEncoder().encode(buffered.get(path)!);
  const storage: StorageAdapter = {
    readText: async (path) => tracked(path) ? (buffered.has(path) ? buffered.get(path)! : snapshotFor(path).text) : base.readText(path),
    readTextSnapshot: async (path) => {
      if (!tracked(path)) return base.readTextSnapshot(path);
      const bytes = buffered.has(path) ? bufferedBytes(path) : new Uint8Array(snapshotFor(path).bytes);
      return { text: buffered.has(path) ? buffered.get(path)! : snapshotFor(path).text, bytes };
    },
    readTextSnapshotIfExists: async (path) => {
      if (!tracked(path)) return base.readTextSnapshotIfExists(path);
      const bytes = buffered.has(path) ? bufferedBytes(path) : new Uint8Array(snapshotFor(path).bytes);
      return { text: buffered.has(path) ? buffered.get(path)! : snapshotFor(path).text, bytes };
    },
    updateTextExclusive: async (_path, _updater, _signal) => {
      /*
       * Healing may buffer only its validated plan and grounding pair. Config
       * mutation would escape that per-case commit capability and make repair
       * authorization imply a separate consent write, so this boundary rejects
       * instead of delegating to base storage (SPEC-C2-10).
       */
      throw new FsIoErrorClass('Config updates not permitted during heal.');
    },
    exists: async (path) => tracked(path) ? true : base.exists(path),
    listDirectories: (path) => base.listDirectories(path),
    realPath: (path) => base.realPath(path),
    writeText: async (path, text) => {
      if (tracked(path)) {
        buffered.set(path, text);
        return;
      }
      await containedWrites.writeText(path, text);
    },
    readBinary: async (path) => tracked(path) ? (buffered.has(path) ? bufferedBytes(path) : new Uint8Array(snapshotFor(path).bytes)) : base.readBinary(path),
    writeBinary: (path, text) => containedWrites.writeBinary(path, text),
    listFiles: (path) => base.listFiles(path),
    ensureDir: (path) => containedWrites.ensureDir(path),
  };
  return {
    storage,
    hasBufferedWrites: () => buffered.size > 0,
    flush: async () => {
      if (buffered.size === 0) return;

      const written: ('plan' | 'grounding')[] = [];
      try {
        const mismatched: ('plan' | 'grounding')[] = [];
        let firstReadError: unknown;
        for (const [kind, path, expected] of [
          ['plan', trackedPaths.planPath, validatedSnapshots.plan.bytes],
          ['grounding', trackedPaths.groundingPath, validatedSnapshots.grounding.bytes],
        ] as const) {
          try {
            const actual = await base.readBinary(path);
            if (actual.length !== expected.length || actual.some((byte, index) => byte !== expected[index])) {
              mismatched.push(kind);
            }
          } catch (error) {
            if (isMissingArtifactError(error)) {
              mismatched.push(kind);
              continue;
            }
            firstReadError ??= error;
          }
        }
        if (mismatched.length > 0) {
          throw new IntegrityViolationError('Healing artifacts changed after preflight.', { mismatched });
        }
        if (firstReadError !== undefined) throw firstReadError;

        for (const [kind, path] of [['plan', trackedPaths.planPath], ['grounding', trackedPaths.groundingPath]] as const) {
          if (!buffered.has(path)) continue;
          await base.writeText(path, buffered.get(path)!);
          written.push(kind);
        }
      } catch (error) {
        if (error instanceof IntegrityViolationError) {
          throw error;
        }
        throw Object.assign(error instanceof Error ? error : new Error('Healing artifact write failed.'), { written });
      }
    },
    snapshot: () => new Map(buffered),
    restore: (snapshot) => { buffered = new Map(snapshot); },
    validatedSnapshot: () => ({
      plan: validatedSnapshots.plan.text,
      grounding: validatedSnapshots.grounding.text,
    }),
    buffered: () => ({
      plan: buffered.get(trackedPaths.planPath),
      grounding: buffered.get(trackedPaths.groundingPath),
    }),
  };
}

function isMissingArtifactError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

type ResolvedAiExecutor = Awaited<ReturnType<HealDeps['resolveAiExecutor']>>;
type ResolveCaseAiExecutor = (signal?: AbortSignal) => Promise<ResolvedAiExecutor>;

/**
 * Separates an adopted Stage 2 candidate from an intentional rejection or an
 * interrupted attempt.
 *
 * The result makes the caller's control flow explicit instead of inferring a
 * rejection from object identity. The implementation checks for
 * cancellation before every rejection classification. Provider-response
 * coverage attribution must be established before a replacement can be named,
 * while a separate committed-candidate coverage validation runs after naming
 * against the full candidate. These distinct boundaries deliberately do not
 * impose one total order on every rejection reason; their closed vocabulary
 * still keeps reports and event consumers interoperable.
 */
type SingleStepRepairResult =
  | {
    readonly kind: 'accepted';
    readonly plan: TrustedPlan;
    readonly measurement: ReplayMeasurement & { readonly interrupted: false };
  }
  | { readonly kind: 'rejected'; readonly reason: StageTwoRejectionReason }
  | { readonly kind: 'interrupted' };

/**
 * Creates the layout view for one monotonically numbered replay attempt.
 *
 * The decorator preserves every injected layout capability except
 * `runsDirFor`, whose result gains an attempt-specific child directory. A
 * single case-wide ordinal prevents baseline, Stage 1, Stage 2, and Stage 3
 * screenshots from overwriting one another while keeping discarded evidence
 * available for diagnosis.
 */
function attemptScopedLayout(layout: LayoutResolver, attemptOrdinal: number): LayoutResolver {
  return { ...layout, runsDirFor: (file, runId) => joinPath(layout.runsDirFor(file, runId), `attempt-${attemptOrdinal}`) };
}

type RepairKind = 'grounding-element' | 'grounding-confirms' | 'grounding-ai-retrace' | 'tail' | 'full-plan';

type CaseProcessingResult =
  | { readonly interrupted: true }
  | { readonly interrupted: false; readonly outcome: HealCaseOutcome; readonly commit: HealCaseCommit | undefined };

/**
 * Runs one replay with the two resolution policies healing needs.
 *
 * `resolve` separates baseline measurement from repair measurement. Baselines
 * expose existing artifacts without new grounding, while repair replays permit
 * resolution and update the private overlay for later-stage measurement.
 * The label-drift hint follows `resolve`: baseline measurement must observe
 * existing artifacts without a hint, while every repair replay is where a
 * renamed visible label may need to be recognized by intent.
 */
function replayOptions(file: string, options: HealOptions, resolve: boolean) {
  return {
    files: [file],
    ...(options.target === undefined ? {} : { target: options.target }),
    resolve,
    labelDriftHint: resolve,
    // Advisory reads must not consume heal's real-clock AI budget.
    skipAssertObservation: true,
    updateCache: resolve,
    allowEmpty: true,
    list: false,
    stale: 'fail' as const,
  };
}

/**
 * Converts one inner single-file run into healing's usable replay evidence.
 *
 * A skipped inner identity means cancellation reached the same case while an
 * attempt was in flight; it is not a failed repair and must not manufacture a
 * result row from absent evidence. The integrity check precedes
 * that interruption decision: an interrupted measurement otherwise discards
 * its replay and embedded error together, making a genuine integrity
 * violation permanently unobservable. Integrity observation has precedence
 * here, including when cancellation or interruption is present, except for
 * the closed repairable deterministic-navigation resolution class.
 */
async function measureReplay(
  deps: HealDeps,
  options: HealOptions,
  file: string,
  overlay: HealOverlayStorage,
  plan: TrustedPlan,
  resolve: boolean,
  attemptOrdinal: number,
): Promise<ReplayMeasurement> {
  const evidenceDir = attemptScopedLayout(deps.layout, attemptOrdinal).runsDirFor(file, deps.runId);
  const batch = await run({ ...deps, storage: overlay.storage, layout: attemptScopedLayout(deps.layout, attemptOrdinal) }, replayOptions(file, options, resolve));
  // A replay's StorageStateInvalidError/apply-failed is terminal case evidence,
  // never a repair candidate. Surface it so healCase ends without Stage 3 or
  // constructing an AI executor; unauthenticated continuation is not recovery.
  const replay = batch.results[0];
  if (replay?.error instanceof StorageStateInvalidError) throw replay.error;
  if (replay?.error instanceof IntegrityViolationError && (!isRepairableNavigationFailure(replay.error) || deps.signal?.aborted)) throw replay.error;
  if (deps.signal?.aborted || batch.interrupted || replay === undefined) return { interrupted: true };

  return {
    interrupted: false,
    replay,
    firstFailureIndex: firstFailureIndex(replay, plan),
    attemptOrdinal,
    evidenceDir,
  };
}

/**
 * Computes the first-failure index: all passed steps yield N
 * (`plan.steps.length`); the first failed or errored step yields its index;
 * and failure before any step produces evidence yields -1, ordered below every
 * real index.
 *
 * `run()` has no step evidence when it fails before dispatch, and treating
 * that state as a failure of the first step would make repair scope falsely
 * specific.
 */
function firstFailureIndex(replay: RunCaseOutcome, plan: TrustedPlan): number {
  const steps = replay.result.steps;
  if (steps.filter((step) => step.status === 'passed').length === plan.steps.length) return plan.steps.length;
  return steps.findIndex((step) => step.status === 'failed' || step.status === 'error');
}

async function readStorageText(storage: StorageAdapter, path: string, message: string): Promise<string> {
  try {
    return await storage.readText(path);
  } catch (error) {
    throw new FsIoErrorClass(message, undefined, { cause: error });
  }
}

async function writeStorageText(storage: StorageAdapter, path: string, text: string, message: string): Promise<void> {
  try {
    await storage.writeText(path, text);
  } catch (error) {
    throw new FsIoErrorClass(message, undefined, { cause: error });
  }
}

/**
 * Loads only artifacts trustworthy enough to be repaired.
 *
 * Healing changes execution drift, not artifact lifecycle failures. Keeping
 * this preflight before every browser attempt prevents a stale or malformed
 * artifact from becoming an accidental regeneration candidate.
 */
async function preflightCase(
  deps: HealDeps,
  options: HealOptions,
  file: string,
  planFile: string,
  groundingFile: string,
): Promise<ValidatedHealPreflight> {
  // V4 validates Plan structure before projecting every referenced Target.
  // The per-case gate then requires idempotent replay isolation for all of
  // those Targets, while unrelated configured Targets cannot block healing.
  // Replay uses the same lazy Target session pool and cleanup as run.
  const normalized = normalizeTestMd(await readStorageText(deps.storage, file, 'The test prompt could not be read.'));
  const legacySecretSyntax = scanLegacySecretSyntax(normalized);
  if (legacySecretSyntax.length > 0) {
    throw new SecretSyntaxRejectedError('Legacy secret syntax is not supported.', {
      occurrences: legacySecretSyntax,
      hint: 'Delete the offending line(s) and re-run `ambercast generate`.',
    });
  }
  let planSnapshot: { readonly text: string; readonly bytes: Uint8Array };
  try {
    if (!(await deps.storage.exists(planFile))) {
      throw new MissingPlanError('The generated plan artifact is missing.', { planPath: planFile });
    }
    planSnapshot = await deps.storage.readTextSnapshot(planFile);
  } catch (error) {
    if (error instanceof MissingPlanError) throw error;
    throw new FsIoErrorClass('The generated plan could not be read.', undefined, { cause: error });
  }
  let rawPlan: unknown;
  try {
    rawPlan = JSON.parse(planSnapshot.text);
  } catch (error) {
    throw new IntegrityViolationError('The generated plan is not valid JSON.', { planPath: planFile }, { cause: error });
  }
  if (typeof rawPlan === 'object' && rawPlan !== null && 'schemaVersion' in rawPlan && isRetiredPlanVersion(rawPlan.schemaVersion)) {
    throw new StaleIrError('The generated plan does not match the required schema.', { planPath: planFile });
  }
  const parsedPlan = PlanDocument.safeParse(rawPlan);
  if (!parsedPlan.success) {
    throw new IntegrityViolationError('The generated plan does not match the required schema.', { planPath: planFile, issues: parsedPlan.error.issues });
  }
  const targetNames = Object.keys(parsedPlan.data.targets).sort();
  // Carry this preflight set on ValidatedHealPreflight for full regeneration;
  // the validated original artifact, rather than a later best plan, owns S0.
  const definitions = projectPlanTargets(targetNames, deps.config.targets);
  const missingTarget = targetNames.find((name) => !Object.hasOwn(definitions, name));
  if (missingTarget !== undefined) {
    throw new TargetUnresolvedError('The plan references a target that is not configured.', { target: missingTarget });
  }
  const digest = deriveCurrentPlanInputProvenance({
    normalizedTestMd: normalized,
    targetDefinitions: definitions,
  }).inputsDigest;
  const plan = validateTrustedInstructionCoveredPlanText(planSnapshot.text, planFile, digest, normalized).plan;
  const nonIdempotentTargets = targetNames.filter((name) => deps.config.targets[name]!.healReplayIsolation !== 'idempotent');
  if (nonIdempotentTargets.length > 0) {
    throw new ConfigInvalidError('Healing requires every target referenced by the plan to set healReplayIsolation to idempotent.', { targets: nonIdempotentTargets });
  }
  assertSecretUsesAllowed(plan, deps.config.secrets?.allow ?? [], {
    configPath: deps.configSource?.path ?? null,
    cwd: deps.config.projectRoot ?? '',
  });
  assertNoEnvVarCollision([...new Set(enumerateSecretUses(plan).map(({ ref }) => ref))]);

  // Validate configured state for all plan targets here, after secret checks
  // and before grounding inspection. A rejection ends this case at preflight,
  // before any browser or AI call. Replays share the command-owned store via
  // dependencies, preserving the first content and failures across attempts.
  if (deps.storageStates !== undefined) await assertStorageStatesReady(deps.storageStates, plan.targets, deps.config);
  let inspection;
  let validResult: ValidatedHealPreflight | undefined;
  // Canonical checks preserve the declared version so entry deletion can retain
  // it, while an unadopted overlay restores the original artifact bytes.
  let groundingForPreflight: ReadGroundingDocument | undefined;
  try {
    if (!(await deps.storage.exists(groundingFile))) {
      inspection = { kind: 'missing' } as const;
    } else {
      const groundingSnapshot = await deps.storage.readTextSnapshot(groundingFile);
      inspection = inspectGroundingArtifactText(groundingSnapshot.text, plan);
      if (inspection.kind === 'valid') {
        groundingForPreflight = readGroundingDocument(JSON.parse(groundingSnapshot.text));
        validResult = {
          targetNames,
          normalized,
          digest,
          plan,
          createOverlay: (containedWrites) => createHealOverlayStorage(
            deps.storage,
            { planPath: planFile, groundingPath: groundingFile },
            containedWrites,
            {
              plan: { text: planSnapshot.text, bytes: new Uint8Array(planSnapshot.bytes) },
              grounding: { text: groundingSnapshot.text, bytes: new Uint8Array(groundingSnapshot.bytes) },
            },
          ),
        };
      }
    }
  } catch (error) {
    throw new FsIoErrorClass('The grounding artifact could not be inspected.', undefined, { cause: error });
  }
  if (validResult) {
    // Executor errors must stay outside the grounding inspection error boundary.
    const requiredCapabilities = deriveRequiredCapabilities(plan, { ...groundingForPreflight!, schemaVersion: GROUNDING_SCHEMA_VERSION }, { resolve: true });
    for (const name of targetNames) {
      const executor = deps.uiExecutor(deps.config.targets[name]!.executor);
      const targetSurface = definitions[name]!.surface;
      if (targetSurface !== executor.surface) {
        throw new ExecutorUnsupportedError('The configured executor does not support this plan.', {
          target: name,
          executor: executor.kind,
          reason: 'surface-mismatch',
          missing: [],
          surface: { target: targetSurface, executor: executor.surface },
        });
      }
      const missing = UI_CAPABILITIES.filter((capability) =>
        requiredCapabilities[name]!.has(capability) && !executor.capabilities.has(capability));
      if (missing.length > 0) {
        throw new ExecutorUnsupportedError('The configured executor does not support this plan.', {
          target: name,
          executor: executor.kind,
          reason: 'capability-missing',
          missing,
        });
      }
    }
    return validResult;
  }
  throw new FsIoErrorClass('The grounding artifact is not valid and current.');
}

/** The completed Stage 1 outcome carries an eligibility reason only when ineligible. */
type GroundingRepairOutcome =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'no-advance' }
  | { readonly kind: 'not-eligible'; readonly reason: HealStageOneNotEligibleReason };

/**
 * Verifies the additional SPEC-H2/H3 adoption conditions after a Stage 1 replay.
 *
 * The caller has already rejected interrupted and non-advancing replays. For
 * SPEC-H2, `requiredPassingStepIds` contains the failing action and every
 * confirming step from the reverse confirms index; `requiredConfirmedEntryIds`
 * contains that action. For SPEC-H3, the passing IDs contain only the failed
 * assert, while the entry IDs contain its forward `confirms` list.
 * Every required step must have a passing result in the NEW measurement's
 * replay, never the baseline replay. Re-read `groundingFile` through
 * `overlay.storage` after `measureReplay` returns and require every named entry
 * to be present. The caller deleted these entries before replay, so presence
 * establishes that this replay saved them. Either valid confirms steps or
 * successful case completion can promote a binding. Presence alone proves
 * neither a valid confirming basis nor completion of the whole case: an
 * earlier confirms promotion can survive a later failure, and completion
 * can save a binding even when an element-visible confirmer has multiple
 * matches. Adoption retains the passing-step and entry-presence checks above.
 */
async function verifyGroundingRepairAdoption(
  overlay: HealOverlayStorage,
  groundingFile: string,
  measurement: ReplayMeasurement & { readonly interrupted: false },
  requiredPassingStepIds: readonly StepId[],
  requiredConfirmedEntryIds: readonly StepId[],
): Promise<boolean> {
  if (!requiredPassingStepIds.every((id) => measurement.replay.result.steps.some((step) => step.id === id && step.status === 'passed'))) return false;
  const grounding = readGroundingDocument(JSON.parse(await readStorageText(overlay.storage, groundingFile, 'The grounding artifact could not be read.')));
  return requiredConfirmedEntryIds.every((id) => Object.hasOwn(grounding.entries, id));
}

/**
 * `tryGroundingRepair`'s return shape uses a two-member discriminated union so
 * the interrupted/outcome correlation is enforced by the type system instead
 * of an optional field plus a non-null assertion at the call site.
 */
type GroundingRepairResult =
  | { readonly measurement: Extract<ReplayMeasurement, { interrupted: true }>; readonly outcome: undefined }
  | { readonly measurement: Extract<ReplayMeasurement, { interrupted: false }>; readonly outcome: GroundingRepairOutcome };

/**
 * Attempts the shared Stage 1 recovery selected by the failing step kind.
 *
 * Element-consuming steps qualify without a stored entry, while AI steps retry
 * only a missing, wrong-kind, or legacy-shaped trace. Retaining an eligible AI
 * entry preserves its trace as the hint for a focused retrace, whereas an
 * element retry removes its stale fingerprint before replay.
 *
 * The attempt is scoped by an overlay snapshot. A replay that does not advance
 * the frontier, including an interruption, restores that snapshot so
 * speculative cache and grounding writes cannot influence the following
 * tail-repair decision.
 *
 * `GroundingRepairResult` derives its completed outcome from this function's
 * return site: a baseline return for an ineligible recovery is `not-eligible`;
 * a non-advancing replay or a failed SPEC-H2/H3 adoption check is `no-advance`;
 * and a verified new measurement is `accepted`. An
 * interrupted measurement remains paired with no outcome, matching the
 * union's interrupted member.
 */
async function tryGroundingRepair(
  deps: HealDeps,
  options: HealOptions,
  file: string,
  groundingFile: string,
  overlay: HealOverlayStorage,
  plan: TrustedPlan,
  baseline: ReplayMeasurement & { readonly interrupted: false },
  nextAttemptOrdinal: () => number,
): Promise<GroundingRepairResult> {
  if (baseline.firstFailureIndex < 0 || baseline.firstFailureIndex >= plan.steps.length) return { measurement: baseline, outcome: { kind: 'not-eligible', reason: 'frontier-out-of-range' } };
  const failingStep = plan.steps[baseline.firstFailureIndex]!;
  const mode = groundingRecoveryModeForStep(failingStep);
  if (mode === 'none') return { measurement: baseline, outcome: { kind: 'not-eligible', reason: 'mode-none' } };

  const grounding = readGroundingDocument(JSON.parse(await readStorageText(overlay.storage, groundingFile, 'The grounding artifact could not be read.')));
  const entry = grounding.entries[failingStep.id];

  if (mode === 'ai-retrace') {
    // The shape check only limits Stage 1 work; executeAiStep repeats the full
    // safety scan before it can replay or send a trace to a provider.
    const eligible = entry === undefined || entry.kind !== 'ai' || isLegacyShapedTrace(entry.trace);
    if (!eligible) return { measurement: baseline, outcome: { kind: 'not-eligible', reason: 'trace-current' } };
  }

  const confirmsIndex = buildConfirmsIndex(plan.steps);
  const confirmingStepIds = confirmsIndex.get(failingStep.id);
  if (mode === 'element-reground' && !confirmingStepIds?.length) {
    return { measurement: baseline, outcome: { kind: 'not-eligible', reason: 'no-confirming-step' } };
  }
  const listedStepIds = 'confirms' in failingStep ? failingStep.confirms : undefined;
  if (mode === 'confirms-reground' && !listedStepIds?.length) {
    return { measurement: baseline, outcome: { kind: 'not-eligible', reason: 'no-confirms' } };
  }

  const snapshot = overlay.snapshot();
  if (mode === 'element-reground') {
    // AI retracing retains its prior trace as a focused replay hint; only an
    // element retry clears the stale fingerprint that prevents rebinding.
    delete grounding.entries[failingStep.id];
  } else if (mode === 'confirms-reground') {
    for (const id of listedStepIds!) delete grounding.entries[id];
  }
  if (mode === 'element-reground' || mode === 'confirms-reground') {
    await writeStorageText(overlay.storage, groundingFile, toCanonicalArtifactText(grounding as JsonValueT), 'The grounding artifact could not be written.');
  }
  // Ordinary run rules govern exclusions throughout this replay. Deleted
  // repair targets have no stored evidence and therefore rebuild strict
  // entries, while retained steps may grow exclusions when their ordinary
  // re-resolution conditions hold. Rejected attempts restore exact
  // grounding text, including its version and exclusions, from the overlay.
  // The initial AI-enabled replay uses the same rules. Replaced steps in
  // tail repair, full regeneration, and generate start strict, without
  // exclusions; discarded evidence is not recovered to infer them.
  const measurement = await measureReplay(deps, options, file, overlay, plan, true, nextAttemptOrdinal());
  if (measurement.interrupted || measurement.firstFailureIndex <= baseline.firstFailureIndex) {
    overlay.restore(snapshot);
    return measurement.interrupted ? { measurement, outcome: undefined } : { measurement: baseline, outcome: { kind: 'no-advance' } };
  }
  if (mode === 'element-reground' || mode === 'confirms-reground') {
    const adopted = await verifyGroundingRepairAdoption(
      overlay,
      groundingFile,
      measurement,
      mode === 'element-reground' ? [failingStep.id, ...confirmingStepIds!] : [failingStep.id],
      mode === 'element-reground' ? [failingStep.id] : listedStepIds!,
    );
    if (!adopted) {
      overlay.restore(snapshot);
      return { measurement: baseline, outcome: { kind: 'no-advance' } };
    }
  }
  return { measurement, outcome: { kind: 'accepted' } };
}

/**
 * Replaces one failing step and verifies its full committed form before replay.
 *
 * The overlay snapshot keeps an invalid provider response or partial pair from
 * contaminating the later full-regeneration attempt; only a fully validated
 * candidate may become the next measurement input. Its rejection finalizer
 * restores the snapshot, records the phase's rejection event, and then returns
 * the typed result. A phase rejected before work starts produces neither
 * event. This function's `ai-call` becomes observable by the real sink only
 * when its named dispatch is admitted, and that admitted event remains there
 * even if a later dispatch denies the phase. A denied dispatch discards only
 * its own still-pending event. The rejection recorded by `reject()` flushes
 * only for a `completed` phase whose result is a successful value and is
 * discarded when the phase is denied or ends in `integrity-failure`.
 */
async function trySingleStepRepair(
  deps: HealDeps,
  resolveAiExecutor: ResolveCaseAiExecutor,
  options: HealOptions,
  file: string,
  planFile: string,
  groundingFile: string,
  overlay: HealOverlayStorage,
  normalized: NormalizedTestMd,
  plan: TrustedPlan,
  caseBaseline: {
    readonly plan: TrustedPlan;
    readonly measurement: ReplayMeasurement & { readonly interrupted: false };
  },
  measurement: ReplayMeasurement & { readonly interrupted: false },
  repairHistory: readonly RepairHistoryEntry[],
  nextAttemptOrdinal: () => number,
): Promise<SingleStepRepairResult> {
  if (measurement.firstFailureIndex >= plan.steps.length) return { kind: 'rejected', reason: 'no-advance' };

  const snapshot = overlay.snapshot();
  const start = measurement.firstFailureIndex;
  const step = plan.steps[start]!;
  const reject = (reason: StageTwoRejectionReason): SingleStepRepairResult => {
    overlay.restore(snapshot);
    if (deps.signal?.aborted) return { kind: 'interrupted' };
    deps.events.emit({ type: 'heal-stage2-rejected', stepId: step.id, reason });
    return { kind: 'rejected', reason };
  };
  const propagate = (error: unknown): SingleStepRepairResult => {
    overlay.restore(snapshot);
    if (deps.signal?.aborted) return { kind: 'interrupted' };
    throw error;
  };

  let executor: ResolvedAiExecutor;
  try {
    executor = await resolveAiExecutor();
  } catch (error) {
    if (deps.signal?.aborted) return reject('provider-error');
    if (error instanceof AiExecutorUnavailableError || error instanceof AiResponseInvalidError) return reject('provider-error');
    return propagate(error);
  }

  const deadline = composeAiDeadline(deps.signal, deps.config.ai.timeoutMs);
  const request = {
    prompt: buildGeneratorTask('Repair the requested failing plan step. Return exactly one replacement step with the requested ID, preserving its kind and obligations. Use the supplied test prompt, target definitions, plan continuity, and replay evidence to repair the failure.'),
    // The shared response schema advertises assumptions, but Stage 2 repairs
    // only a step and deliberately discards that value. Warning disclosure
    // belongs to an accepted full-plan regeneration, not a subtree response.
    responseSchema: typedJsonSchema(GeneratedPlanResponse),
    context: buildStage2RepairContext({
      normalizedTestMd: normalized,
      allowedSecretNames: projectAllowedNames(deps.config.secrets?.allow ?? []).names,
      baseline: caseBaseline,
      current: { plan, measurement },
      repairHistory,
    }),
    signal: deadline.signal,
  };
  const callId = deps.allocateCallId();
  deps.events.emit({ type: 'ai-call', callId, file, attempt: 1, attemptLimit: 1, stepId: step.id });
  const startedMs = deps.clock.monotonicMs();
  let providerOutcome: 'ok' | 'error' = 'error';
  let response;
  try {
    response = await executor.execute(request);
    providerOutcome = 'ok';
  } catch (error) {
    const providerError = isAiDeadlineTimeout(deadline, error)
      ? new AiExecutorUnavailableError(
        'The AI provider did not respond within the configured timeout.',
        undefined,
        { cause: error },
      )
      : error;
    if (deps.signal?.aborted) return reject('provider-error');
    if (providerError instanceof AiExecutorUnavailableError || providerError instanceof AiResponseInvalidError) return reject('provider-error');
    return propagate(providerError);
  } finally {
    deps.events.emit({
      type: 'ai-result',
      callId,
      durationMs: Math.max(0, Math.round(deps.clock.monotonicMs() - startedMs)),
      outcome: providerOutcome,
    });
  }

  const parsed = GeneratedPlanResponse.safeParse(response.data);
  if (!parsed.success || parsed.data.steps.length !== 1) return reject('response-shape');
  const generated = parsed.data;
  if (generated.steps[0]?.id !== step.id) return reject('id-mismatch');

  // Remove original-plan navigation IDs from the provider's GeneratedStep[]
  // before attribution. Sort surviving confirms by original plan order before
  // comparing obligation fingerprints, so response order cannot create drift.
  let prepared;
  try {
    const navigateIds = new Set(plan.steps.filter((candidate) => candidate.kind === 'action' && candidate.action === 'navigate').map((candidate) => candidate.id));
    prepared = prepareInstructionCoveredSteps({ ...generated, steps: dropNavigateConfirms(generated.steps, navigateIds) }, normalized);
  } catch (error) {
    return propagate(error);
  }
  if (!prepared.success) {
    // Only AI steps produce instruction-coverage issues here; element-bearing
    // steps produce intent attribution or self-quote issues instead.
    return reject(generated.steps[0]!.kind === 'ai' ? 'coverage-invalid' : 'intent-invalid');
  }
  const attributedReplacement = prepared.data[0]!;
  const stepIndex = new Map(plan.steps.map((candidate, index) => [candidate.id, index]));
  const orderedReplacement = 'confirms' in attributedReplacement && attributedReplacement.confirms !== undefined
    ? { ...attributedReplacement, confirms: [...attributedReplacement.confirms].sort((left, right) =>
      (stepIndex.get(left) ?? Infinity) - (stepIndex.get(right) ?? Infinity)) }
    : attributedReplacement;
  let replacement;
  let candidate: TrustedPlan;
  try {
    const named = deriveStage2ReplacementSecretNames({
      plan,
      replacementIndex: start,
      attributedReplacement: orderedReplacement,
      projected: projectAllowedNames(deps.config.secrets?.allow ?? []).names,
      allowlist: deps.config.secrets?.allow ?? [],
    });
    replacement = named.replacement;
    candidate = named.candidate;
  } catch (error) {
    if (error instanceof AiResponseInvalidError) return reject('secret-name-invalid');
    if (error instanceof ZodError && error.issues.length > 0 && error.issues.every((issue) =>
      issue.code === 'custom' && [
        'confirms-unknown-step', 'confirms-not-earlier', 'confirms-not-action',
        'confirms-duplicate', 'confirms-unsorted',
      ].includes(String(issue.params?.confirmsCode)))) {
      return reject('obligation-mismatch');
    }
    return propagate(error);
  }
  if (!obligationFingerprintMatches(step, replacement)) return reject('obligation-mismatch');
  if ('intent' in replacement && !validateCommittedElementIntent(replacement.intent, normalized).success) {
    return reject('intent-invalid');
  }
  try {
    assertSecretUsesAllowed(candidate, deps.config.secrets?.allow ?? [], {
      configPath: deps.configSource?.path ?? null,
      cwd: deps.config.projectRoot ?? '',
    });
    assertNoEnvVarCollision([...new Set(enumerateSecretUses(candidate).map(({ ref }) => ref))]);
  } catch (error) {
    if (error instanceof SecretConsentRequiredError || error instanceof SecretEnvVarCollisionError) return reject('secret-name-invalid');
    return propagate(error);
  }
  for (const candidateStep of candidate.steps) {
    if (candidateStep.kind !== 'ai') continue;
    const coverage = validateCommittedInstructionCoverage(candidateStep.instructionCoverage, normalized);
    if (!coverage.success) return reject('coverage-invalid');
  }
  try {
    assertNoLiteralSecrets(candidate);
  } catch (error) {
    if (error instanceof SecretLiteralRejectedError) return reject('literal-secret');
    return propagate(error);
  }

  // Check reference obligations across the entire candidate because an
  // untouched step can still violate them. Use obligation-mismatch to keep
  // reference failures under the existing repair reason. Reject before the
  // overlay write so an invalid candidate cannot be staged or replayed.
  // Stage 3 goes through generation, which already checks the whole plan.
  if (validateRunReferences(candidate.steps).length > 0) return reject('obligation-mismatch');

  let previousGrounding: ReadGroundingDocument;
  try {
    previousGrounding = readGroundingDocument(JSON.parse(await readStorageText(overlay.storage, groundingFile, 'The grounding artifact could not be read.')));
    const entries = Object.fromEntries(Object.entries(previousGrounding.entries).filter(([id]) => id !== step.id));
    await writeStorageText(overlay.storage, planFile, toCanonicalArtifactText(candidate as JsonValueT), 'The repaired plan could not be written.');
    await writeStorageText(overlay.storage, groundingFile, toCanonicalArtifactText({
      schemaVersion: GROUNDING_SCHEMA_VERSION,
      planDigest: computePlanDigest(candidate),
      entries,
    } as JsonValueT), 'The repaired grounding artifact could not be written.');
  } catch (error) {
    return propagate(error);
  }

  const replay = await measureReplay(deps, options, file, overlay, candidate, true, nextAttemptOrdinal());
  if (replay.interrupted) {
    overlay.restore(snapshot);
    return { kind: 'interrupted' };
  }
  if (replay.firstFailureIndex <= measurement.firstFailureIndex) return reject('no-advance');
  return { kind: 'accepted', plan: candidate, measurement: replay };
}

/**
 * Regenerates one whole case only after narrower repair has not completed it.
 *
 * A generation result that is interrupted, failed, or partially buffered is
 * never replayed: restoring the snapshot preserves the last trustworthy
 * evidence and keeps an inconsistent candidate out of a later commit. Every
 * integrity violation surfaced by generation, whether the exact class
 * or a subclass, is rethrown unconditionally before restoration so it remains
 * fail-closed. Generation output is not a `RunCaseOutcome`; the
 * repairable-navigation allowlist applies only to replay-observed errors in
 * {@link measureReplay}. Before replay, the flow compares logical
 * name sets and stages an equal-set plan with fresh empty grounding in the
 * overlay. Staging is required because nested replay reads artifacts through
 * overlay storage rather than accepting an in-memory candidate (SPEC-C3-2).
 * The exclusive union is intentional: optional plan and measurement fields
 * could let callers accidentally combine a new candidate with pre-Stage-3
 * evidence, whereas each arm carries only the facts it can safely prove.
 */
export type FullPlanRepairResult =
  | { readonly kind: 'interrupted' }
  | { readonly kind: 'failed'; readonly stage3Error: AmbercastError | undefined }
  | {
    readonly kind: 'secret-set-rejected';
    readonly stage3Rejection: {
      readonly reason: 'secret-set-changed';
      readonly added: readonly SecretName[];
      readonly removed: readonly SecretName[];
    };
  }
  | {
    readonly kind: 'replayed';
    // Candidate assumptions describe this plan only until its replay is accepted.
    readonly warnings: readonly GeneratorAssumptionWarning[];
    readonly plan: TrustedPlan;
    readonly measurement: ReplayMeasurement & { readonly interrupted: false };
  };

/**
 * Attempts Stage 3 regeneration without granting it artifact or consent authority.
 *
 * Its discriminated result keeps interrupted, failed, and
 * secret-set-rejected branches from accidentally pairing a new plan with old
 * replay evidence. A changed set restores the snapshot before any staging or
 * replay; an equal set buffers the canonical candidate and fresh grounding
 * pair before replay so the nested run observes the candidate artifact
 * (SPEC-C3-2).
 */
// Accept the original preflight target set separately from the repairable plan;
// full regeneration may reduce that set, but cannot gain authority to replay
// another configured target, including during dry-run candidate evaluation.
async function tryFullPlanRepair(
  deps: HealDeps,
  resolveAiExecutor: ResolveCaseAiExecutor,
  options: HealOptions,
  file: string,
  planFile: string,
  groundingFile: string,
  overlay: HealOverlayStorage,
  normalized: NormalizedTestMd,
  digest: string,
  plan: TrustedPlan,
  targetNames: readonly string[],
  measurement: ReplayMeasurement & { readonly interrupted: false },
  nextAttemptOrdinal: () => number,
): Promise<FullPlanRepairResult> {
  const snapshot = overlay.snapshot();
  try {
    const aiExecutor = await resolveAiExecutor();
    const generated = await generate({
      storage: overlay.storage,
      layout: deps.layout,
      // Stage 3 resolves once before `generate` runs; this wrapper only adapts
      // that resolved executor to its dependency shape, not a second lazy point.
      resolveAiExecutor: async () => aiExecutor,
      events: deps.events,
      clock: deps.clock,
      allocateCallId: deps.allocateCallId,
      discoverTestFiles: deps.discoverTestFiles,
      config: deps.config,
      ...(deps.configSource === undefined ? {} : { configSource: deps.configSource }),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    }, {
      files: [file],
      list: false,
      force: true,
      maxAttempts: 1,
      allowEmpty: options.allowEmpty ?? false,
      dryRun: false,
      consentMode: 'forbid',
      // Pass the preflight S0 received from healCase as allowedTargets so
      // generate rejects out-of-set candidates before overlay writes or replay.
      // Keep explicit-target forwarding independent of this mandatory boundary.
      ...(options.target === undefined ? {} : { target: options.target }),
      allowedTargets: targetNames,
    });
    const item = generated.results[0];
    if (generated.interrupted || item === undefined) {
      overlay.restore(snapshot);
      return { kind: 'interrupted' };
    }
    if (item.status !== 'candidate') {
      // A single-target response reporting target ambiguity is an invalid AI
      // response rather than an unresolved prompt. A candidate using a target
      // outside S0 is likewise AI_RESPONSE_INVALID through generate's existing
      // outside-the-context check, after schema and ambiguity classification.
      // Neither invalid candidate reaches overlay staging or replay; the caller
      // restores the best pre-Stage-3 state, retaining any earlier improvement.
      // With Stage 3's single attempt, its classified error becomes stage3Error and the trace's
      // AI_RESPONSE_INVALID code without a retry here. That code contributes
      // exit-code candidate 3; the final status follows the existing aggregation priority.
      if (item.error instanceof IntegrityViolationError) throw item.error;
      overlay.restore(snapshot);
      return { kind: 'failed', stage3Error: item.error };
    }
    if (item.plan === undefined || item.secrets === undefined) throw new UnexpectedCrashError('Healing regeneration returned incomplete candidate evidence.');
    const candidatePlan = item.plan;
    const beforeNames = new Set(enumerateSecretUses(plan).map(({ ref }) => secretNameFor(ref)));
    const afterNames = new Set(item.secrets.map(({ name }) => name));
    const added = [...afterNames].filter((name) => !beforeNames.has(name)).sort();
    const removed = [...beforeNames].filter((name) => !afterNames.has(name)).sort();
    if (added.length > 0 || removed.length > 0) {
      overlay.restore(snapshot);
      return { kind: 'secret-set-rejected', stage3Rejection: { reason: 'secret-set-changed', added, removed } };
    }
    await writeStorageText(overlay.storage, planFile, toCanonicalArtifactText(candidatePlan as JsonValueT), 'The regenerated plan could not be written.');
    await writeStorageText(overlay.storage, groundingFile, toCanonicalArtifactText({
      schemaVersion: GROUNDING_SCHEMA_VERSION,
      planDigest: computePlanDigest(candidatePlan),
      entries: {},
    } as JsonValueT), 'The regenerated grounding artifact could not be written.');
    const replay = await measureReplay(deps, options, file, overlay, candidatePlan, true, nextAttemptOrdinal());
    if (replay.interrupted) {
      overlay.restore(snapshot);
      return { kind: 'interrupted' };
    }
    // Secret and action warnings do not belong to heal's report contract.
    // Assumptions never veto Stage 3's secret-set and replay acceptance gates.
    const warnings = (item.warnings ?? []).filter((warning): warning is GeneratorAssumptionWarning => warning.kind === 'generator-assumption');
    return { kind: 'replayed', plan: candidatePlan, measurement: replay, warnings };
  } catch (error) {
    // Integrity and saved-state failures are terminal case errors, so
    // propagate them before restoration and generic stage-three packaging.
    // This also preserves the saved-state error when interruption races it.
    // measureReplay classifies replay-observed errors before they reach this
    // catch: a repairable error never escapes as a throw, so any replay error
    // arriving here is already non-repairable. This catch does not duplicate
    // that classification.
    if (error instanceof IntegrityViolationError || error instanceof StorageStateInvalidError) throw error;
    overlay.restore(snapshot);
    if (deps.signal?.aborted) return { kind: 'interrupted' };
    return { kind: 'failed', stage3Error: error instanceof AmbercastErrorClass
        ? error
        : new UnexpectedCrashError('Healing regeneration failed.', undefined, { cause: error }) };
  }
}

/**
 * Builds a case row from the last actual replay and its conservative status.
 *
 * Full regeneration deliberately receives a binary pass rule because its new
 * step sequence has no stable index correspondence with the baseline plan.
 * The `repairTrace` parameter preserves the order in which repair stages
 * record their outcomes. This function passes the accumulated trace through
 * unchanged because the report exposes that exact array.
 */
function caseOutcome(
  file: string,
  planFile: string,
  baseline: number,
  measurement: ReplayMeasurement & { readonly interrupted: false },
  plan: TrustedPlan,
  stage3Error: AmbercastError | undefined,
  fullPlanReplayed: boolean,
  stopReason: HealCaseOutcome['stopReason'],
  aiCalls: number,
  repairTrace: readonly RepairTraceEntry[],
  warnings: readonly GeneratorAssumptionWarning[],
): HealCaseOutcome {
  const repairOutcome = fullPlanReplayed
    ? (measurement.firstFailureIndex === plan.steps.length ? 'healed' : 'unresolved')
    : baseline === plan.steps.length
      ? 'no-changes-needed'
      : measurement.firstFailureIndex === plan.steps.length
        ? 'healed'
        : measurement.firstFailureIndex > baseline
          ? 'partially-healed'
          : 'unresolved';
  const base = {
    id: file,
    file,
    planFile,
    // Replay binding ignoredNames survives this projection on every step
    // that carries them, including stored hits and newly decided exclusions.
    // Run's neighbor-name notices are not copied: heal exposes the binding
    // evidence without claiming which exclusions this repair newly persisted.
    steps: measurement.replay.result.steps,
    sessions: measurement.replay.result.sessions,
    explanation: measurement.replay.result.explanation,
    durationMs: measurement.replay.result.durationMs,
    aiCalls,
    baselineFirstFailureIndex: baseline,
    finalFirstFailureIndex: measurement.firstFailureIndex,
    stopReason,
    stage3Error,
    // Final replay failures remain available for case reporting; exit-code
    // selection separately preserves the existing heal status policy.
    finalReplayError: measurement.replay.error,
    repairTrace,
  };
  return repairOutcome === 'healed'
    ? { ...base, repairOutcome, ...(warnings.length === 0 ? {} : { warnings }) }
    : { ...base, repairOutcome };
}

/**
 * Executes one complete healing case while retaining its private overlay.
 *
 * Returning interruption separately prevents a partially attempted case from
 * being mistaken for a normal error or result. The outer batch owns skipped
 * identity reporting because only it knows the remaining selected suffix.
 *
 * @remarks
 * The repair phase iterates one frontier at a time. A visited-frontier set
 * records every non-sentinel frontier before Stage 1 so a replay that regresses
 * to an earlier index cannot dispatch work there again. Each iteration uses
 * its retained measurement, runs Stage 1, and runs Stage 2 only when Stage 1
 * does not advance the frontier. The deadline is checked both at phase entry,
 * where it can deny even a non-dispatching recovery, and immediately before
 * every real dispatch inside an admitted phase; the attempt ceiling applies
 * only to chargeable dispatches within an admitted incremental phase. A failed,
 * discarded, exhausted, or revisited
 * incremental path enters Stage 3, whose unsuccessful full-plan replay
 * restores the best pre-Stage-3 incremental candidate. The resulting full
 * pass, resource-bound, and Stage-3 states are classified from the retained
 * measurement and stop reason, keeping measured progress separate from why
 * iteration stopped.
 *
 * Each status switch is deliberately limited to status arbitration and value
 * extraction. Because a switch is itself a break target, placing repair-loop
 * exit control in a case would silently keep the repair loop running instead
 * of stopping it. The two arbitration points nested in the repair loop
 * therefore use `break repairLoop`; an unlabeled `break` there would be
 * consumed by the switch.
 */
async function healCase(deps: HealDeps, options: HealOptions, file: string): Promise<CaseProcessingResult> {
  const planFile = deps.layout.planPathFor(file);
  const groundingFile = deps.layout.groundingPathFor(file);
  const preflight = await preflightCase(deps, options, file, planFile, groundingFile);
  const overlay = preflight.createOverlay(deps.containWrites(deps.layout.runsDirFor(file, deps.runId)));
  const caseDeps = deps;
  let plan = preflight.plan;
  let attemptOrdinal = 0;
  const nextAttemptOrdinal = () => ++attemptOrdinal;
  const deadline = caseDeps.clock.monotonicMs() + caseDeps.config.heal.caseTimeoutMs;
  const budget = createHealAiDispatchBudget({
    resolveAiExecutor: deps.resolveAiExecutor,
    signal: deps.signal,
    clock: deps.clock,
    events: caseDeps.events,
    deadlineMs: deadline,
    maxDispatches: caseDeps.config.heal.maxStepRepairs ?? Infinity,
  });
  const assertNever = (value: never): never => { throw new Error(`Unreachable dispatch-budget phase status: ${String(value)}`); };
  const cacheBaseline = await measureReplay(caseDeps, options, file, overlay, plan, false, nextAttemptOrdinal());
  if (cacheBaseline.interrupted) return cacheBaseline;
  let measurement = cacheBaseline;

  let stopReason: HealCaseOutcome['stopReason'] = 'settled';
  if (measurement.firstFailureIndex !== plan.steps.length) {
    const snapshot = overlay.snapshot();
    const initial = await budget.runPhase('incremental', (phaseDeps) => measureReplay(
      { ...caseDeps, resolveAiExecutor: phaseDeps.resolveAiExecutor, events: phaseDeps.events },
      options,
      file,
      overlay,
      plan,
      true,
      nextAttemptOrdinal(),
    ));
    switch (initial.status) {
      case 'denied': {
        overlay.restore(snapshot);
        stopReason = initial.deniedReason;
        break;
      }
      case 'integrity-failure': {
        overlay.restore(snapshot);
        throw initial.error;
      }
      case 'completed': {
        if (!initial.result.ok) throw initial.result.error;
        const initialMeasurement = initial.result.value;
        if (initialMeasurement.interrupted) return initialMeasurement;
        measurement = initialMeasurement;
        break;
      }
      default: {
        return assertNever(initial);
      }
    }
  }
  const caseBaseline = { plan: preflight.plan, measurement: cacheBaseline };
  const baselineFirstFailureIndex = cacheBaseline.firstFailureIndex;
  let repairKind: RepairKind | undefined;
  let stage3Error: AmbercastError | undefined;
  let fullPlanReplayed = false;
  // Rejected or interrupted candidates cannot annotate the best
  // retained Stage 1/2 measurement with assumptions from a different plan.
  let warnings: readonly GeneratorAssumptionWarning[] = [];
  let stage3Required = baselineFirstFailureIndex !== plan.steps.length;
  const visitedFrontiers = new Set<number>();
  const repairHistory: RepairHistoryEntry[] = [];
  const repairTrace: RepairTraceEntry[] = [];

  repairLoop: while (stage3Required && stopReason === 'settled') {
    if (measurement.firstFailureIndex === plan.steps.length) {
      stage3Required = false;
      stopReason = 'settled';
      break;
    }
    if (measurement.firstFailureIndex === -1 || visitedFrontiers.has(measurement.firstFailureIndex)) break;
    const frontier = measurement.firstFailureIndex;
    visitedFrontiers.add(frontier);
    const mode = groundingRecoveryModeForStep(plan.steps[frontier]!);
    const stage1Snapshot = overlay.snapshot();
    const stage1 = await budget.runPhase('incremental', (phaseDeps) => tryGroundingRepair(
      { ...caseDeps, resolveAiExecutor: phaseDeps.resolveAiExecutor, events: phaseDeps.events }, options, file, groundingFile, overlay, plan, measurement, nextAttemptOrdinal,
    ));
    switch (stage1.status) {
      case 'denied': {
        overlay.restore(stage1Snapshot);
        stopReason = stage1.deniedReason;
        break repairLoop;
      }
      case 'integrity-failure': {
        overlay.restore(stage1Snapshot);
        throw stage1.error;
      }
      case 'completed': {
        if (!stage1.result.ok) throw stage1.result.error;
        // The result's literal `outcome === undefined` narrows its two-member
        // union (equivalently, its measurement is interrupted) and drives
        // this early return. After that return, the already-narrowed outcome
        // is recorded once with the frontier step id, so no assertion can
        // disconnect an entry from its result.
        const stage1Result = stage1.result.value;
        if (stage1Result.outcome === undefined) return stage1Result.measurement;
        measurement = stage1Result.measurement;
        if (stage1Result.outcome.kind === 'not-eligible') {
          repairTrace.push({ stage: 'stage1', stepId: plan.steps[frontier]!.id, outcome: 'not-eligible', reason: stage1Result.outcome.reason });
        } else {
          repairTrace.push({ stage: 'stage1', stepId: plan.steps[frontier]!.id, outcome: stage1Result.outcome.kind });
        }
        break;
      }
      default: {
        assertNever(stage1);
      }
    }
    if (measurement.firstFailureIndex > frontier) {
      repairKind = mode === 'element-reground' ? 'grounding-element' : mode === 'confirms-reground' ? 'grounding-confirms' : 'grounding-ai-retrace';
      continue;
    }
    const stage2Snapshot = overlay.snapshot();
    const beforePlan = plan;
    const beforeMeasurement = measurement;
    const stage2 = await budget.runPhase('incremental', (phaseDeps) => trySingleStepRepair(
      { ...caseDeps, resolveAiExecutor: phaseDeps.resolveAiExecutor, events: phaseDeps.events }, phaseDeps.resolveAiExecutor, options, file, planFile, groundingFile, overlay, preflight.normalized, plan, caseBaseline, measurement, repairHistory, nextAttemptOrdinal,
    ));
    let repaired!: SingleStepRepairResult;
    switch (stage2.status) {
      case 'denied': {
        overlay.restore(stage2Snapshot);
        stopReason = stage2.deniedReason;
        break repairLoop;
      }
      case 'integrity-failure': {
        overlay.restore(stage2Snapshot);
        throw stage2.error;
      }
      case 'completed': {
        if (!stage2.result.ok) throw stage2.result.error;
        repaired = stage2.result.value;
        break;
      }
      default: {
        assertNever(stage2);
      }
    }
    if (repaired.kind === 'interrupted') return { interrupted: true };
    // An interruption emits no entry because it has no completed repair result
    // to describe, matching `reject()`'s re-classification of an aborted
    // rejection. The rejected entry, including its reason, is recorded with
    // `beforePlan.steps[frontier]!.id` before this break; the accepted entry
    // is recorded with the same id before the new plan proceeds, preserving
    // emission before each corresponding control effect.
    if (repaired.kind === 'rejected') {
      repairTrace.push({ stage: 'stage2', stepId: beforePlan.steps[frontier]!.id, outcome: 'rejected', reason: repaired.reason });
      break;
    }
    repairTrace.push({ stage: 'stage2', stepId: beforePlan.steps[frontier]!.id, outcome: 'accepted' });
    plan = repaired.plan;
    if (repaired.measurement.interrupted) return { interrupted: true };
    measurement = repaired.measurement;
    if (measurement.firstFailureIndex <= frontier) break;
    repairKind = 'tail';
    repairHistory.push({
      stepId: beforePlan.steps[frontier]!.id,
      before: beforePlan.steps[frontier]!,
      after: plan.steps[frontier]!,
      fromFirstFailureIndex: frontier,
      toFirstFailureIndex: measurement.firstFailureIndex,
      failureCategory: beforePlan.steps[frontier]!.kind,
    });
    if (beforeMeasurement === measurement) break;
  }

  if (stage3Required && measurement.firstFailureIndex < plan.steps.length && stopReason !== 'deadline') {
      const bestPlan = plan;
      const bestMeasurement = measurement;
      const bestSnapshot = overlay.snapshot();
      // Forward S0 from preflight through tryFullPlanRepair to generate, never
      // recomputing it from bestPlan or the current measurement. Earlier progress
      // may change the retained artifacts, but not the permitted replay targets.
      const fullPhase = await budget.runPhase('stage3', (phaseDeps) => tryFullPlanRepair(
        { ...caseDeps, resolveAiExecutor: phaseDeps.resolveAiExecutor, events: phaseDeps.events }, phaseDeps.resolveAiExecutor, options, file, planFile, groundingFile, overlay, preflight.normalized, preflight.digest, plan, preflight.targetNames, measurement, nextAttemptOrdinal,
      ));
      switch (fullPhase.status) {
        case 'denied': {
          overlay.restore(bestSnapshot);
          stopReason = fullPhase.deniedReason;
          break;
        }
        case 'integrity-failure': {
          overlay.restore(bestSnapshot);
          throw fullPhase.error;
        }
        case 'completed': {
          if (!fullPhase.result.ok) throw fullPhase.result.error;
          const full = fullPhase.result.value;
          switch (full.kind) {
            case 'interrupted': {
              return { interrupted: true };
            }
            case 'secret-set-rejected': {
              overlay.restore(bestSnapshot);
              // This immediate outcome literal appends the sole
              // `{ stage: 'stage3', outcome: 'secret-set-rejected' }` entry to
              // its `repairTrace` field by spreading the full accumulated
              // Stage 1/2 history first. It is never pushed onto the shared
              // array, so exactly one entry is added without dropping history.
              const outcome = {
                id: file,
                file,
                planFile,
                repairOutcome: 'unresolved' as const,
                steps: bestMeasurement.replay.result.steps,
                sessions: bestMeasurement.replay.result.sessions,
                explanation: bestMeasurement.replay.result.explanation,
                durationMs: bestMeasurement.replay.result.durationMs,
                aiCalls: budget.aiCalls,
                baselineFirstFailureIndex,
                finalFirstFailureIndex: bestMeasurement.firstFailureIndex,
                stopReason,
                stage3Error: undefined,
                stage3Rejection: full.stage3Rejection,
                // Final replay failures remain available for case reporting; exit-code
                // selection separately preserves the existing heal status policy.
                finalReplayError: bestMeasurement.replay.error,
                repairTrace: [...repairTrace, { stage: 'stage3' as const, outcome: 'secret-set-rejected' as const }],
              };
              return { interrupted: false, outcome, commit: undefined };
            }
            case 'failed': {
              // The shared trace appends `{ stage: 'stage3', outcome: 'failed' }`
              // here, adding a code derived through `reportError` only when
              // this error exists.
              stage3Error = full.stage3Error;
              const code = full.stage3Error === undefined ? undefined : reportError(full.stage3Error, { scope: 'case', caseId: file }).code;
              repairTrace.push({ stage: 'stage3', outcome: 'failed', ...(code === undefined ? {} : { code }) });
              overlay.restore(bestSnapshot);
              plan = bestPlan;
              measurement = bestMeasurement;
              break;
            }
            case 'replayed': {
              // The `{ stage: 'stage3' }` trace reuses this pass equality: a
              // pass records `accepted`, otherwise `not-passing` retains the
              // unrounded failure index, including -1.
              if (full.measurement.firstFailureIndex === full.plan.steps.length) {
                repairTrace.push({ stage: 'stage3', outcome: 'accepted' });
                warnings = full.warnings;
                plan = full.plan;
                measurement = full.measurement;
                repairKind = 'full-plan';
                fullPlanReplayed = true;
                stopReason = 'settled';
              } else {
                repairTrace.push({ stage: 'stage3', outcome: 'not-passing', firstFailureIndex: full.measurement.firstFailureIndex });
                overlay.restore(bestSnapshot);
                plan = bestPlan;
                measurement = bestMeasurement;
              }
              break;
            }
            default: {
              assertNever(full);
            }
          }
          break;
        }
        default: {
          return assertNever(fullPhase);
        }
      }
  }

  const outcome = caseOutcome(
    file,
    planFile,
    baselineFirstFailureIndex,
    measurement,
    plan,
    stage3Error,
    fullPlanReplayed,
    stopReason,
    budget.aiCalls,
    repairTrace,
    warnings,
  );
  const commit = outcome.stage3Rejection === undefined && (outcome.repairOutcome === 'healed' || outcome.repairOutcome === 'partially-healed') && overlay.hasBufferedWrites()
    ? commitFor(file, planFile, groundingFile, overlay, repairKind ?? 'grounding-element')
    : undefined;
  return { interrupted: false, outcome, commit };
}

/**
 * Measures and attempts repairs for selected cases without flushing real storage.
 *
 * @param deps - Replay capabilities projected to generation only when needed.
 * @param options - Selection, preview, and authorization inputs for the batch.
 * @returns Reporting facts plus per-case commit capabilities for improved candidates.
 * @remarks
 * Each case accumulates candidate artifacts in a private overlay across its
 * ordered attempts. The returned closures are the only route to real artifact
 * writes, allowing the runtime to confirm or discard every candidate after it
 * has enough information to describe the decision to a user. The batch throws
 * `PromptPathInvalidError` before per-case work when any selected path is
 * ineligible.
 */
export async function heal(
  deps: HealDeps,
  options: HealOptions,
): Promise<HealBatchResult> {
  const tracker = new BatchInterruptionTracker(deps.signal);
  try {
    const selectedFiles = options.files.length
      ? [...options.files]
      : (await deps.discoverTestFiles({
        testDir: deps.config.testDir,
        testMatch: deps.config.testMatch,
        testIgnore: deps.config.testIgnore,
      })).map((file) => `${deps.config.testDir}/${file}`);
    // F5i keeps each case's independent budget and commit capability unique.
    const files = Array.from(new Set(selectedFiles));
    if (options.list) {
      return {
        outcome: { results: [], errors: [], noTestsFound: files.length === 0, listed: files.map((file) => ({ file })), skipped: [], interrupted: false },
        commits: new Map(),
      };
    }

    assertPromptPathsEligible(deps.layout, files);

    for (const file of files) tracker.addDiscovered(file, file);
    const results: HealCaseOutcome[] = [];
    const errors: HealCaseError[] = [];
    const commits = new Map<string, HealCaseCommit>();
    const interruptedMidCase = new Set<string>();

    for (const file of files) {
      if (tracker.interrupted) break;
      try {
        const processed = await healCase(deps, options, file);
        if (processed.interrupted) {
          interruptedMidCase.add(file);
          break;
        }
        results.push(processed.outcome);
        if (processed.commit !== undefined) commits.set(file, processed.commit);
      } catch (error) {
        errors.push({
          file,
          error: error instanceof AmbercastErrorClass
            ? error
            : new UnexpectedCrashError('Healing failed for this case.', undefined, { cause: error }),
        });
      } finally {
        tracker.markTerminal(file);
      }
    }

    const pending = new Set([...tracker.pendingIdentities, ...interruptedMidCase]);
    const skipped = files
      .filter((file) => pending.has(file) && !errors.some((error) => error.file === file))
      .map((file) => ({ file }));
    return {
      outcome: {
        results,
        errors,
        noTestsFound: files.length === 0,
        listed: [],
        skipped,
        // A skipped file can only result from the batch stopping early; an
        // erroring file is excluded so it is never reported twice as skipped.
        interrupted: skipped.length > 0,
      },
      commits,
    };
  } finally {
    tracker.dispose();
  }
}

/**
 * Binds a buffered write to the repair that actually produced it.
 *
 * Confirmation needs enough concrete information to describe a pending change,
 * but the numbered internal ladder is intentionally not a user-facing contract.
 * Compare the validated and proposed artifacts on demand so a summary failure
 * cannot affect the availability of the commit.
 */
function commitFor(file: string, planFile: string, groundingFile: string, overlay: HealOverlayStorage, repairKind: RepairKind): HealCaseCommit {
  const healingSummary = repairKind === 'grounding-element'
    ? 're-resolved a changed page element'
    : repairKind === 'grounding-ai-retrace'
      ? 'retraced an outdated AI execution trace'
      : repairKind === 'grounding-confirms'
        ? 're-verified a confirming assertion and repaired its confirmed elements'
      : repairKind === 'tail'
        ? 'regenerated the remaining steps after the first failure'
        : 'regenerated the test from scratch';
  return {
    file,
    planFile,
    healingSummary,
    async commit() {
      try {
        await overlay.flush();
        return { outcome: 'committed' };
      } catch (error) {
        if (error instanceof IntegrityViolationError) {
          // Preserve the integrity classification; wrapping would misstate it as an environment failure.
          return { outcome: 'failed', error, partiallyWritten: [] };
        }
        const partiallyWritten = error instanceof Error && Array.isArray((error as Error & { written?: unknown }).written)
          ? (error as Error & { written: ('plan' | 'grounding')[] }).written
          : [];
        return {
          outcome: 'failed',
          error: new FsIoErrorClass(
            'Healing artifacts could not be committed.',
            { partiallyWritten },
            { cause: error },
          ),
          partiallyWritten,
        };
      }
    },
    proposalChanges() {
      const before = overlay.validatedSnapshot();
      const after = overlay.buffered();
      return buildProposalChanges({
        planFile,
        groundingFile,
        fullRegeneration: repairKind === 'full-plan',
        before,
        after: { plan: after.plan ?? before.plan, grounding: after.grounding ?? before.grounding },
      });
    },
  };
}
