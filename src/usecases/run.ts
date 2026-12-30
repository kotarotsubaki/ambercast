import { typedJsonSchema } from '#core/ai/typed-json-schema.js';
import { buildGeneratorTask } from '#core/ai/prompt-envelope.js';
import { composeAiDeadline, isAiDeadlineTimeout, type AiDeadline } from '#core/ai/ai-deadline.js';
import type { ResolvedConfig, ResolvedUiExecutorConfig } from '#core/config/schema.js';
import { AiExecutorUnavailableError } from '#core/errors/ai-executor-unavailable-error.js';
import { AgenticStepFailedError } from '#core/errors/agentic-step-failed-error.js';
import {
  AGENTIC_TARGET_REJECTION_LIMIT,
  AgenticTargetRejection,
} from '#core/errors/agentic-target-rejection.js';
import {
  AgenticReferenceInvalidError,
  AgenticReferenceRejection,
  type AgenticReferencePath,
  type AgenticReferenceTool,
} from '#core/errors/agentic-reference-rejection.js';
import { BoundElementRejectedError } from '#core/errors/bound-element-rejected-error.js';
import { BrowserLaunchFailedError } from '#core/errors/browser-launch-failed-error.js';
import { CaseAbortedError, type CaseAbortReason } from '#core/errors/case-aborted-error.js';
import { ExecutorUnsupportedError } from '#core/errors/executor-unsupported-error.js';
import { FsIoError } from '#core/errors/fs-io-error.js';
import { GroundingUnresolvedError } from '#core/errors/grounding-unresolved-error.js';
import { IntegrityViolationError } from '#core/errors/integrity-violation-error.js';
import { MissingPlanError } from '#core/errors/missing-plan-error.js';
import { SecretUnresolvedError } from '#core/errors/secret-unresolved-error.js';
import { StaleIrError } from '#core/errors/stale-ir-error.js';
import { TargetUnresolvedError } from '#core/errors/target-unresolved-error.js';
import { UnexpectedCrashError } from '#core/errors/unexpected-crash-error.js';
import { AmbercastError, type AmbercastError as AmbercastErrorType } from '#core/errors/types.js';
import { projectCauseName } from '#report/error-mapping.js';
import { toCanonicalArtifactText } from '#core/ir/canonical-json.js';
import { deriveRequiredCapabilities, UI_CAPABILITIES } from '#core/ir/capabilities.js';
import { computePlanDigest } from '#core/ir/digest.js';
import { computeAccessibilityFingerprint, matchQuotedCandidates, normalizeName } from '#core/ir/fingerprint.js';
import type { AccessibilityNode } from '#core/ir/aria-snapshot.js';
import { computeIntentDigest } from '#core/ir/digest.js';
import { matchRunReferenceTokens } from '#core/ir/run-ref.js';
import {
  isGroundingCanonicalForClaim,
  rawGroundingHasCoverageClaim,
} from '#core/ir/grounding-coverage-claim.js';
import {
  isRetiredGroundingSchemaVersion,
} from '#core/ir/schema.js';
import {
  ACTION_GROUNDING_MODE,
  groundingRecoveryModeForStep,
} from '#core/ir/grounding-recovery-mode.js';
import { normalizeTestMd, type NormalizedTestMd } from '#core/ir/normalize.js';
import { scanLegacySecretSyntax } from '#core/ir/secret-syntax-scan.js';
import { isSnapshotInvalid } from '#core/ir/aria-snapshot.js';
import { SecretSyntaxRejectedError } from '#core/errors/secret-syntax-rejected-error.js';
import { assertNoEnvVarCollision } from '#core/secrets/env-var-name.js';
import {
  isAllowedSecretSinkOrigin,
  resolveSecretSinkPolicy,
  type SecretSinkPolicy,
} from '#core/secrets/sink-policy.js';
import {
  GROUNDING_SCHEMA_VERSION,
  PLAN_SCHEMA_VERSION,
  ElementBindingProposalResponse,
  GroundingDocument,
  readGroundingDocument,
  READABLE_OLD_GROUNDING_SCHEMA_VERSIONS,
  type FingerprintComponents,
  type FingerprintNameSlot,
  PlanDocument,
  TraceAction,
  TraceAssert,
  TraceRecord,
  type AccessibilityElementRef,
  type ActionStep,
  type AssertStep,
  type ElementBindingProposal,
  type CaptureStep,
  type ElementIntent,
  type ElementRef,
  type Fingerprint,
  type GroundingEntry,
  type GroundingDocument as GroundingDocumentType,
  type GroundingDocumentWithCoverageStorage,
  type GroundingElementLocator,
  type InstructionCoveredPlanDocument,
  type JsonValueT,
  type PlanDocument as PlanDocumentType,
  type RunVariableName,
  type Step,
  type StepId,
  type TargetDefinition,
  type TraceRecordWithCoverageStorage,
} from '#core/ir/schema.js';
import type { LayoutResolver } from '#core/layout/resolve.js';
import { joinPath, relativeWithin } from '#core/paths.js';
import { deriveCurrentPlanInputProvenance } from '#core/ai/plan-input-provenance.js';
import { projectPlanTargets } from '#core/target/resolve.js';
import type {
  InstructionCoverageAiActionController,
  InstructionCoveredAiExecutor,
  PreScannedTraceRecord,
} from '#ports/ai.js';
import type {
  AssertCheck,
  AssertOutcome,
  AccessibilityCapture,
  BoundElement,
  BrowserSession,
  GroundedResolution,
  UiExecutor,
  GroundingMissReason,
  PerformableAction,
} from '#ports/browser.js';
import type { RunEvent } from '#ports/system.js';
import type { UiExecutorResolver } from '#ports/index.js';
import type { StorageAdapter } from '#ports/storage.js';
import type { Clock, EventSink, SecretsProvider } from '#ports/system.js';
import { OBSERVED_NOTE, NeighborNameSlots, type NeighborNameIgnoredWarning, type AssertHeldBeforeActionsWarning, type ExecutedRunResult, type Observed, type StepResult } from '#report/schema.js';
import { readReplayReadiness, type RunReplayReadiness } from './replay-readiness.js';
import { z } from 'zod';
import {
  assertSecretUsesAllowed,
  detectSecretLiteral,
  enumerateSecretUses,
  type CredentialShapeDetector,
} from './generator-secret-policy.js';
import type {
  CoveredTraceRecord,
  TrustedInstructionCriterion,
} from './instruction-coverage-policy.js';
import {
  classifyPreScannedTraceCoverage,
  extractSpan,
  validateCommittedInstructionCoverage,
} from './instruction-coverage-policy.js';
import { validateCommittedElementIntent } from './element-intent-policy.js';
import {
  inspectTraceEntryReferences,
  traceHasUnreplacedUrl,
  traceReferenceField,
} from './run-reference-policy.js';
import { BatchInterruptionTracker } from './batch-interruption.js';
import { assertPromptPathsEligible } from './prompt-path-eligibility.js';
import { createSessionPool, type SessionPool } from './session-pool.js';
import { assertStorageStatesReady, type StorageStateStore } from './storage-state.js';
import { StorageStateInvalidError } from '#core/errors/storage-state-invalid-error.js';

/**
 * Execution evidence while a case is still in progress.
 *
 * Duration is attached only after teardown, so this intermediary keeps every
 * executed-result field except the clock-derived value. It intentionally does
 * not use the public union because a listed file never enters case execution.
 */
type ResultWithoutDuration = Omit<ExecutedRunResult, 'durationMs' | 'sessions' | 'status'> & {
  readonly status: ExecutedRunResult['status'];
};

/**
 * Optional diagnostic evidence retained only for a failed dispatched step.
 *
 * Deriving this shape from {@link StepResult} keeps evidence capture aligned
 * with the public report contract as that contract evolves, without a second
 * hand-maintained copy of its field vocabulary.
 */
type FailureDetail = Pick<StepResult, 'expected' | 'actual' | 'screenshot' | 'screenshotOmitted' | 'observed'>;

// Issue #472 reserves `ai-resolve` for executeAgentic's own live execution, never element binding.
type ResolutionVia = 'grounding' | 'ai-resolve' | 'quoted-match' | 'ai-proposed' | 'trace-replay';

// Only element-visible sets confirmationBasisValid: exactly one match is a valid confirmation basis; other passes leave it undefined and valid.
type DispatchOutcome =
  | { readonly kind: 'passed'; readonly via?: ResolutionVia; readonly confirmationBasisValid?: boolean }
  | { readonly kind: 'assertion-failed'; readonly expected: string; readonly actual: string };

// Absence represents unavailable evidence. Held evidence retains its expanded
// predicate so a changed run value cannot cause a misleading warning.
type AssertObservation =
  | { readonly state: 'held'; readonly expectedValue: string | undefined }
  | { readonly state: 'not-held' };

/**
 * Assigns each eligible confirmation block to its interval's first effect.
 *
 * Capture separates blocks without supplying an effect, so premise checks
 * receive no observation. Trailing effects have no predicate to observe.
 */
function buildObservationPlan(steps: readonly Step[]): ReadonlyMap<number, readonly AssertStep[]> {
  const plan = new Map<number, readonly AssertStep[]>();
  let firstEffect: number | undefined;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (step.kind === 'action' || step.kind === 'ai') {
      firstEffect ??= index;
    } else if (step.kind === 'assert') {
      const block: AssertStep[] = [step];
      while (steps[index + 1]?.kind === 'assert') {
        block.push(steps[++index] as AssertStep);
      }
      if (firstEffect !== undefined) plan.set(firstEffect, block);
      firstEffect = undefined;
    }
  }
  return plan;
}

/**
 * Collects advisory evidence without allowing observation failures to escape.
 *
 * The expired deadline reuses the production predicate for one evaluation,
 * waiting for its reads without retries or an independent timeout. Invalid
 * snapshots establish neither failure nor a held predicate. Integrity failures
 * and interruption remain the responsibility of normal execution, preserving
 * the existing post-step-start cancellation sequence.
 *
 * Observation is read-only: it issues no actions, navigation, reloads, AI calls
 * or events, and changes no step results, evidence files, bindings, grounding
 * or aiCalls. It does not alter verdicts, exit codes or either promotion path,
 * regardless of resolve mode.
 * These guarantees assume the screen stays stable during the extra reads:
 * pending rendering can hide an already-held predicate, and elapsed time can
 * make a transient target disappear before a later step starts.
 */
async function observeBlock(
  context: DispatchContext,
  asserts: readonly AssertStep[],
  out: Map<StepId, AssertObservation>,
): Promise<void> {
  for (const assertion of asserts) {
    if (context.signal?.aborted) return;
    try {
      if (context.sessions.peek(assertion.target) === undefined) continue;
      const step = materializeStep(assertion, context.runState, context.targets[assertion.target]!.definition.baseUrl);
      const outcome = await pollAssert(step, context, context.clock.monotonicMs());
      if (outcome.kind === 'passed') {
        out.set(assertion.id, { state: 'held', expectedValue: assertionExpectedValue(step) });
      } else if (outcome.actual !== 'snapshot-invalid') {
        out.set(assertion.id, { state: 'not-held' });
      }
    } catch {
      // Advisory evidence cannot replace a production failure or interruption.
    }
  }
}

function assertionExpectedValue(step: Step): string | undefined {
  if (step.kind !== 'assert') return undefined;
  switch (step.check) {
    case 'text-visible':
    case 'text-equals':
      return step.text;
    case 'url-matches':
      return step.pattern;
    default:
      return undefined;
  }
}

/**
 * Tracks an action-kind step's transient binding during one runCase call.
 *
 * @remarks
 * SPEC-R5 transitions a locally verified SPEC-R4 stage-3 first binding from
 * candidate to acted after the operation succeeds, then to confirmed when
 * every step listing that action in `confirms` passes with a valid basis,
 * or when the case completes with every step passed. A SPEC-R2 hit against
 * an existing v4 entry enters directly at acted, with no candidate stage and
 * zero AI calls. `grounding` reports that fast path; `quoted-match` and
 * `ai-proposed` report fresh SPEC-R4 stage-1 and stage-2 bindings. This
 * transient and StepResult-facing vocabulary is wider than the persisted
 * entry's provenance: on fast-path confirmation, write back the entry's own
 * unchanged provenance, never `grounding` (SPEC-R9).
 *
 * `quoteWaitMs` and `aiProposalMs` exist only if their respective first-binding
 * stage actually ran; the fast path has neither, and neither is backfilled.
 * SPEC-R6 forbids acting without candidate (except the fast-path acted entry),
 * persisting an acted-only state when the case does not complete, and
 * retrying an operation after its action failed within the same run.
 * The transient locator uses GroundingElementLocator so an observed unnamed
 * candidate can reach confirmation without widening plan or trace references.
 */
// Bindings retain component evidence from the observation that justified them.
// A cache hit retains the stored fingerprint and component evidence rather
// than replacing it with live observations. The full live fingerprint belongs
// only to same-run re-verification. Stored ignoredNames govern matching
// across executions without replacing stored evidence after a hit. Slots
// newly excluded by this run are tracked separately from the retained
// list, so later reporting can distinguish an addition from an existing rule.
type BindingState = { readonly components?: FingerprintComponents; readonly ignoredNames?: FingerprintNameSlot[]; readonly addedIgnoredNames?: FingerprintNameSlot[]; readonly storedEntry?: Extract<GroundingEntry, { kind: 'element' }> } & (
  | { readonly stage: 'candidate'; readonly locator: GroundingElementLocator; readonly fingerprint: Fingerprint; readonly provenance: 'grounding' | 'quoted-match' | 'ai-proposed'; readonly quoteWaitMs?: number; readonly aiProposalMs?: number }
  | { readonly stage: 'acted'; readonly locator: GroundingElementLocator; readonly fingerprint: Fingerprint; readonly provenance: 'grounding' | 'quoted-match' | 'ai-proposed'; readonly quoteWaitMs?: number; readonly aiProposalMs?: number }
  | { readonly stage: 'confirmed'; readonly locator: GroundingElementLocator; readonly fingerprint: Fingerprint; readonly provenance: 'grounding' | 'quoted-match' | 'ai-proposed'; readonly quoteWaitMs?: number; readonly aiProposalMs?: number });

/**
 * Carries a materialized secret fill through the private run dispatcher.
 *
 * This run-local counterpart to {@link PerformableAction} is never persisted
 * or passed across a port boundary as a bare value. It funnels deterministic
 * replay, trace replay, and live agentic execution through one secret-fill
 * dispatch point while the policy travels unchanged with the resolved value.
 */
type MaterializedFillSecretAction = {
  readonly type: 'fill-secret';
  readonly target: BoundElement;
  readonly value: string;
  readonly policy: SecretSinkPolicy;
};

type MaterializedAction = PerformableAction | MaterializedFillSecretAction;

/** The latest successful capture writer for a Plan-wide run variable. */
interface CapturedRunValue {
  readonly value: string;
  readonly stepId: StepId;
  readonly target: string;
}

type RunState = ReadonlyMap<RunVariableName, CapturedRunValue>;
type ElementBindingStep = ActionStep | CaptureStep;

/** Project captured values for legacy readers that do not need writer identity. */
function runStateValues(runState: RunState): ReadonlyMap<RunVariableName, string> {
  return new Map([...runState].map(([name, writer]) => [name, writer.value]));
}

/**
 * Indexes each action ID by the confirming step IDs in plan order, once per
 * runCase call, avoiding a whole-plan scan after every step. The validated
 * plan's SPEC-I5 validateConfirms guarantee supplies existence, earlier
 * action-kind targets, and uniqueness; this function does not revalidate.
 * Stage 1 SPEC-H2 eligibility in heal.ts also consumes this reverse index.
 */
export function buildConfirmsIndex(steps: readonly Step[]): ReadonlyMap<StepId, readonly StepId[]> {
  const index = new Map<StepId, StepId[]>();
  for (const step of steps) {
    if (!('confirms' in step) || !step.confirms?.length) continue;
    for (const actionId of step.confirms) {
      const confirmingSteps = index.get(actionId) ?? [];
      confirmingSteps.push(step.id);
      index.set(actionId, confirmingSteps);
    }
  }
  return index;
}

interface DispatchContext {
  // A case owns all Target sessions; step helpers select by step.target.
  readonly sessions: SessionPool;
  readonly targets: Readonly<Record<string, { readonly definition: TargetDefinition; readonly config: ResolvedConfig['targets'][string] }>>;
  /**
   * Identifies the case that owns provider lifecycle events, preserving an
   * absolute path even when progress rendering later makes it relative.
   */
  readonly file: string;
  readonly normalizedTestMd: NormalizedTestMd;
  stepStartedMs: number;
  /**
   * Supplies one monotonic time source for dispatch-only measurement so local
   * request preparation cannot be counted as provider latency.
   */
  readonly clock: Clock;
  /**
   * Shares command-wide call IDs with nested healing paths, making every
   * admitted provider dispatch correlate to exactly one lifecycle pair.
   */
  readonly allocateCallId: () => string;
  /** Counts only provider calls admitted after request preparation succeeds. */
  aiCalls: number;
  readonly grounding: GroundingDocumentType;
  readonly runState: Map<RunVariableName, CapturedRunValue>;
  readonly secrets: SecretsProvider;
  /**
   * Every non-empty value resolved for a secret reference during this case.
   *
   * A provider may legitimately return a different value for a later
   * resolution of the same reference, so this registry retains all observed
   * non-empty values until every diagnostic and persistence boundary has
   * completed.
   */
  readonly resolvedSecrets: Map<string, Set<string>>;
  readonly allowedRunRefs: ReadonlySet<RunVariableName>;
  readonly instructionCoverageByStepId: ReadonlyMap<StepId, readonly TrustedInstructionCriterion[]>;
  readonly resolveAiExecutor: () => Promise<InstructionCoveredAiExecutor>;
  /** Permits AI fallback for unresolved AI-step grounding. */
  readonly resolve: boolean;
  /** Carries heal's repair-only warning that the intended element's label may have changed. */
  readonly labelDriftHint: boolean;
  readonly events: EventSink;
  readonly updateGroundingEntry: (stepId: Step['id'], entry: GroundingEntry) => void;
  readonly deleteGroundingEntry: (stepId: Step['id']) => void;
  readonly resolvedVias: Map<Step['id'], ResolutionVia>;
  /** SPEC-R5 binding states local to this runCase call. */
  readonly bindingStates: Map<StepId, BindingState>;
  /** Reverse index built once by buildConfirmsIndex. */
  readonly confirmsIndex: ReadonlyMap<StepId, readonly StepId[]>;
  readonly actionSteps: ReadonlyMap<StepId, ElementBindingStep>;
  readonly validConfirmationSteps: Set<StepId>;
  readonly aiTimeoutMs: number;
  readonly signal?: AbortSignal;
}

function targetForStep(context: DispatchContext, step: Step): TargetDefinition {
  return context.targets[step.target]!.definition;
}

function configForStep(context: DispatchContext, step: Step): ResolvedConfig['targets'][string] {
  return context.targets[step.target]!.config;
}

async function sessionForStep(context: DispatchContext, step: Step): Promise<BrowserSession> {
  return context.sessions.acquire(step.target);
}

type TraceTrustContext = Pick<
  DispatchContext,
  'secrets' | 'resolvedSecrets' | 'allowedRunRefs'
> & {
  readonly target: TargetDefinition;
  readonly runState: ReadonlyMap<RunVariableName, string>;
  readonly deferHighEntropyFillCheck?: boolean;
  readonly skipSecretPriming?: boolean;
  readonly rejectCapturedRunLiterals?: boolean;
};

type TraceReplayMaterializationContext = Pick<
  DispatchContext,
  'secrets' | 'resolvedSecrets' | 'allowedRunRefs'
> & {
  readonly session: BrowserSession;
  readonly target: TargetDefinition;
  readonly runState: ReadonlyMap<RunVariableName, string>;

  /**
   * Lets fresh agentic control replace a bind miss with its typed recovery
   * rejection while deterministic replay leaves this hook absent and retains
   * its existing plain-error behavior.
   */
  readonly onBindMiss?: (reason: GroundingMissReason) => never;
};

/**
 * Capabilities available to covered deterministic replay.
 *
 * @remarks
 * The surface deliberately omits AI execution and resolution. A validated
 * covered trace therefore cannot trigger an AI call by construction; browser
 * and local run-value capabilities are sufficient for replay.
 */
export interface CoveredTraceReplayContext {
  readonly clock: Clock;
  readonly resolveTimeoutMs: number;
  /** Live browser session used only after local coverage validation. */
  readonly session: BrowserSession;

  /** Live resolved target used for navigation and secret-sink checks. */
  readonly target: TargetDefinition;

  /** Captured case values available for trusted interpolation. */
  readonly runState: ReadonlyMap<RunVariableName, string>;

  /** Secrets provider retained behind the existing sink policy. */
  readonly secrets: SecretsProvider;

  /** Values already resolved for whole-trace taint rejection. */
  readonly resolvedSecrets: Map<string, Set<string>>;

  /** Run variables authorized by the containing plan. */
  readonly allowedRunRefs: ReadonlySet<RunVariableName>;

  /** Caller cancellation observed between deterministic replay entries. */
  readonly signal?: AbortSignal;
}

type StepExecutor = (step: Step, context: DispatchContext) => Promise<DispatchOutcome>;

const RUN_REFERENCE_PATTERN = /\{\{run\.([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)\}\}/g;

/**
 * Smallest resolved secret length that is safe to treat as a substring
 * indicator.
 *
 * Short values still require exact-field protection, but common prose and
 * URLs naturally contain very short sequences. Keeping substring detection
 * above that collision-prone range rejects a materialized credential without
 * turning ordinary provider diagnostics into integrity failures.
 */
const MIN_SECRET_MATCH_LENGTH = 3;

/**
 * Invokes one AI request under this dispatch context's deadline policy.
 *
 * A confirmed local expiry becomes an `AiExecutorUnavailableError` with the
 * configured-timeout message. Every other provider failure retains its
 * original error for the caller's existing handling path.
 */
async function callAiExecutor<T>(
  context: DispatchContext,
  stepId: StepId,
  deadline: AiDeadline,
  invoke: () => Promise<T>,
  onDuration?: (durationMs: number) => void,
): Promise<T> {
  const callId = context.allocateCallId();
  context.events.emit({
    type: 'ai-call',
    callId,
    file: context.file,
    attempt: 1,
    attemptLimit: 1,
    stepId,
  });
  context.aiCalls += 1;
  const startedMs = context.clock.monotonicMs();
  let providerOutcome: 'ok' | 'error' = 'error';
  try {
    const value = await invoke();
    providerOutcome = 'ok';
    return value;
  } catch (error) {
    if (isAiDeadlineTimeout(deadline, error)) {
      throw new AiExecutorUnavailableError(
        'The AI provider did not respond within the configured timeout.',
        undefined,
        { cause: error },
      );
    }

    throw error;
  } finally {
    const durationMs = Math.max(0, Math.round(context.clock.monotonicMs() - startedMs));
    context.events.emit({
      type: 'ai-result',
      callId,
      durationMs,
      outcome: providerOutcome,
    });
    onDuration?.(durationMs);
  }
}

/**
 * Takes an observation before checking the deadline, including when the
 * initial budget is already exhausted. A completed observation returns
 * immediately. After a non-completing observation, this loop owns the
 * remaining-budget check, bounded wait, abort check, and final termination.
 *
 * A wait that consumes the remaining budget is marked final before sleeping.
 * Its follow-up observation is taken exactly once and decides the result
 * regardless of whether the real timer fires early or late. Reading the clock
 * after that wait to decide whether to observe would allow timer jitter to
 * skip the deadline sample or add extra observations.
 *
 * The caller acquires its session once before invoking this loop; `observe`
 * reuses that session and owns only snapshot validity and candidate or assertion
 * meaning. This loop assigns none of those meanings and never acquires a session
 * itself.
 */
async function pollUntilDeadline<T>(
  context: Pick<DispatchContext, 'signal' | 'clock'>,
  deadline: number,
  observe: () => Promise<{ done: true; value: T } | { done: false; last: T }>,
): Promise<T> {
  let finalWaitTaken = false;
  for (;;) {
    context.signal?.throwIfAborted();
    const result = await observe();
    if (result.done) return result.value;
    if (finalWaitTaken) return result.last;
    const remaining = deadline - context.clock.monotonicMs();
    if (remaining <= 0) return result.last;
    const waitMs = Math.min(100, remaining);
    if (waitMs === remaining) finalWaitTaken = true;
    await context.clock.sleep(waitMs, context.signal);
  }
}

/**
 * A mid-step abort carries a closed reason so its failed case can produce
 * a coded error without relying on message text for classification.
 */
class CaseAbort extends Error {
  constructor(message: string, readonly reason: CaseAbortReason) { super(message); }
}
/** Exact terminal coverage failures retain their distinct abort reason. */
class AgenticCoverageAbort extends CaseAbort {}
/**
 * Carries the raw accessibility tree captured when classification aborts
 * resolution so failure evidence can retain the exact observation that caused
 * the abort; its report reason remains closed even when the tree varies.
 *
 * @remarks
 * Redaction occurs once downstream in `captureObservedEvidence`, matching the
 * existing evidence paths. Redacting at construction would create a second
 * redaction point that could drift from the report boundary.
 */
class GroundingClassificationAbort extends CaseAbort {
  constructor(message: string, reason: CaseAbortReason, readonly accessibilityTree: JsonValueT) {
    super(message, reason);
  }
}
class TraceProviderExposureIntegrityError extends IntegrityViolationError {}

/**
 * Marks the sole navigation-integrity failure that healing may treat as an
 * ordinary candidate failure. Only deterministic plan navigation can create
 * it, after the fixed replay-target base has already parsed successfully.
 */
export class PlanNavigationResolutionError extends IntegrityViolationError {}

const REPAIRABLE_NAVIGATION_FAILURE_CLASSES = new Set<new (
  message: string,
  details?: Record<string, unknown>,
) => IntegrityViolationError>([
  PlanNavigationResolutionError,
]);

/**
 * Returns whether an integrity failure belongs to healing's closed repairable
 * navigation allowlist. Exact constructors keep future subclasses fail-closed
 * until a design decision explicitly adds them to this authority.
 */
export function isRepairableNavigationFailure(error: unknown): error is PlanNavigationResolutionError {
  return error instanceof IntegrityViolationError
    && REPAIRABLE_NAVIGATION_FAILURE_CLASSES.has(error.constructor as new (
      message: string,
      details?: Record<string, unknown>,
    ) => IntegrityViolationError);
}

function fsIoError(message: string, cause: unknown): FsIoError {
  return new FsIoError(message, undefined, { cause });
}

function emptyGrounding(plan: PlanDocumentType): GroundingDocumentType {
  return { schemaVersion: GROUNDING_SCHEMA_VERSION, planDigest: computePlanDigest(plan), entries: {} };
}

/** Trusted Plan-v2 data and locally re-extracted criterion projections. */
export interface TrustedInstructionCoveredPlan {
  /** Strict canonical Plan-v2 document whose committed spans are valid. */
  readonly plan: InstructionCoveredPlanDocument;

  /** Trusted criteria keyed by schema-validated Plan step IDs. */
  readonly instructionCoverageByStepId: ReadonlyMap<
    StepId,
    readonly TrustedInstructionCriterion[]
  >;
}

/**
 * Validates an already-observed Plan artifact.
 *
 * @remarks
 * Parsing, canonical serialization, and digest freshness precede committed
 * instruction-coverage and element-intent revalidation over supplied text.
 * Element intents use the same span policy as check's
 * inspectCommittedElementIntents and generate's self-check, but run and heal
 * check the digest first so retired plans report StaleIrError (SPEC-R8).
 * Preflight validates a one-read snapshot without rereading storage.
 */
export function validateTrustedInstructionCoveredPlanText(
  text: string,
  planPath: string,
  inputsDigest: string,
  normalizedTestMd: NormalizedTestMd,
): TrustedInstructionCoveredPlan {
  const plan = validateTrustedPlanText(text, planPath, inputsDigest);
  const instructionCoverageByStepId = new Map<StepId, readonly TrustedInstructionCriterion[]>();
  for (const step of plan.steps) {
    if (step.kind !== 'ai') continue;
    const result = validateCommittedInstructionCoverage(step.instructionCoverage, normalizedTestMd);
    if (!result.success) {
      throw new IntegrityViolationError('The generated plan contains invalid instruction coverage or source spans.', {
        planPath,
        issues: result.issues,
      });
    }
    instructionCoverageByStepId.set(step.id, result.data);
  }
  for (const step of plan.steps) {
    if (!('intent' in step)) continue;
    const result = validateCommittedElementIntent(step.intent, normalizedTestMd);
    if (!result.success) {
      throw new IntegrityViolationError('The generated plan contains invalid element intents or source spans.', {
        planPath,
        issues: result.issues,
      });
    }
  }
  return { plan, instructionCoverageByStepId };
}

/**
 * Loads a Plan-v2 artifact through every execution trust boundary.
 *
 * @param storage - Read capability for the committed Plan artifact.
 * @param planPath - Exact companion path selected for this prompt.
 * @param inputsDigest - Expected digest for Plan version, prompt, and target.
 * @param normalizedTestMd - Canonical prompt used to re-extract every span.
 * @returns The trusted Plan plus step-keyed local criterion projections.
 * @remarks
 * Strict schema, canonical bytes, and digest equality complete before
 * committed instruction coverage and element-intent revalidation, then
 * grounding inspection, browser launch, or AI resolution. Intent spans follow
 * check's inspectCommittedElementIntents and generate's self-check policy,
 * with digest before intent here (the reverse of check, per SPEC-R8).
 * Invalid source coordinates or whitespace-only re-extraction are integrity
 * failures rather than authority-bearing metadata.
 */
export async function readTrustedInstructionCoveredPlan(
  storage: StorageAdapter,
  planPath: string,
  inputsDigest: string,
  normalizedTestMd: NormalizedTestMd,
): Promise<TrustedInstructionCoveredPlan> {
  return validateTrustedInstructionCoveredPlanText(
    await readTrustedPlanText(storage, planPath),
    planPath,
    inputsDigest,
    normalizedTestMd,
  );
}

/**
 * Loads the only Plan version that may reach execution trust boundaries.
 *
 * @remarks
 * The instruction-coverage implementation makes strict Plan-v2 parsing,
 * canonical bytes, input digest, and committed prompt-span re-extraction one
 * ordered gate before browser launch or AI resolution. Plan v1 fails schema or
 * freshness and is never migrated during run. Grounding remains version 1 and
 * is classified independently because its nested trace extension is additive.
 */
async function readTrustedPlanText(
  storage: StorageAdapter,
  planPath: string,
): Promise<string> {
  let exists: boolean;
  try {
    exists = await storage.exists(planPath);
  } catch (error) {
    throw fsIoError('The generated plan could not be inspected.', error);
  }

  if (!exists) {
    throw new MissingPlanError('The generated plan artifact is missing.', { planPath });
  }

  let text: string;
  try {
    text = await storage.readText(planPath);
  } catch (error) {
    throw fsIoError('The generated plan could not be read.', error);
  }

  return text;
}

function validateTrustedPlanText(
  text: string,
  planPath: string,
  inputsDigest: string,
): PlanDocumentType {
  let parsed: ReturnType<typeof PlanDocument.safeParse>;
  try {
    parsed = PlanDocument.safeParse(JSON.parse(text));
  } catch (error) {
    throw new IntegrityViolationError('The generated plan is not valid JSON.', { planPath }, { cause: error });
  }

  if (!parsed.success) {
    throw new IntegrityViolationError('The generated plan does not match the required schema.', {
      planPath,
      issues: parsed.error.issues,
    });
  }

  try {
    if (toCanonicalArtifactText(parsed.data as unknown as JsonValueT) !== text) {
      throw new IntegrityViolationError('The generated plan is not canonically serialized.', { planPath });
    }
  } catch (error) {
    if (error instanceof IntegrityViolationError) {
      throw error;
    }

    throw new IntegrityViolationError('The generated plan cannot be canonically verified.', { planPath }, { cause: error });
  }

  if (parsed.data.source.inputsDigest !== inputsDigest) {
    throw new StaleIrError('The generated plan is stale for the current prompt or target.', { planPath });
  }

  return parsed.data;
}

export function isRetiredPlanVersion(value: unknown): boolean {
  return value === PLAN_SCHEMA_VERSION - 1;
}

/**
 * Produces canonical grounding text whose parsed representation satisfies the
 * current grounding schema before it is eligible for persistence.
 *
 * @param grounding - The in-memory grounding document to verify for write-back.
 * @returns Canonical artifact text after re-parsing and schema validation.
 * @throws {@link IntegrityViolationError} when the serialized document fails
 * the grounding schema, with the message "The grounding cache does not satisfy
 * the grounding schema."
 * @throws Canonicalization errors propagate unchanged rather than being
 * classified as schema integrity failures.
 * @remarks
 * The run write boundary calls this after its secret-disclosure check and only
 * when write-back is allowed. Validation failure prevents the storage call,
 * preserving existing disk bytes without rolling back completed browser actions.
 * At that boundary, a schema integrity failure makes the case an error with
 * INTEGRITY_VIOLATION even if it previously failed. A canonicalization failure
 * becomes FsIoError only for a previously passed case; other case classifications
 * remain unchanged. Retrying unchanged invalid input reproduces the failure.
 * This contract protects run write-back; heal and generate writes retain their
 * own persistence paths.
 */
export function serializePersistableGrounding(grounding: GroundingDocument): string {
  // Ordinary persistence writes v5, retaining untouched legacy entries
  // without components. No rewrite means no file access for migration; when
  // rewriting, entry equality means canonical value equality, not source spans.
  const text = toCanonicalArtifactText(grounding as unknown as JsonValueT);
  if (!GroundingDocument.safeParse(JSON.parse(text)).success) {
    throw new IntegrityViolationError('The grounding cache does not satisfy the grounding schema.');
  }
  return text;
}

/**
 * Result of inspecting raw grounding before any trace becomes recoverable.
 *
 * @remarks
 * A miss covers absent files, invalid JSON, stale provenance, and unrelated
 * coverage-absent schema failure. A current-provenance document with an own
 * `entries[rawKey].trace.verificationCoverage` path is a hard claim,
 * independently of whether that entry's `kind` is valid. Raw entry keys are
 * not filtered through the StepId grammar before claim recognition;
 * `coverageClaimStepIds` contains StepId values only after the entire document
 * passes strict validation. Structural or canonical claim failure becomes an
 * integrity failure rather than a cache miss. Successful branches expose only
 * a strict parsed document, never a trace recovered from a shallow or raw
 * object.
 */
export type GroundingCoverageSourceInspection =
  | { readonly kind: 'cache-miss' }
  | {
    readonly kind: 'strict-grounding';
    readonly document: GroundingDocumentWithCoverageStorage;
    readonly coverageClaimStepIds: readonly StepId[];
  }
  | {
    readonly kind: 'integrity-failure';
    readonly reason: 'coverage-structure-invalid' | 'coverage-canonical-invalid';
  };

/**
 * Classifies raw grounding using staged provenance and coverage checks.
 *
 * @param sourceText - Exact artifact bytes read from storage.
 * @param expectedPlanDigest - Digest of the already trusted current plan.
 * @returns A miss, strict document class, or fail-closed coverage claim.
 * @remarks
 * The staged loader parses JSON and shallow-checks Grounding version 1 plus the
 * expected plan digest. Before strict parsing, a duplicate-preserving reader
 * enumerates every raw member occurrence under `entries` without StepId
 * grammar filtering. For each entry object, it follows only an own `trace`
 * object occurrence and then its own `verificationCoverage` property at
 * `entries[rawKey].trace.verificationCoverage`. A claim exists even when
 * `kind` is missing, non-string, or wrong; strict parsing owns both kind and
 * key validation. The traversal never recursively scans arbitrary values, so
 * an unrelated nested property cannot manufacture a claim. In a mixed
 * document, any exact-path claim makes subsequent strict or canonical failure
 * an integrity error even when other entries are legacy or valid.
 *
 * Strict success returns a Grounding-v1 coverage-aware projection and the
 * validated step IDs whose traces own coverage. An empty ID list represents a
 * strict legacy document; a non-empty list may coexist with legacy entries and
 * each trace is classified independently after pre-scan. Present coverage also
 * requires exact canonical bytes. Prototype inheritance never establishes
 * presence, duplicate raw keys cannot survive canonical equality, and no
 * branch returns an unvalidated raw trace. Once current provenance is
 * established, a duplicate-preserving reader failure is itself an integrity
 * failure because the loader can no longer prove that a hidden exact-path
 * coverage claim is absent.
 */
export function inspectGroundingCoverageSource(
  sourceText: string,
  expectedPlanDigest: string,
): GroundingCoverageSourceInspection {
  let raw: unknown;
  try {
    raw = JSON.parse(sourceText);
  } catch {
    return { kind: 'cache-miss' };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { kind: 'cache-miss' };
  const root = raw as Record<string, unknown>;
  if ((root.schemaVersion !== GROUNDING_SCHEMA_VERSION && !(READABLE_OLD_GROUNDING_SCHEMA_VERSIONS as readonly unknown[]).includes(root.schemaVersion)) || root.planDigest !== expectedPlanDigest) {
    return { kind: 'cache-miss' };
  }
  let hasClaim: boolean;
  try {
    hasClaim = rawGroundingHasCoverageClaim(sourceText);
  } catch {
    return { kind: 'integrity-failure', reason: 'coverage-structure-invalid' };
  }
  let parsed;
  try { parsed = readGroundingDocument(raw); } catch {
    return hasClaim
      ? { kind: 'integrity-failure', reason: 'coverage-structure-invalid' }
      : { kind: 'cache-miss' };
  }
  if (hasClaim && !isGroundingCanonicalForClaim(sourceText, parsed)) {
    return { kind: 'integrity-failure', reason: 'coverage-canonical-invalid' };
  }
  const coverageClaimStepIds = Object.entries(parsed.entries)
    .filter(([, entry]) => entry.kind === 'ai' && Object.hasOwn(entry.trace, 'verificationCoverage'))
    .map(([stepId]) => stepId);
  return { kind: 'strict-grounding', document: { ...parsed, schemaVersion: GROUNDING_SCHEMA_VERSION }, coverageClaimStepIds };
}

/**
 * Applies the general recoverable-cache rule for grounding without a trusted
 * current-provenance coverage claim.
 *
 * @remarks
 * The instruction-coverage loader supersedes this unconditional fallback for
 * current-provenance exact-path claims by routing them through
 * {@link inspectGroundingCoverageSource}. Malformed or noncanonical claimed
 * coverage therefore fails integrity instead of entering this function's
 * empty-grounding recovery path.
 */
async function readUsableGrounding(
  storage: StorageAdapter,
  groundingPath: string,
  plan: PlanDocumentType,
  onRetiredVersion?: () => void,
): Promise<GroundingDocumentType> {
  const empty = emptyGrounding(plan);

  try {
    if (!(await storage.exists(groundingPath))) return empty;
    const sourceText = await storage.readText(groundingPath);
    try {
      const raw: unknown = JSON.parse(sourceText);
      if (typeof raw === 'object' && raw !== null && 'schemaVersion' in raw && isRetiredGroundingSchemaVersion(raw.schemaVersion)
        && 'planDigest' in raw && raw.planDigest === empty.planDigest) onRetiredVersion?.();
    } catch {
      // Malformed grounding remains a recoverable cache miss.
    }
    const inspection = inspectGroundingCoverageSource(sourceText, empty.planDigest);
    if (inspection.kind === 'integrity-failure') {
      throw new IntegrityViolationError('The grounding cache contains invalid or noncanonical instruction coverage.', {
        reason: inspection.reason,
      });
    }
    return inspection.kind === 'strict-grounding' ? inspection.document : empty;
  } catch (error) {
    if (error instanceof IntegrityViolationError) throw error;
    // Grounding is a cache. A cache that cannot establish provenance is a miss,
    // while the separately trusted plan remains safe to replay.
    return empty;
  }
}

function materializeText(value: string, runState: RunState): string {
  return value.replace(RUN_REFERENCE_PATTERN, (_reference, path: string) => {
    const segments = path.split('.');
    if (segments.length !== 1) {
      // Invalid capture names will carry their own reason so a failed case remains diagnosable.
      throw new CaseAbort('A captured run value must use exactly one name segment.', 'run-reference-invalid');
    }

    const valueForReference = runState.get(segments[0] as RunVariableName);
    if (valueForReference === undefined) {
      throw new CaseAbort('The plan references a run value that no earlier capture produced.', 'run-value-missing');
    }

    return valueForReference.value;
  });
}

function materializeStep(
  step: Step,
  runState: RunState,
  baseUrl: string,
): Step {
  switch (step.kind) {
    case 'action':
      switch (step.action) {
        case 'navigate': {
          const url = materializeText(step.url, runState);
          assertSameOriginNavigation(url, baseUrl, { planStepNavigation: true });
          return { ...step, url };
        }
        case 'fill':
          return { ...step, value: materializeText(step.value, runState) };
        default:
          return step;
      }
    case 'assert':
      switch (step.check) {
        case 'text-visible':
        case 'text-equals':
          return { ...step, text: materializeText(step.text, runState) };
        case 'url-matches':
          return { ...step, pattern: materializeText(step.pattern, runState) };
        default:
          return step;
      }
    case 'ai':
      // Agentic instructions retain unresolved run references as trusted plan
      // metadata; the controller alone materializes provider-directed actions.
      return step;
    case 'capture':
      return step;
  }
}

/**
 * Verifies provider-controlled run references against the current case before
 * any browser operation can receive their materialized values.
 *
 * The persisted trace schema deliberately permits generic interpolatable
 * text, because a trace's authority depends on the current case rather than
 * on its static JSON shape. This guard therefore treats malformed, ungranted,
 * or unavailable references as integrity violations instead of allowing a
 * provider or stale trace to select an arbitrary browser value.
 */
function assertTrustedRunReferences(value: string, context: TraceTrustContext): void {
  for (const reference of matchRunReferenceTokens(value)) {
    if (reference.malformed || reference.name === undefined) {
      throw new IntegrityViolationError('An AI trace contains a malformed run reference.');
    }
    const name = reference.name as RunVariableName;
    if (!context.allowedRunRefs.has(name)) {
      throw new IntegrityViolationError('An AI trace references a run value that this step is not allowed to use.', {
        runRef: name,
      });
    }

    if (!context.runState.has(name)) {
      throw new IntegrityViolationError('An AI trace references a run value that is unavailable in this case.', {
        runRef: name,
      });
    }
  }
}

/**
 * Resolves trusted run templates only at the browser-call boundary.
 *
 * The prior validation makes a missing map value unreachable in ordinary
 * execution, but the second check keeps this trust boundary fail-closed if
 * case state changes between validation and replacement.
 */
function materializeTrustedRunText(value: string, context: TraceTrustContext): string {
  assertTrustedRunReferences(value, context);

  return value.replace(RUN_REFERENCE_PATTERN, (_reference, path: string) => {
    const name = path as RunVariableName;
    const captured = context.runState.get(name);
    if (captured === undefined) {
      throw new IntegrityViolationError('An AI trace references a run value that is unavailable in this case.', {
        runRef: name,
      });
    }

    return captured;
  });
}

/**
 * Establishes the HTTP(S)-scheme and same-origin boundary for every
 * navigation that can reach the browser port.
 *
 * Navigate URLs remain interpolatable rather than receiving an HTTP-only
 * schema constraint because the browser must still resolve valid relative
 * paths, fragments, and other target-relative forms. The resolved destination
 * must use HTTP(S) before origin equality is compared. That order is
 * essential: a `blob:` URL inherits its creating context's HTTP(S) origin and
 * could otherwise appear same-origin even though its scheme is outside this
 * browser boundary's trust. It rejects a destination that cannot be resolved,
 * uses a non-HTTP(S) scheme, or resolves to a different origin as an
 * `IntegrityViolationError`.
 * Resolving against `baseUrl` is sound because `PlaywrightUiExecutor.launch()`
 * configures its Playwright context with the identical `target.baseUrl` via
 * `browser.newContext({ baseURL: target.baseUrl })`, so this guard and
 * `page.goto()` resolve the same relative string against the same fixed base.
 *
 * Its error contract remains fully static: destination-derived text might
 * be a captured or secret value transformed by URL normalization, so
 * value-based redaction cannot safely justify returning it in an error. The
 * check appears in deterministic grounding, at the trace-action browser
 * boundary shared by trace replay and fresh agentic execution, and in the
 * latter's whole-trace pre-scan before any action runs. Together those
 * checkpoints preserve the invariant that every navigation URL reaching the
 * browser port passes through this guard.
 *
 * @param url - The navigation destination after any permitted interpolation.
 * @param baseUrl - The configured base URL of the resolved replay target.
 * @throws {IntegrityViolationError} When the destination cannot be resolved,
 *   uses a non-HTTP(S) scheme, or does not remain on the replay target's
 *   origin.
 */
function assertSameOriginNavigation(
  url: string,
  baseUrl: string,
  options?: { readonly planStepNavigation?: boolean },
): void {
  let baseOrigin: string;
  try {
    baseOrigin = new URL(baseUrl).origin;
  } catch {
    throw new IntegrityViolationError('The replay target base URL cannot be resolved.');
  }

  let destination: URL;
  try {
    destination = new URL(url, baseUrl);
  } catch {
    throw options?.planStepNavigation
      ? new PlanNavigationResolutionError('A navigation URL cannot be resolved against the replay target.')
      : new IntegrityViolationError('A navigation URL cannot be resolved against the replay target.');
  }

  if (destination.protocol !== 'http:' && destination.protocol !== 'https:') {
    throw new IntegrityViolationError('A navigation URL must use the replay target\'s HTTP(S) scheme.');
  }

  if (destination.origin !== baseOrigin) {
    throw new IntegrityViolationError('A navigation URL must remain on the replay target origin.');
  }
}

/**
 * Resolves and checks the live target's secret-sink policy before lookup.
 *
 * This is the sink-side counterpart to, not a replacement for,
 * {@link assertSameOriginNavigation}. It resolves a policy from
 * `context.target`, which is always the live-config-resolved target rather
 * than a target copied from a parsed plan, then reads
 * `context.session.currentUrl()`. A disallowed origin throws
 * {@link IntegrityViolationError} with the secret reference, allowed origins,
 * and policy source, never a resolved value, before deterministic or fresh
 * agentic dispatch resolves the value for that fill. Replay entry
 * materialization likewise applies this gate before resolving its fill value.
 * Trace pre-scan has the narrower, documented role of priming granted
 * references for whole-trace taint checks; it performs no browser action. This
 * per-entry gate still rejects before replay can dispatch the fill, and its
 * integrity failure suppresses agentic fallback.
 *
 * @param context - The live dispatch context that owns configuration and session state.
 * @param secretRef - The secret whose fill destination requires authorization.
 * @returns The policy to carry unchanged to the operation-immediate browser check.
 * @throws {IntegrityViolationError} When the current origin is not allowed.
 */
async function assertAllowedSecretSinkOrigin(
  context: Pick<TraceReplayMaterializationContext, 'target' | 'session' | 'secrets' | 'resolvedSecrets'>,
  secretRef: string,
): Promise<SecretSinkPolicy> {
  // In v4 this policy and currentUrl must both come from the step's Target.
  // A secret declared for another Target grants no cross-Target consent.
  const policy = resolveSecretSinkPolicy(context.target, secretRef);
  const currentUrl = await context.session.currentUrl();
  if (!isAllowedSecretSinkOrigin(policy, currentUrl)) {
    throw new IntegrityViolationError('The current page origin is not allowed to receive this secret.', {
      secretRef: policy.secretRef,
      allowedOrigins: policy.allowedOrigins,
      source: policy.source,
    });
  }

  return policy;
}

/**
 * Retains every non-empty resolved secret value for every later redaction
 * boundary in this case.
 *
 * A set prevents a rotation-aware or retrying provider from overwriting an
 * earlier value that may still be present in browser diagnostics. The registry
 * remains keyed by the stable reference so replacement can restore that
 * reference without persisting the materialized value itself. An empty input
 * is a no-op because it cannot safely form a redaction candidate.
 */
function recordResolvedSecret(registry: Map<string, Set<string>>, ref: string, value: string): void {
  if (value === '') {
    return;
  }

  const values = registry.get(ref) ?? new Set<string>();
  values.add(value);
  registry.set(ref, values);
}

/**
 * Routes one already-materialized action to the browser operation that owns it.
 *
 * This is the only intended location in `src/**` for a direct
 * `session.fillSecret(...)` call. `test/architecture.test.ts` and the
 * fill-secret call-site scanner provide a declaration-aware direct-call check,
 * not a complete data-flow proof: an aliased indirection or a call through a
 * differently typed value could evade it. Taking only the session-shaped
 * dependency keeps the dispatcher independent of the broader dispatch
 * context, whose remaining state it never needs. The dispatcher deliberately
 * leaves browser rejections unchanged: stored-trace replay applies its
 * secret-specific fail-closed rule only to rejection of the materialized
 * `fill-secret` operation being invoked, while fresh agentic execution retains
 * its existing controller semantics.
 *
 * @param materialized - An ordinary action or the private secret-fill action.
 * @param session - The browser session that owns the corresponding port methods.
 * @returns Resolves after the selected browser operation completes.
 */
async function performMaterializedAction(
  materialized: MaterializedAction,
  session: BrowserSession,
): Promise<void> {
  if (materialized.type === 'fill-secret') {
    await session.fillSecret(materialized.target, materialized.value, materialized.policy);
    return;
  }

  await session.perform(materialized);
}

/**
 * Converts a trusted unresolved trace action into the browser port's
 * materialized action shape immediately before execution.
 *
 * Trace actions retain their authored locator in durable trace data, but every
 * element-targeted branch obtains a session-local `BoundElement` through the
 * compute-mode grounding query at the browser boundary. A trace has no saved
 * fingerprint to verify, so compute mode is the only safe way to derive one
 * from the page observation used to bind its unique candidate.
 *
 * `fill-secret` first applies its per-entry sink-origin gate before resolving
 * and recording its own value, then requests the compute-mode bind. Both later
 * operations use `context.resolvedSecrets`, so that registry remains the
 * bind's taint gate. The pre-scan priming pass is intentionally distinct: it
 * resolves all trace secrets before per-entry checks so a pre-navigation
 * origin cannot incorrectly reject a legitimate later cross-origin redirect.
 */
async function materializeTraceAction(
  action: TraceAction,
  context: TraceReplayMaterializationContext,
  secretRefs: ReadonlySet<string>,
): Promise<MaterializedAction> {
  switch (action.type) {
    case 'click':
      return { type: 'click', target: await bindTraceTarget(action.element, context) };
    case 'navigate': {
      const url = materializeTrustedRunText(action.url, context);
      assertSameOriginNavigation(url, context.target.baseUrl);
      return { type: 'navigate', url };
    }
    case 'press':
      return {
        type: 'press',
        target: await bindTraceTarget(action.element, context),
        key: action.key,
      };
    case 'fill':
      return {
        type: 'fill',
        target: await bindTraceTarget(action.element, context),
        value: materializeTrustedRunText(action.value, context),
      };
    case 'fill-secret': {
      if (!secretRefs.has(action.secretRef)) {
        throw new IntegrityViolationError('An AI trace references a secret that this step is not allowed to use.', {
          secretRef: action.secretRef,
        });
      }

      const policy = await assertAllowedSecretSinkOrigin(context, action.secretRef);

      const value = context.secrets.resolve(action.secretRef);
      if (value === undefined) {
        throw new SecretUnresolvedError('The referenced secret is unavailable.', { secretRef: action.secretRef });
      }

      recordResolvedSecret(context.resolvedSecrets, action.secretRef, value);
      return {
        type: 'fill-secret',
        target: await bindTraceTarget(action.element, context),
        value,
        policy,
      };
    }
  }
}

/**
 * Converts a trusted unresolved trace assertion to the browser's materialized
 * check shape immediately before evaluation.
 *
 * Assertions never resolve secrets, but their text and URL expectations may
 * reference a captured case value and must therefore use the same grant and
 * availability checks as trace actions. `element-visible` and `text-equals`
 * bind their trace locator in compute mode immediately before evaluation;
 * `element-count` remains page-scoped and retains its bare `ElementRef` so it
 * can measure absent or duplicate matches without requiring false singularity.
 */
async function materializeTraceAssert(
  check: TraceAssert,
  context: TraceReplayMaterializationContext,
): Promise<AssertCheck> {
  switch (check.check) {
    case 'text-visible':
      return { check: 'text-visible', text: materializeTrustedRunText(check.text, context) };
    case 'element-visible':
      return { check: 'element-visible', target: await bindTraceTarget(check.element, context) };
    case 'text-equals':
      return {
        check: 'text-equals',
        target: await bindTraceTarget(check.element, context),
        text: materializeTrustedRunText(check.text, context),
      };
    case 'url-matches':
      return { check: 'url-matches', pattern: materializeTrustedRunText(check.pattern, context) };
    case 'element-count':
      return { check: 'element-count', target: check.element, count: check.count };
  }
}

async function bindTraceTarget(
  target: ElementRef,
  context: TraceReplayMaterializationContext,
): Promise<BoundElement> {
  const resolved = await context.session.resolveGrounded(target, {
    mode: 'compute',
    resolvedSecrets: [...context.resolvedSecrets.values()],
  });
  if (resolved.kind === 'miss') {
    context.onBindMiss?.(resolved.reason);
    throw new Error(`The trace target could not be bound: ${resolved.reason}.`);
  }

  return resolved.element;
}

/**
 * Checks the dynamic authority requirements of one already-parsed trace item.
 *
 * `readUsableGrounding` has already validated the complete document shape and
 * `preScanTrace` has validated and resolved every trace secret. This checks
 * the remaining runtime facts: current-case run grants and materialized values
 * in fields that can cross the replay boundary. A `fill` value receives its
 * credential-shaped-literal check only after run-reference validation so an
 * invalid reference retains diagnostic precedence.
 *
 * The resolved-secret scan remains separate from the narrow `fill` heuristic:
 * the former protects every provider- or case-derived trace field, while the
 * latter avoids extending credential classification to URLs, assertions, and
 * locator names where high-entropy text can be legitimate.
 */
function preScanTraceEntry(
  entry: TraceAction | TraceAssert,
  context: TraceTrustContext,
): void {
  const rejectSecretReference = (value: unknown, key?: string): void => {
    if (key === 'secretRef') return;
    if (typeof value === 'string') {
      if (value.includes('{{secrets.')) {
        throw new IntegrityViolationError('An AI trace contains a secret reference outside an authorized secret field.');
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) rejectSecretReference(item);
    } else if (typeof value === 'object' && value !== null) {
      for (const [childKey, child] of Object.entries(value)) rejectSecretReference(child, childKey);
    }
  };
  rejectSecretReference(entry);
  /*
   * `preScanTrace` primes the resolved-secret registry from the complete trace
   * before this validation pass, making each inspection independent of journal
   * order. Rejecting a materialized secret before replay prevents a contaminated
   * historical trace from reaching either browser execution or an AI adapter as
   * `priorTrace`.
   */
  if (traceEntryContainsResolvedSecret(entry, context.resolvedSecrets)) {
    throw new IntegrityViolationError('An AI trace contains a materialized secret value.');
  }
  const containsCapturedRunValue = context.rejectCapturedRunLiterals
    && traceEntryContainsCapturedRunValue(entry, context.runState);
  const rejectCapturedRunValue = (): void => {
    if (containsCapturedRunValue) {
      throw new TraceProviderExposureIntegrityError('An AI trace contains a materialized captured run value.');
    }
  };

  switch (entry.type === 'assert' ? entry.check : entry.type) {
    case 'navigate': {
      const url = (entry as Extract<TraceAction, { type: 'navigate' }>).url;
      assertTrustedRunReferences(url, context);
      /*
       * Pre-scanning the whole trace preserves replay atomicity: a later
       * unsafe navigation cannot let an earlier valid action execute.
       */
      assertSameOriginNavigation(materializeTrustedRunText(url, context), context.target.baseUrl);
      rejectCapturedRunValue();
      return;
    }
    case 'fill': {
      const value = (entry as Extract<TraceAction, { type: 'fill' }>).value;
      assertTrustedRunReferences(value, context);
      if (!(context.deferHighEntropyFillCheck && detectSecretLiteral(value) === 'high-entropy-token')) {
        assertNoCredentialShapedFillValue(value, context.runState);
      }
      rejectCapturedRunValue();
      return;
    }
    case 'text-visible': {
      const text = (entry as Extract<TraceAssert, { check: 'text-visible' }>).text;
      assertTrustedRunReferences(text, context);
      rejectCapturedRunValue();
      return;
    }
    case 'text-equals': {
      const text = (entry as Extract<TraceAssert, { check: 'text-equals' }>).text;
      assertTrustedRunReferences(text, context);
      rejectCapturedRunValue();
      return;
    }
    case 'url-matches': {
      const pattern = (entry as Extract<TraceAssert, { check: 'url-matches' }>).pattern;
      assertTrustedRunReferences(pattern, context);
      rejectCapturedRunValue();
      return;
    }
    default:
      rejectCapturedRunValue();
      return;
  }
}

/**
 * Performs a stored AI trace's complete dynamic-trust pass before trace
 * replay touches the browser.
 *
 * Events precede verification in both storage and execution. Walking both
 * lists here keeps a later bad reference from allowing an earlier action to
 * run, while intentionally avoiding redundant zod validation of entries that
 * cannot survive `readUsableGrounding` with an invalid static shape.
 */
function preScanTrace(trace: z.infer<typeof TraceRecord>, context: TraceTrustContext, secretRefs: ReadonlySet<string>): void {
  /*
   * The first pass resolves every granted `fill-secret` reference in both trace
   * lists and retains its value in `context.resolvedSecrets`. Priming the full
   * registry makes subsequent field checks independent of journal order: a
   * literal that precedes its trace's fill-secret action is still rejected
   * before replay. Missing values and ungranted references retain their
   * classified failure behavior rather than becoming a permissive cache miss.
   * This priming deliberately happens before any per-entry origin check: the
   * page's pre-navigation origin cannot decide whether a later cross-origin
   * redirect is an allowed sink. `materializeTraceAction` performs the
   * per-entry check at actual replay time, immediately before that entry can
   * reach `fillSecret`.
   */
  const primeResolvedSecret = (entry: TraceAction | TraceAssert): void => {
    if (entry.type !== 'fill-secret') {
      return;
    }

    if (!secretRefs.has(entry.secretRef)) {
      throw new IntegrityViolationError('An AI trace references a secret that this step is not allowed to use.', {
        secretRef: entry.secretRef,
      });
    }

    if (context.skipSecretPriming) {
      return;
    }

    if (context.resolvedSecrets.has(entry.secretRef)) {
      return;
    }

    const value = context.secrets.resolve(entry.secretRef);
    if (value === undefined) {
      throw new SecretUnresolvedError('The referenced secret is unavailable.', { secretRef: entry.secretRef });
    }

    recordResolvedSecret(context.resolvedSecrets, entry.secretRef, value);
  };

  for (const entry of trace.events) {
    primeResolvedSecret(entry);
  }

  for (const assertion of trace.verification) {
    primeResolvedSecret(assertion);
  }

  for (const entry of trace.events) {
    preScanTraceEntry(entry, context);
  }

  for (const assertion of trace.verification) {
    preScanTraceEntry(assertion, context);
  }
}

/**
 * Completes the full safety scan and records only that trust transition.
 *
 * @param trace - Strict storage trace whose coverage presence is not yet trusted.
 * @param context - Current case authority used by the complete trace scan.
 * @param secretRefs - Secret references granted by the containing AI step.
 * @returns The same trace branded as fully pre-scanned, without changing its
 * coverage classification.
 * @remarks
 * Pre-scan validates static entries, secret grants, run references, navigation,
 * and materialized-secret exclusion. It cannot prove whether optional coverage
 * is absent or semantically valid. The instruction-coverage policy consumes
 * this branded value in a separate second stage and alone narrows it to
 * `SafeLegacyTraceRecord` or `CoveredTraceRecord`. No pre-scan caller may cast
 * a present-coverage trace to legacy evidence or expose it as provider
 * `priorTrace` before that classification.
 */
export function preScanTraceForInstructionCoverage(
  trace: TraceRecordWithCoverageStorage,
  context: TraceTrustContext,
  secretRefs: ReadonlySet<string>,
): PreScannedTraceRecord<TraceRecordWithCoverageStorage> {
  preScanTrace(trace, context, secretRefs);
  return trace as PreScannedTraceRecord<TraceRecordWithCoverageStorage>;
}

/**
 * Replays a trusted trace in journal order and returns whether the browser
 * confirmed every recorded observation.
 *
 * A false assertion is an expected behavioral miss. Ordinary browser
 * rejections, including compute-mode bind misses from trace materialization,
 * propagate so the caller can continue to the existing agentic fallback.
 * An unclassified rejection from invoking the current materialized
 * `fill-secret` operation, however, becomes a static `CaseAbort` at this
 * replay boundary. Invocation is the no-retry boundary because the browser
 * write may already have happened; AI re-drive could issue a second write
 * against a different target or origin. If that same invocation instead
 * throws a classified `IntegrityViolationError` or `SecretUnresolvedError`,
 * the classification takes precedence and its exact type propagates unchanged.
 * The rule is scoped to that operation: a successful secret fill does not
 * change how a later ordinary action rejection is handled. The abort neither
 * examines the browser's message nor retains the materialized value, and
 * placing this rule here leaves fresh agentic dispatch unchanged.
 * Cancellation is observed before every event and terminal verification, so
 * an abort raised by one browser operation prevents the next journal entry
 * from reaching materialization or the browser.
 */
export async function replayCoveredTraceWithoutAi(
  trace: CoveredTraceRecord,
  context: CoveredTraceReplayContext,
  secretRefs: ReadonlySet<string>,
): Promise<boolean> {
  // A retry checks the same target; only its observed outcome can change, so resolving it again adds no value.
  for (const entry of trace.events) {
    context.signal?.throwIfAborted();
    if (entry.type === 'assert') {
      const materialized = await materializeTraceAssert(entry, context);
      const deadline = context.clock.monotonicMs() + context.resolveTimeoutMs;
      const outcome = await pollUntilDeadline<AssertOutcome>(context, deadline, async () => {
        const observed = await context.session.evaluateAssert(materialized);
        return observed.passed ? { done: true, value: observed } : { done: false, last: observed };
      });
      if (!outcome.passed) {
        return false;
      }
      continue;
    }

    const materialized = await materializeTraceAction(entry, context, secretRefs);
    if (materialized.type !== 'fill-secret') {
      await performMaterializedAction(materialized, context.session);
      continue;
    }

    try {
      await performMaterializedAction(materialized, context.session);
    } catch (error) {
      if (
        error instanceof IntegrityViolationError
        || error instanceof SecretUnresolvedError
        || error instanceof CaseAbort
      ) {
        throw error;
      }

      // A replayed secret fill that does not finish will be classified without exposing its value.
      throw new CaseAbort('The replayed secret fill did not complete.', 'secret-fill-incomplete');
    }
  }

  for (const assertion of trace.verification) {
    context.signal?.throwIfAborted();
    const materialized = await materializeTraceAssert(assertion, context);
    const deadline = context.clock.monotonicMs() + context.resolveTimeoutMs;
    const outcome = await pollUntilDeadline<AssertOutcome>(context, deadline, async () => {
      const observed = await context.session.evaluateAssert(materialized);
      return observed.passed ? { done: true, value: observed } : { done: false, last: observed };
    });
    if (!outcome.passed) {
      return false;
    }
  }

  return true;
}

type MaterializedValueCandidate = {
  readonly source: 'secret' | 'run';
  readonly value: string;
  readonly replacement: string;
};

/**
 * Determines whether a provider-controlled candidate retains a resolved
 * secret literal.
 *
 * A non-empty secret at or above the minimum safe length is forbidden
 * anywhere in the candidate. Non-empty shorter secrets remain protected
 * only when they comprise the entire candidate, avoiding broad false
 * positives from incidental short text. Empty values are excluded from both
 * modes because every string contains the empty string and it is not a
 * meaningful materialized credential.
 *
 * @param candidate - Provider-controlled text to examine before it can cross
 * a persistence or browser boundary.
 * @param resolvedSecrets - All non-empty values resolved so far, grouped by
 * their stable secret references.
 * @returns `true` when the candidate contains a long-enough resolved secret
 * or exactly equals any non-empty resolved secret.
 */
function containsResolvedSecret(
  candidate: string,
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  for (const values of resolvedSecrets.values()) {
    for (const value of values) {
      if (value === '') {
        continue;
      }

      if (candidate === value || (value.length >= MIN_SECRET_MATCH_LENGTH && candidate.includes(value))) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Names trace-entry value paths whose fixed vocabulary is not case data.
 *
 * Every trace field is scanned unless it belongs to this closed
 * classification vocabulary. `target.role` is deliberately scanned because
 * it is a free-form ARIA role string that can contain a hand-edited secret.
 * `element.strategy`, `type`, `check`, and `key` are excluded as fixed
 * classification vocabulary, while `secretRef` is excluded as an authorized
 * reference identifier rather than a resolved value.
 *
 * Closed-vocabulary exclusion does not provide a compile-time exhaustiveness
 * tripwire for new trace fields. That trade is acceptable because an
 * unclassified field defaults to scanned, creating a false-positive risk
 * instead of silently leaking a secret.
 */
const TRACE_ENTRY_CLOSED_VOCABULARY_PATHS: ReadonlySet<string> = new Set([
  'type',
  'check',
  'element.strategy',
  'key',
  'secretRef',
]);

/**
 * Reports whether a validated trace entry contains a materialized resolved
 * secret.
 *
 * The JSON scan applies the closed-vocabulary exclusions and inspects values
 * only, so every non-excluded entry field is checked without treating field
 * names as case data.
 *
 * @param entry - Parsed trace action or assertion to inspect.
 * @param resolvedSecrets - Every secret value observed during the case.
 * @returns `true` when a scanned entry value contains a resolved secret.
 */
function traceEntryContainsResolvedSecret(
  entry: TraceAction | TraceAssert,
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  return jsonContainsResolvedSecret(entry, resolvedSecrets, {
    scanObjectKeys: false,
    excludePaths: TRACE_ENTRY_CLOSED_VOCABULARY_PATHS,
  });
}

/**
 * Reports whether a provider-visible trace field contains a current captured
 * value instead of its stable run reference.
 *
 * The scan uses the same closed-vocabulary exclusions as secret taint checks,
 * so locators and all other free-form strings remain protected while fixed
 * discriminants do not become false matches. Preflight placeholder values are
 * excluded because they are the required unresolved representation, not
 * captured application data.
 */
function traceEntryContainsCapturedRunValue(
  entry: TraceAction | TraceAssert,
  runState: ReadonlyMap<RunVariableName, string>,
): boolean {
  const capturedValues: string[] = [];
  for (const [name, value] of runState) {
    if (value !== '' && value !== `{{run.${name}}}`) capturedValues.push(value);
  }
  const visited = new WeakSet<object>();
  const inspect = (value: unknown, path: string): boolean => {
    if (typeof value === 'string') return capturedValues.some((captured) => value.includes(captured));
    if (value === null || typeof value !== 'object' || visited.has(value)) return false;
    visited.add(value);
    if (Array.isArray(value)) {
      return value.some((item, index) => inspect(item, path === '' ? String(index) : `${path}.${index}`));
    }
    return Object.entries(value).some(([key, item]) => {
      const childPath = path === '' ? key : `${path}.${key}`;
      return !TRACE_ENTRY_CLOSED_VOCABULARY_PATHS.has(childPath) && inspect(item, childPath);
    });
  };
  return inspect(entry, '');
}

/**
 * Removes current captured values before reclassifying high-entropy fill text.
 *
 * Captured application data such as session tokens and generated identifiers
 * can legitimately satisfy the entropy heuristic when embedded in ordinary
 * case text. Removing only that known data lets the heuristic still reject
 * unrelated high-entropy residue without broadening the exemption to prefix
 * detectors. Values are removed longest-first so a shorter captured prefix
 * cannot fragment an overlapping longer value before it is matched.
 */
function stripCapturedRunValues(value: string, runState: ReadonlyMap<RunVariableName, string>): string {
  let residue = value;

  const capturedValues = [...runState.values()]
    .filter((captured) => captured !== '')
    .sort((left, right) => right.length - left.length);
  for (const captured of capturedValues) {
    residue = residue.split(captured).join('');
  }

  return residue;
}

/**
 * Rejects one credential-shaped literal supplied as a fill value.
 *
 * Prefix-shaped credentials remain unconditional because captured application
 * data cannot justify a credential prefix. A high-entropy value may instead be
 * wholly explained by captured case data, so only its remaining residue is
 * reclassified. Its diagnostic identifies the matching detector, never the
 * literal. Fill values need no secret-reference exemption because their schema
 * rejects every `{{secrets.` substring before either runtime boundary reaches
 * this guard. The token-shape gate in the shared classifier also governs
 * residue classification without a separate run-side branch.
 *
 * @param value - The single parsed fill value to classify.
 * @param runState - Values captured from the current case.
 * @throws {@link IntegrityViolationError} when a prefix detector matches or
 * high-entropy-token residue remains classified after captured values are removed.
 */
function assertNoCredentialShapedFillValue(value: string, runState: ReadonlyMap<RunVariableName, string>): void {
  const detector: CredentialShapeDetector | undefined = detectSecretLiteral(value);
  if (detector === undefined) {
    return;
  }

  if (detector !== 'high-entropy-token') {
    throw new IntegrityViolationError('An AI-supplied fill value resembles a credential literal.', { detector });
  }

  const residueDetector = detectSecretLiteral(stripCapturedRunValues(value, runState));
  if (residueDetector !== undefined) {
    throw new IntegrityViolationError('An AI-supplied fill value resembles a credential literal.', {
      detector: residueDetector,
    });
  }
}

/**
 * Rejects a provider literal that crosses back over the materialization
 * boundary instead of using its unresolved reference.
 *
 * Resolved secrets are more sensitive than captured run values because a
 * sufficiently long secret substring cannot remain in provider data without
 * risking irreversible persistence, while ordinary provider prose may
 * legitimately contain a captured value as a substring. The separate
 * fill-only credential heuristic avoids extending that classification to URLs,
 * assertions, and locator names. Resolved-secret rejection takes precedence
 * when one fill value violates both policies, preserving the more specific
 * materialization diagnosis.
 */
function assertNoMaterializedLiteral(
  entry: TraceAction | TraceAssert,
  context: DispatchContext,
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  if (traceEntryContainsResolvedSecret(entry, resolvedSecrets)) {
    throw new IntegrityViolationError('The AI adapter supplied a materialized value instead of an unresolved reference.');
  }

  let runStateCandidate: string | undefined;

  switch (entry.type) {
    case 'navigate':
      runStateCandidate = entry.url;
      break;
    case 'fill':
      runStateCandidate = entry.value;
      assertNoCredentialShapedFillValue(entry.value, runStateValues(context.runState));
      break;
    case 'assert':
      switch (entry.check) {
        case 'text-visible':
        case 'text-equals':
          runStateCandidate = entry.text;
          break;
        case 'url-matches':
          runStateCandidate = entry.pattern;
          break;
        default:
          return;
      }
      break;
    default:
      return;
  }

  if ([...context.runState.values()].some((candidate) => candidate.value === runStateCandidate)) {
    throw new IntegrityViolationError('The AI adapter supplied a materialized value instead of an unresolved reference.');
  }
}

/**
 * Replaces materialized diagnostics with their stable references in one pass.
 *
 * The candidate set joins secrets and captures before scanning, rather than
 * applying separate redaction passes that could split an overlapping secret
 * into fragments. Every non-empty value observed for a secret reference
 * participates, so diagnostics remain safe if a provider rotates or
 * re-resolves a secret during one case. Longest-first selection preserves the
 * most specific value at each position; source and lexical tie-breaks make
 * diagnostics stable without ever rescanning replacement text.
 */
function templateMaterializedValues(
  message: string,
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
  runState: ReadonlyMap<RunVariableName, string>,
): string {
  const candidates: MaterializedValueCandidate[] = [];

  for (const [secretRef, values] of resolvedSecrets) {
    for (const value of values) {
      if (value !== '') {
        candidates.push({ source: 'secret', value, replacement: secretRef });
      }
    }
  }

  for (const [name, value] of runState) {
    if (value !== '') {
      candidates.push({ source: 'run', value, replacement: `{{run.${name}}}` });
    }
  }

  candidates.sort((left, right) => (
    right.value.length - left.value.length
    || (left.source === right.source ? 0 : left.source === 'secret' ? -1 : 1)
    || (left.value < right.value ? -1 : left.value > right.value ? 1 : 0)
    || (left.replacement < right.replacement ? -1 : left.replacement > right.replacement ? 1 : 0)
  ));

  let rendered = '';
  let cursor = 0;
  while (cursor < message.length) {
    const candidate = candidates.find(({ value }) => message.startsWith(value, cursor));
    if (candidate === undefined) {
      rendered += message[cursor];
      cursor += 1;
      continue;
    }

    rendered += candidate.replacement;
    cursor += candidate.value.length;
  }

  return rendered;
}

const UNSUPPORTED_JSON_VALUE_PLACEHOLDER = '[unsupported-value-omitted]';
/*
 * A defensive backstop against accidental deep nesting, not a claim about a
 * specific adversarial threat.
 *
 * Redaction uses this depth ceiling because it replaces a subtree beyond
 * the limit with a placeholder, so no secret can leak through that subtree.
 * `jsonContainsResolvedSecret` deliberately does not share the ceiling: a
 * detector cannot leave any depth-bounded blind spot when its purpose is to
 * refuse persistence of a secret.
 */
const MAX_REDACTION_DEPTH = 20;

/**
 * Bounds total container visits while inspecting JSON-shaped input for
 * resolved secrets.
 *
 * This is a traversal budget rather than a depth ceiling, so it bounds
 * pathological wide shapes as well as deep ones without constraining ordinary
 * trees. Exceeding it fails closed because an incomplete detector result
 * cannot safely permit persistence.
 */
const MAX_JSON_SCAN_CONTAINERS = 1_000_000;

/**
 * Recursively redacts every string in a JSON-shaped value, including object
 * keys.
 *
 * Rebuilding only arrays and plain records keeps diagnostics structurally safe
 * without retaining a mutable reference to the input. Functions and objects
 * with a non-plain prototype can execute custom serialization or expose
 * implementation-specific state, so they are replaced instead of being
 * decomposed. A shared visited set makes a repeated object or array safe to
 * omit rather than following a cycle while case-error handling is already in
 * progress. A depth limit also omits accidentally deep diagnostics before
 * error handling can exhaust the stack.
 */
function redactJsonStrings(
  value: unknown,
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
  runState: ReadonlyMap<RunVariableName, string>,
  visited: WeakSet<object> = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (depth > MAX_REDACTION_DEPTH) {
    return UNSUPPORTED_JSON_VALUE_PLACEHOLDER;
  }

  if (typeof value === 'string') {
    return templateMaterializedValues(value, resolvedSecrets, runState);
  }

  if (Array.isArray(value)) {
    if (visited.has(value)) {
      return UNSUPPORTED_JSON_VALUE_PLACEHOLDER;
    }

    visited.add(value);
    return value.map((item) => redactJsonStrings(item, resolvedSecrets, runState, visited, depth + 1));
  }

  if (
    value !== null
    && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  ) {
    if (visited.has(value)) {
      return UNSUPPORTED_JSON_VALUE_PLACEHOLDER;
    }

    visited.add(value);
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        templateMaterializedValues(key, resolvedSecrets, runState),
        redactJsonStrings(item, resolvedSecrets, runState, visited, depth + 1),
      ]),
    );
  }

  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  return UNSUPPORTED_JSON_VALUE_PLACEHOLDER;
}

/**
 * Reports whether a JSON-shaped value retains a resolved secret in a string
 * leaf and, by default, a plain-object key.
 *
 * This mirrors the redaction traversal instead of serializing and searching
 * text, because JSON escaping can conceal a raw literal from a serialized
 * scan. The detector uses an iterative explicit-stack walk, so valid nesting
 * depth does not create a blind spot. Its total container-visit budget bounds
 * both wide and deep pathological input: every array or plain record actually
 * entered increments the counter exactly once after deduplication, while an
 * already-visited alias or ancestor cycle is not entered and does not count.
 * An array or plain-record root is the first container visit. The scan returns
 * `true` when the count is strictly greater than
 * `MAX_JSON_SCAN_CONTAINERS`, because an incomplete detector result cannot
 * safely permit persistence. Arrays and plain records are traversed while
 * non-plain objects are structurally excluded, and the first secret match
 * ends the walk.
 *
 * A child whose entry-root-relative dotted path matches `excludePaths` is
 * never pushed onto the traversal stack, so its value and entire subtree are
 * pruned. Exclusion is independent of `scanObjectKeys`, which still controls
 * scanning the key that produced an excluded value. For callers that supply
 * `excludePaths`, a key containing a literal `.` is ambiguous with a nested
 * path; none of those callers can expose such a key.
 *
 * With `excludePaths`, cycle tracking is ancestor-scoped so an alias reached
 * through an excluded path cannot suppress a later unexcluded path. Without
 * it, whole-walk `WeakSet` deduplication avoids revisiting shared structures,
 * and the walk does not construct or compare path strings.
 *
 * @param value - Parsed JSON-shaped input inspected at a secret-safety
 * boundary, including persistence and trace-entry boundaries.
 * @param resolvedSecrets - Every secret value observed during the case.
 * @param options - Controls plain-object-key scanning and value-only path
 * exclusions. Key scanning defaults on for diagnostic and accessibility trees
 * because their keys cannot be assumed independent of provider-controlled
 * values. The grounding-persistence boundary disables it because
 * `GroundingDocument` entry keys are authored plan step identifiers, not
 * resolved runtime data. Trace-entry inspection also disables it because
 * trace field names are schema vocabulary, not case data.
 * @returns `true` when a supported string value or, unless disabled, object
 * key contains a resolved secret or the scan budget is exceeded.
 */
export function jsonContainsResolvedSecret(
  value: unknown,
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
  options: { readonly scanObjectKeys?: boolean; readonly excludePaths?: ReadonlySet<string> } = {},
): boolean {
  const excludePaths = options.excludePaths;
  const scanObjectKeys = options.scanObjectKeys ?? true;
  let containerVisits = 0;

  if (excludePaths === undefined) {
    const visited = new WeakSet<object>();
    const stack: { readonly node: unknown }[] = [{ node: value }];

    while (stack.length > 0) {
      const { node } = stack.pop()!;
      if (typeof node === 'string') {
        if (containsResolvedSecret(node, resolvedSecrets)) {
          return true;
        }
        continue;
      }

      if (Array.isArray(node)) {
        if (visited.has(node)) {
          continue;
        }

        visited.add(node);
        containerVisits += 1;
        if (containerVisits > MAX_JSON_SCAN_CONTAINERS) {
          return true;
        }

        for (let index = node.length - 1; index >= 0; index -= 1) {
          if (index in node) {
            stack.push({ node: node[index] });
          }
        }
        continue;
      }

      if (
        node !== null
        && typeof node === 'object'
        && (Object.getPrototypeOf(node) === Object.prototype || Object.getPrototypeOf(node) === null)
      ) {
        if (visited.has(node)) {
          continue;
        }

        visited.add(node);
        containerVisits += 1;
        if (containerVisits > MAX_JSON_SCAN_CONTAINERS) {
          return true;
        }

        const entries = Object.entries(node);
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const [key, item] = entries[index]!;
          if (scanObjectKeys && containsResolvedSecret(key, resolvedSecrets)) {
            return true;
          }
          stack.push({ node: item });
        }
      }
    }

    return false;
  }

  const ancestors = new WeakSet<object>();
  const stack: ({ readonly node: unknown; readonly path: string } | { readonly leave: object })[] = [
    { node: value, path: '' },
  ];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if ('leave' in frame) {
      ancestors.delete(frame.leave);
      continue;
    }

    const { node, path } = frame;
    if (typeof node === 'string') {
      if (containsResolvedSecret(node, resolvedSecrets)) {
        return true;
      }
      continue;
    }

    if (Array.isArray(node)) {
      if (ancestors.has(node)) {
        continue;
      }

      ancestors.add(node);
      containerVisits += 1;
      if (containerVisits > MAX_JSON_SCAN_CONTAINERS) {
        return true;
      }

      stack.push({ leave: node });
      for (let index = node.length - 1; index >= 0; index -= 1) {
        if (index in node) {
          const childPath = path === '' ? String(index) : `${path}.${index}`;
          if (!excludePaths.has(childPath)) {
            stack.push({ node: node[index], path: childPath });
          }
        }
      }
      continue;
    }

    if (
      node !== null
      && typeof node === 'object'
      && (Object.getPrototypeOf(node) === Object.prototype || Object.getPrototypeOf(node) === null)
    ) {
      if (ancestors.has(node)) {
        continue;
      }

      ancestors.add(node);
      containerVisits += 1;
      if (containerVisits > MAX_JSON_SCAN_CONTAINERS) {
        return true;
      }

      stack.push({ leave: node });
      const entries = Object.entries(node);
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const [key, item] = entries[index]!;
        if (scanObjectKeys && containsResolvedSecret(key, resolvedSecrets)) {
          return true;
        }

        const childPath = path === '' ? key : `${path}.${key}`;
        if (!excludePaths.has(childPath)) {
          stack.push({ node: item, path: childPath });
        }
      }
    }
  }

  return false;
}

/**
 * Rebuilds an error without retaining a materialized diagnostic.
 *
 * Classified errors retain their constructor so report policy continues to
 * recognize them. General details are rebuilt with every string leaf and own
 * enumerable object key redacted at any nesting depth, so structured
 * diagnostics cannot retain a materialized value below their top level.
 *
 * GroundingUnresolvedError needs a fixed-key reconstruction because generic
 * JSON redaction rewrites keys as well as values; a captured value equal to a
 * diagnostic key must not erase evidence at the report boundary. Existing
 * stepId and reason redaction remains unchanged. Free-text proposal values
 * are redacted, while closed vocabularies and counts retain their meaning so
 * collisions with secrets or run variables cannot remove details or the hint.
 *
 * A causal error is always omitted: it may be an arbitrary underlying error
 * object that cannot safely rely on structured redaction. This
 * shared reconstruction keeps browser-controller and case-report error
 * boundaries on the same redaction contract.
 */
function redactedError(
  error: unknown,
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
  runState: ReadonlyMap<RunVariableName, string>,
): Error {
  const message = templateMaterializedValues(
    readDiagnosticMessage(error),
    resolvedSecrets,
    runState,
  );

  // Rebuild StorageStateInvalidError separately with its original target and
  // reason. Generic JSON redaction rewrites both keys and values, so collisions
  // with captured or secret text must not corrupt this safe diagnostic shape.
  // The rebuilt error retains neither source content nor an original cause.
  if (error instanceof StorageStateInvalidError) {
    return new StorageStateInvalidError(error.details.target, error.details.reason);
  }
  if (error instanceof AgenticTargetRejection) {
    return new AgenticTargetRejection(error.tool, error.reason, error.exhausted);
  }
  // Rebuild the final reference error from its tool and path before generic
  // redaction, where captured text could overwrite diagnostic keys or path segments.
  if (error instanceof AgenticReferenceInvalidError) {
    return new AgenticReferenceInvalidError(error.tool, error.path);
  }

  if (error instanceof GroundingUnresolvedError) {
    // Preserve the fixed suggestedFix key and value so materialized text
    // cannot corrupt the report vocabulary. A collision in the redacted
    // reason can still cause report validation to drop the details.
    const original = error.details as ConstructorParameters<typeof GroundingUnresolvedError>[1];
    const redacted = redactJsonStrings(original, resolvedSecrets, runState) as Record<string, unknown>;
    return new GroundingUnresolvedError(message, {
      stepId: redacted.stepId as string,
      reason: redacted.reason as typeof original.reason,
      ...(original.proposalOutcome === undefined ? {} : { proposalOutcome: original.proposalOutcome }),
      ...(original.proposalRole === undefined ? {} : { proposalRole: templateMaterializedValues(original.proposalRole, resolvedSecrets, runState) }),
      ...(original.proposalName === undefined ? {} : { proposalName: templateMaterializedValues(original.proposalName, resolvedSecrets, runState) }),
      ...(original.proposalMatchCount === undefined ? {} : { proposalMatchCount: original.proposalMatchCount }),
      ...(original.rejection === undefined ? {} : { rejection: original.rejection }),
      ...(original.verification === undefined ? {} : { verification: original.verification }),
      ...(original.difference === undefined ? {} : { difference: original.difference }),
      ...(original.changedNames === undefined ? {} : { changedNames: original.changedNames }),
      ...(original.suggestedFix === undefined ? {} : { suggestedFix: original.suggestedFix }),
    });
  }

  if (error instanceof AmbercastError) {
    const ErrorConstructor = error.constructor as new (
      message: string,
      details?: Record<string, unknown>,
    ) => AmbercastError;
    if (error.details === undefined) {
      return new ErrorConstructor(message);
    }

    const details = redactJsonStrings(error.details, resolvedSecrets, runState) as Record<string, unknown>;
    return new ErrorConstructor(message, details);
  }

  return new Error(message);
}

/**
 * Builds the diagnostic event for a rejected exception outside the established
 * case-error vocabulary.
 *
 * Its `name` uses `projectCauseName`'s existing allow-list projection rather
 * than the raw `error.name`. When a current step exists at the catch site, the
 * event includes its `stepId`; only a pre-step failure omits that key entirely.
 * Message and stack diagnostics tolerate hostile property getters and failed
 * string conversion, then pass their extracted values through
 * `templateMaterializedValues` before the event carries them. Keeping this
 * construction pure makes the writer contract independently testable without
 * requiring a case run or stderr adapter. Child-process stderr is
 * redacted and truncated to 2,000 code points here before entering the
 * optional DEBUG-only event field; truncation must preserve surrogate pairs.
 */
export function buildUnclassifiedRejectionEvent(
  file: string,
  currentStep: Step | undefined,
  error: unknown,
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
  runState: ReadonlyMap<RunVariableName, string>,
): Extract<RunEvent, { readonly type: 'unclassified-rejection' }> {
  const message = templateMaterializedValues(readDiagnosticMessage(error), resolvedSecrets, runState);
  const stack = readDiagnosticStack(error);
  const child = error instanceof Error ? (error as Error & { childProcess?: { exitCode: number | null; signal: string | null; stderr: string } }).childProcess : undefined;
  return {
    type: 'unclassified-rejection',
    file,
    ...(currentStep === undefined ? {} : { stepId: currentStep.id }),
    name: projectCauseName(error),
    message,
    ...(stack === undefined ? {} : {
      stack: templateMaterializedValues(stack, resolvedSecrets, runState),
    }),
    ...(child === undefined ? {} : { childProcess: {
      exitCode: child.exitCode,
      signal: child.signal,
      stderrTail: [...templateMaterializedValues(child.stderr, resolvedSecrets, runState)].slice(-2_000).join(''),
    } }),
  };
}

/**
 * Extracts a hostile diagnostic value for paths that are never part of the
 * public case explanation.
 *
 * `redactedError`'s non-`Error` branch and
 * `buildUnclassifiedRejectionEvent` share this boundary so they cannot diverge
 * in diagnostic safety. It guards both a throwing `message` property getter
 * and a throwing or failing `String(error)` fallback; any failure in either
 * path produces the literal `'unavailable'`, never propagates, and never
 * returns `undefined`.
 */
function readDiagnosticMessage(error: unknown): string {
  try {
    const message = error !== null && (typeof error === 'object' || typeof error === 'function')
      ? (error as { readonly message?: unknown }).message
      : undefined;
    return typeof message === 'string' ? message : String(error);
  } catch {
    return 'unavailable';
  }
}

function readDiagnosticStack(error: unknown): string | undefined {
  try {
    const stack = error !== null && (typeof error === 'object' || typeof error === 'function')
      ? (error as { readonly stack?: unknown }).stack
      : undefined;
    return typeof stack === 'string' ? stack : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Applies the shared error-redaction contract at the browser-controller
 * boundary.
 *
 * Keeping this thin wrapper preserves the pipeline's boundary-specific name
 * while ensuring case-level reporting reuses exactly the same constructor-
 * preserving reconstruction and omission of the potentially unsafe causal
 * error chain.
 */
function scrubBrowserRejection(
  error: unknown,
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
  runState: ReadonlyMap<RunVariableName, string>,
): Error {
  return redactedError(error, resolvedSecrets, runState);
}

/**
 * Produces an assertion outcome safe to return to an AI adapter.
 *
 * Only browser diagnostics cross back to the adapter, so this is the sole
 * place reverse substitution is allowed. The unresolved journal remains
 * untouched, preserving the stronger rule that resolved values never enter
 * grounding or other replay artifacts. The registry includes every observed
 * non-empty value for each reference so a later provider interaction cannot
 * surface an earlier resolution.
 */
function templateAssertOutcome(
  outcome: AssertOutcome,
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
  runState: ReadonlyMap<RunVariableName, string>,
): AssertOutcome {
  if (outcome.message === undefined) {
    return outcome;
  }

  const message = templateMaterializedValues(outcome.message, resolvedSecrets, runState);
  return outcome.passed ? { passed: true, message } : { passed: false, message };
}

type LastAgenticObservation = 'none' | 'perform' | 'snapshot' | 'failed-assert' | 'passed-assert';

/**
 * Nonserializable journal metadata for one evaluated assertion.
 *
 * @remarks
 * The optional criterion tag accompanies the observation in memory and never
 * becomes part of {@link TraceAssert}. Passing assertions extend the trailing
 * terminal run with their tags; an action, snapshot, or failed assertion
 * resets that run. Finalization accepts new grounding only when every trailing
 * assertion has exactly one success ID and the resulting map is an exact
 * step-local bijection. It constructs events, verification, and coverage as
 * one candidate and performs no write if any part is invalid.
 */
export interface AgenticJournalAssertionObservation {
  /** Unresolved assertion that remains safe to serialize after validation. */
  readonly assertion: TraceAssert;

  /** Step-local success criterion supplied separately by the controller call. */
  readonly criterionId?: import('#core/ir/schema.js').InstructionCriterionId;
}

/**
 * Observable finalization decisions before any grounding mutation occurs.
 *
 * @remarks
 * A covered candidate is built and validated atomically from the journal's
 * events, trailing assertions, and criterion tags; any mismatch yields abort
 * without a write. A nominal success whose last observation is a snapshot or
 * failed assertion passes without new grounding. A cold pass performs no
 * write. A fallback pass deletes only the stale entry that led to fallback
 * before returning passed. Abort and rejection preserve any existing entry.
 * Keeping these outcomes separate prevents coverage enforcement from turning
 * negative terminal sensing into a failed case or replayable evidence.
 */
export type AgenticInstructionCoverageFinalization =
  | { readonly kind: 'covered-trace-candidate' }
  | { readonly kind: 'pass-without-grounding-cold-no-write' }
  | { readonly kind: 'pass-without-grounding-fallback-delete-stale-entry' }
  | { readonly kind: 'abort-preserve-existing-entry' };

/**
 * Wraps one live browser session for exactly one agentic execution.
 *
 * The wrapper is the authority that both materializes provider instructions
 * and decides whether a nominal agentic success has sufficient terminal
 * evidence to become replayable grounding. It records only successful actions
 * and passing assertions in unresolved form, while a separate raw-observation
 * counter prevents unjournaled sensing from being mistaken for adjacent final
 * verification.
 */
class AgenticRunPipeline implements InstructionCoverageAiActionController {
  // The call number, questioned texts, and unresolved records belong to this
  // pipeline for one AI step. Reference rejections stay out of targetRejections.
  // Like target rejections, they reset the trailing pass count and raise the
  // rejection barrier.
  // Five diagnostic counters (actions, assertions, passedAssertions,
  // failedAssertions, targetRejections) and lastFailedAssertion update
  // once per completed tool call from its final result, never per intermediate
  // poll observation. A fail-then-pass call counts as one pass and leaves
  // lastFailedAssertion untouched: it neither records the intermediate fail
  // nor clears a prior call's failure. Only a call whose final result fails
  // replaces it, using expectedForAssert on the actually-evaluated expanded
  // check for its expected value.
  readonly #journal: Array<TraceAction | TraceAssert> = [];
  readonly #passedAssertionTags: Array<import('#core/ir/schema.js').InstructionCriterionId | undefined> = [];
  readonly #secretRefs: ReadonlySet<string>;
  readonly #aiDeadlineSignal: AbortSignal | undefined;
  readonly #questionedTexts = new Set<string>();
  readonly #unresolvedReferences = new Map<'navigate' | 'fill' | 'check', { readonly number: number; readonly tool: AgenticReferenceTool; readonly path: AgenticReferencePath }>();
  #actions = 0;
  #assertions = 0;
  #passedAssertions = 0;
  #failedAssertions = 0;
  #callNumber = 0;
  #latestReferenceRejection = 0;
  #targetRejections = 0;
  #lastFailedAssertion: { check: AssertCheck['check']; expected: string } | undefined;
  #trailingPassedAssertRun = 0;
  /**
   * Records a target or reference rejection until a passing assertion accepted
   * after it supplies terminal evidence, preventing a later snapshot or failed
   * assertion from converting that rejection into an unrecorded success.
   */
  #rejectionBarrier = false;
  #lastObservation: LastAgenticObservation = 'none';

  constructor(
    private readonly context: DispatchContext,
    secretRefs: readonly string[],
    private readonly step: Extract<Step, { kind: 'ai' }>,
    private readonly fallbackFromReplay: boolean,
    aiDeadlineSignal: AbortSignal | undefined,
  ) {
    this.#secretRefs = new Set(secretRefs);
    this.#aiDeadlineSignal = aiDeadlineSignal;
  }

  /**
   * Numbers an admitted call and rejects an invalid run reference in its field.
   *
   * The number is taken at entry because calls can finish out of order. An
   * older call that finishes late must not clear a newer rejection or serve as
   * evidence recorded after it.
   *
   * Both name sets come from captures before this step. Captured values are
   * read only to build the URL for the origin check, which takes priority over
   * the correctable rejection. A malformed or uncaptured reference leaves the
   * destination unknown, so that check waits for the corrected call. The
   * rejection reports the first reason in inspection order.
   *
   * A text rejected as ambiguous may be meant literally, so the same whole text
   * passes that verdict on its next call in this step. An address never does,
   * because literal braces can be percent-encoded.
   */
  #admitReferences(entry: TraceAction | TraceAssert): number {
    const number = ++this.#callNumber;
    const field = traceReferenceField(entry);
    const inspected = inspectTraceEntryReferences(entry, this.context.allowedRunRefs);
    if (field === undefined || inspected === undefined) return number;
    const kind = entry.type === 'navigate' || entry.type === 'fill' ? entry.type : 'check';
    const reasons = kind !== 'navigate' && this.#questionedTexts.has(field.value) ? inspected.reasons.filter((reason) => reason !== 'ambiguous') : inspected.reasons;
    const [reason] = reasons;
    if (reason === undefined) return number;
    if (kind === 'navigate' && reasons.every((candidate) => candidate === 'url-unreplaced')) {
      const target = targetForStep(this.context, this.step);
      assertSameOriginNavigation(materializeTrustedRunText(field.value, { ...this.context, target, runState: runStateValues(this.context.runState) }), target.baseUrl);
    }
    if (reason === 'ambiguous') this.#questionedTexts.add(field.value);
    const tool = kind === 'check' ? 'ambercast_evaluate_assert' : 'ambercast_perform';
    this.#trailingPassedAssertRun = 0;
    this.#rejectionBarrier = true;
    this.#latestReferenceRejection = number;
    this.#unresolvedReferences.set(kind, { number, tool, path: field.path });
    throw new AgenticReferenceRejection(tool, reason, field.path);
  }

  // Success of another kind says nothing about the rejected call, so only a
  // later call of the same kind clears its record.
  #resolveReference(kind: 'navigate' | 'fill' | 'check', accepted: number): void {
    const unresolved = this.#unresolvedReferences.get(kind);
    if (unresolved !== undefined && accepted > unresolved.number) this.#unresolvedReferences.delete(kind);
  }

  /**
   * Materializes and performs one provider-supplied action before recording it.
   *
   * External adapters can bypass TypeScript types, so zod validation happens
   * before materialization and a successful browser call is the only event
   * that enters the journal. A perform always breaks terminal verification.
   * A recoverable target rejection is returned to the provider and prevents a
   * nominal success from becoming a no-evidence pass until a new assertion
   * passes.
   *
   * Its compute-mode bind is deliberately awaited inside the same rejection
   * boundary as the browser call. Unlike trace replay, fresh agentic control
   * has no fallback below this method: a bind miss is redacted and returned to
   * the AI executor as an ordinary browser rejection rather than being
   * reinterpreted as a reason to start another control path.
   */
  async perform(action: TraceAction): Promise<void> {
    const parsed = TraceAction.safeParse(action);
    if (!parsed.success) {
      throw new IntegrityViolationError('The AI adapter supplied an invalid browser action.', {
        issues: parsed.error.issues,
      });
    }

    this.#trailingPassedAssertRun = 0;
    this.#lastObservation = 'perform';
    // Admission is synchronous and stays outside the try below, where browser
    // error scrubbing would replace the rejection type. It precedes binding,
    // secret lookup, the journal, and dispatch.
    assertNoMaterializedLiteral(parsed.data, this.context, this.context.resolvedSecrets);
    const accepted = this.#admitReferences(parsed.data);
    try {
      const materializationContext: TraceReplayMaterializationContext = {
        ...this.context,
        session: await sessionForStep(this.context, this.step),
        target: targetForStep(this.context, this.step),
        runState: runStateValues(this.context.runState),
        onBindMiss: (reason) => { throw new AgenticTargetRejection('ambercast_perform', reason); },
      };
      const materialized = await materializeTraceAction(
        parsed.data,
        materializationContext,
        this.#secretRefs,
      );
      await performMaterializedAction(materialized, await sessionForStep(this.context, this.step));
    } catch (error) {
      if (error instanceof AgenticTargetRejection) {
        this.#targetRejections += 1;
        this.#trailingPassedAssertRun = 0;
        this.#rejectionBarrier = true;
        throw error;
      }
      if (error instanceof BoundElementRejectedError && error.reason !== 'provenance-invalid') {
        this.#targetRejections += 1;
        this.#trailingPassedAssertRun = 0;
        this.#rejectionBarrier = true;
        throw new AgenticTargetRejection('ambercast_perform', error.reason);
      }
      throw scrubBrowserRejection(error, this.context.resolvedSecrets, runStateValues(this.context.runState));
    }
    this.#journal.push(parsed.data);
    this.#actions += 1;
    if (parsed.data.type === 'navigate' || parsed.data.type === 'fill') this.#resolveReference(parsed.data.type, accepted);
  }

  /**
   * Materializes and evaluates one provider-supplied assertion observation.
   *
   * A passing observation is journaled and extends the final verification run;
   * every other assertion outcome breaks it. A pass accepted before the latest
   * reference rejection is journaled too, but breaks the run because it is not
   * terminal evidence. The diagnostic is redacted only in the value returned to
   * the adapter, never in the unresolved record.
   *
   * A target-scoped compute-mode bind shares the evaluation's rejection
   * boundary. Therefore a bind miss receives the same recoverable rejection
   * treatment as an assertion browser rejection; it does not trigger the
   * trace-replay fallback, which applies only before live agentic execution
   * begins. A passing assertion accepted after the latest reference rejection
   * clears the rejection barrier, while every other outcome leaves it in place.
   */
  async evaluateAssert(
    check: TraceAssert,
    criterionId?: import('#core/ir/schema.js').InstructionCriterionId,
  ): Promise<AssertOutcome> {
    const startedMs = this.context.clock.monotonicMs();
    const parsed = TraceAssert.safeParse(check);
    if (!parsed.success) {
      throw new IntegrityViolationError('The AI adapter supplied an invalid assertion observation.', {
        issues: parsed.error.issues,
      });
    }

    assertNoMaterializedLiteral(parsed.data, this.context, this.context.resolvedSecrets);
    const accepted = this.#admitReferences(parsed.data);
    let outcome: AssertOutcome;
    let evaluatedCheck: AssertCheck | undefined;
    try {
      const materializationContext: TraceReplayMaterializationContext = {
        ...this.context,
        session: await sessionForStep(this.context, this.step),
        target: targetForStep(this.context, this.step),
        runState: runStateValues(this.context.runState),
        onBindMiss: (reason) => { throw new AgenticTargetRejection('ambercast_evaluate_assert', reason); },
      };
      const session = await sessionForStep(this.context, this.step);
      const materialized = await materializeTraceAssert(parsed.data, materializationContext);
      evaluatedCheck = materialized;
      outcome = await pollUntilDeadline<AssertOutcome>(
        { clock: this.context.clock, ...(this.#aiDeadlineSignal === undefined ? {} : { signal: this.#aiDeadlineSignal }) },
        startedMs + configForStep(this.context, this.step).resolveTimeoutMs,
        async () => {
          const observed = await session.evaluateAssert(materialized);
          return observed.passed ? { done: true, value: observed } : { done: false, last: observed };
        },
      );
    } catch (error) {
      if (error instanceof AgenticTargetRejection) {
        this.#targetRejections += 1;
        this.#trailingPassedAssertRun = 0;
        this.#rejectionBarrier = true;
        throw error;
      }
      if (error instanceof BoundElementRejectedError && error.reason !== 'provenance-invalid') {
        this.#targetRejections += 1;
        this.#trailingPassedAssertRun = 0;
        this.#rejectionBarrier = true;
        throw new AgenticTargetRejection('ambercast_evaluate_assert', error.reason);
      }
      if (this.#aiDeadlineSignal?.aborted && error === this.#aiDeadlineSignal.reason) throw error;
      throw scrubBrowserRejection(error, this.context.resolvedSecrets, runStateValues(this.context.runState));
    }
    // A pass accepted before the latest reference rejection stays in the journal
    // with its tag and counters. The trailing run returns to zero because
    // finalize reads the end of the journal, where this entry now sits. The
    // barrier keeps its current state.
    this.#assertions += 1;
    this.#resolveReference('check', accepted);
    if (outcome.passed) {
      this.#passedAssertions += 1;
      if (accepted < this.#latestReferenceRejection) {
        this.#trailingPassedAssertRun = 0;
      } else {
        this.#rejectionBarrier = false;
        this.#trailingPassedAssertRun += 1;
      }
      this.#lastObservation = 'passed-assert';
      this.#journal.push(parsed.data);
      this.#passedAssertionTags.push(criterionId);
    } else {
      this.#failedAssertions += 1;
      this.#lastFailedAssertion = { check: parsed.data.check, expected: expectedForAssert(evaluatedCheck!) };
      this.#trailingPassedAssertRun = 0;
      this.#lastObservation = 'failed-assert';
    }

    return templateAssertOutcome(outcome, this.context.resolvedSecrets, runStateValues(this.context.runState));
  }

  /**
   * Captures current browser evidence without making it replayable history.
   *
   * Snapshotting is still an observation for terminal-verification purposes:
   * an agent cannot inspect new page evidence after a passing assertion and
   * then claim that the earlier assertion was its final proof of success.
   *
   * AI-bound snapshots never carry screenshot bytes because pixel content
   * cannot be reliably masked by substring matching; this policy governs
   * `InstructionCoverageAiActionController`-facing snapshot construction only.
   * The accessibility
   * tree preserves the parser-produced JSON structure while redacting resolved
   * values from its string values and object keys before they cross into the
   * AI adapter.
   */
  async snapshotForResolution() {
    this.#trailingPassedAssertRun = 0;
    this.#lastObservation = 'snapshot';
    const raw = await (await sessionForStep(this.context, this.step)).snapshotForResolution();
    return {
      accessibilityTree: redactJsonStrings(
        raw.accessibilityTree,
        this.context.resolvedSecrets,
        runStateValues(this.context.runState),
      ) as JsonValueT,
    };
  }

  /**
   * Classifies a resolved agentic result and applies its complete grounding
   * mutation, if any.
   *
   * A failure outcome discards the journal through the unified case-abort
   * result. The provider can continue after a recoverable target rejection and
   * reach this method; if the rejection barrier remains, nominal success aborts
   * before it can become a no-evidence pass. Only a new passing assertion
   * clears that barrier. A successful result persists a trace only with
   * terminal passing assertions; a snapshot or failed assertion completes
   * terminal negative sensing without a record. A bare action or no observation
   * produces the unified case-abort result.
   */
  finalize(outcome: 'success' | 'failure'): DispatchOutcome {
    // Decide unresolved references first for either reported outcome, in
    // navigate, fill, check order. Even reaching the page through a link fails
    // if the navigate was skipped. A visible failure is safer than a wrong pass.
    for (const kind of ['navigate', 'fill', 'check'] as const) {
      const unresolved = this.#unresolvedReferences.get(kind);
      if (unresolved !== undefined) throw new AgenticReferenceInvalidError(unresolved.tool, unresolved.path);
    }

    // The explicit failure and target-rejection paths share one counter
    // projection so each reports completed pipeline activity consistently.
    if (outcome === 'failure') {
      throw new AgenticStepFailedError('The AI-directed interaction did not complete successfully.', this.#failureDetails());
    }

    if (this.#rejectionBarrier) {
      // A pending rejection barrier will remain an abort until fresh passing evidence clears it.
      throw new CaseAbort('The AI-directed interaction completed without terminal verification evidence.', 'agentic-no-terminal-evidence');
    }

    if (this.#trailingPassedAssertRun >= 1) {
      const splitAt = this.#journal.length - this.#trailingPassedAssertRun;
      const events = this.#journal.slice(0, splitAt);
      const verification = this.#journal.slice(splitAt).map((entry) => {
        if (entry.type !== 'assert') {
          throw new IntegrityViolationError('The AI verification journal is internally inconsistent.');
        }
        return entry;
      });
      const criteria = this.context.instructionCoverageByStepId.get(this.step.id) ?? [];
      const successIds = new Set(criteria.filter(({ kind }) => kind === 'success').map(({ id }) => id));
      const terminalTags = this.#passedAssertionTags.slice(-this.#trailingPassedAssertRun);
      const verificationCoverage = Object.create(null) as Record<string, number>;
      let validTags = terminalTags.length === verification.length;
      for (const [index, criterionId] of terminalTags.entries()) {
        if (criterionId === undefined || !successIds.has(criterionId)
          || Object.hasOwn(verificationCoverage, criterionId)) {
          validTags = false;
          continue;
        }
        verificationCoverage[criterionId] = index;
      }
      if (!validTags || Object.keys(verificationCoverage).length !== successIds.size) {
        // Coverage mismatches will retain a distinct closed reason for case reporting.
        throw new AgenticCoverageAbort('The AI-directed interaction did not provide exact terminal criterion coverage.', 'agentic-coverage-inexact');
      }
      const parsed = TraceRecord.safeParse({ events, verification, verificationCoverage });
      if (!parsed.success) {
        throw new IntegrityViolationError('The AI verification journal is internally inconsistent.', {
          issues: parsed.error.issues,
        });
      }

      const preScanned = preScanTraceForInstructionCoverage(
        parsed.data,
        {
          ...this.context,
          target: targetForStep(this.context, this.step),
          runState: runStateValues(this.context.runState),
          resolvedSecrets: new Map(),
          skipSecretPriming: true,
        },
        this.#secretRefs,
      );
      const classified = classifyPreScannedTraceCoverage({
        trace: preScanned,
        criteria,
        runValues: { values: runStateValues(this.context.runState) },
      });
      if (!classified.success || classified.data.kind !== 'covered') {
        // Proof rejected after pre-scan will be distinct from an incomplete coverage set.
        throw new AgenticCoverageAbort('The AI-directed interaction produced invalid terminal verification proof.', 'agentic-proof-invalid');
      }
      this.context.updateGroundingEntry(this.step.id, { kind: 'ai', trace: classified.data.trace });
      return { kind: 'passed', via: 'ai-resolve' };
    }

    if (this.#lastObservation === 'snapshot' || this.#lastObservation === 'failed-assert') {
      if (this.fallbackFromReplay) {
        this.context.deleteGroundingEntry(this.step.id);
      }
      return { kind: 'passed', via: 'ai-resolve' };
    }

    // A completed interaction without terminal sensing will produce case-level abort evidence.
    throw new CaseAbort('The AI-directed interaction completed without terminal verification evidence.', 'agentic-no-terminal-evidence');
  }

  #failureDetails(): {
    stepId: StepId;
    actions: number;
    assertions: number;
    passedAssertions: number;
    failedAssertions: number;
    targetRejections: number;
    lastFailedAssertion?: { check: AssertCheck['check']; expected: string };
  } {
    return {
      stepId: this.step.id, actions: this.#actions, assertions: this.#assertions,
      passedAssertions: this.#passedAssertions, failedAssertions: this.#failedAssertions,
      targetRejections: this.#targetRejections,
      ...(this.#lastFailedAssertion === undefined ? {} : { lastFailedAssertion: this.#lastFailedAssertion }),
    };
  }

  targetRejectionFailure(error: AgenticTargetRejection): AgenticStepFailedError {
    const explanation = error.exhausted
      ? `The AI-directed interaction exhausted its browser target budget: ${error.tool} was rejected (${error.reason}) after ${AGENTIC_TARGET_REJECTION_LIMIT} recoverable rejections.`
      : `The AI-directed interaction was rejected by a browser target it could not resolve (${error.tool}: ${error.reason}).`;
    return new AgenticStepFailedError(explanation, this.#failureDetails());
  }
}

/**
 * Performs one lazy agentic fallback and lets its fresh wrapper classify the
 * resulting journal.
 *
 * A case resolves its executor only when this function is entered, preserving
 * pure cache-hit replay on machines without an installed provider. Each call
 * gets an independent controller and journal so a rejected interaction cannot
 * leak partial observations into a later retry or another plan step.
 */
async function executeAgentic(
  step: Extract<Step, { kind: 'ai' }>,
  context: DispatchContext,
  priorTrace: import('#ports/ai.js').SafeLegacyTraceRecord | undefined,
  fallbackFromReplay: boolean,
): Promise<DispatchOutcome> {
  // Pipeline polling and the provider must share the identical AbortSignal instance:
  // AI deadline classification compares signal references, not just timeout timing.
  const secretRefs = step.secrets?.map((grant) => grant.ref) ?? [];
  const executor = await context.resolveAiExecutor();
  const deadline = composeAiDeadline(context.signal, context.aiTimeoutMs);
  const pipeline = new AgenticRunPipeline(context, secretRefs, step, fallbackFromReplay, deadline.signal);
  const request = {
    instructionPrompt: step.instruction,
    allowedSecretRefs: secretRefs,
    allowedRunRefs: [...context.allowedRunRefs],
    trustedInstructionCoverage: context.instructionCoverageByStepId.get(step.id) ?? [],
    controller: pipeline,
    ...(priorTrace === undefined ? {} : { priorTrace }),
    signal: deadline.signal,
  };
  // A reference rejection escaping the adapter becomes the same final error
  // as an unresolved reference, using its tool and path.
  // Target rejections from this boundary become classified agentic failures
  // using the pipeline's own counters; deadline and provider failures keep their kinds.
  let result: Awaited<ReturnType<typeof executor.executeAgentic>>;
  try {
    result = await callAiExecutor(context, step.id, deadline, () => executor.executeAgentic(request));
  } catch (error) {
    if (error instanceof AgenticReferenceRejection) throw new AgenticReferenceInvalidError(error.tool, error.path);
    if (error instanceof AgenticTargetRejection) throw pipeline.targetRejectionFailure(error);
    throw error;
  }

  // Only a normal adapter return reaches finalization. A latched error,
  // timeout, or abort has already taken precedence.
  return pipeline.finalize(result.outcome);
}

/**
 * Executes an AI step through a pre-scan-first coverage trust boundary.
 *
 * The pre-scan is an integrity gate rather than a hint: an entry whose grants
 * no longer fit this case is never partially replayed and never handed back to
 * an AI provider. Completing that scan produces only a branded pre-scanned
 * trace. A separate policy stage proves coverage absence before narrowing safe
 * legacy provider context, or proves present coverage before narrowing a local
 * replay candidate. Present-invalid coverage fails before browser, AI, or
 * resolution policy. A covered-valid trace replays without resolving an AI
 * executor only when its navigate URLs are free of unreplaced braces.
 * Without resolution, cold-start and recoverable misses fail
 * with their case-scoped grounding classification and never downgrade an
 * integrity failure into an ordinary miss.
 */
async function executeAiStep(
  step: Extract<Step, { kind: 'ai' }>,
  context: DispatchContext,
  resolve: boolean,
): Promise<DispatchOutcome> {
  const entry = context.grounding.entries[step.id];
  const secretRefs = new Set(step.secrets?.map((grant) => grant.ref) ?? []);
  if (entry?.kind !== 'ai') {
    if (!resolve) {
      throw new GroundingUnresolvedError(
        'AI-directed replay has no usable trace because AI resolution is not permitted. Pass --resolve to permit resolution.',
        { stepId: step.id, reason: 'missing' },
      );
    }

    return executeAgentic(step, context, undefined, false);
  }

  const preScanned = preScanTraceForInstructionCoverage(
    entry.trace,
    { ...context, target: targetForStep(context, step), runState: runStateValues(context.runState), rejectCapturedRunLiterals: !Object.hasOwn(entry.trace, 'verificationCoverage') },
    secretRefs,
  );
  const classified = classifyPreScannedTraceCoverage({
    trace: preScanned,
    criteria: context.instructionCoverageByStepId.get(step.id) ?? [],
    runValues: { values: runStateValues(context.runState) },
  });
  if (!classified.success) {
    throw new IntegrityViolationError('The grounding trace contains invalid instruction coverage or verification proof.', {
      issues: classified.issues,
    });
  }
  // Check for unreplaced navigate braces after trust and coverage and before
  // the legacy branch. This recoverable miss replays no events and supplies no
  // prior trace, even for a legacy trace, so the provider cannot repeat the mistake.
  // Re-resolution follows the per-step grounding rules of
  // {@link AgenticRunPipeline.finalize}, so failure or interruption keeps the old entry.
  if (traceHasUnreplacedUrl(entry.trace)) {
    if (!resolve) {
      throw new GroundingUnresolvedError(
        'AI trace replay missed because AI resolution is not permitted. Pass --resolve to permit resolution.',
        { stepId: step.id, reason: 'recoverable-miss' },
      );
    }
    return executeAgentic(step, context, undefined, true);
  }
  if (classified.data.kind === 'legacy-cache-miss') {
    if (!resolve) {
      throw new GroundingUnresolvedError(
        'AI-directed replay has no covered trace because AI resolution is not permitted. Pass --resolve to permit resolution.',
        { stepId: step.id, reason: 'recoverable-miss' },
      );
    }
    return executeAgentic(step, context, classified.data.priorTrace, true);
  }
  try {
    const replayContext: CoveredTraceReplayContext = {
      clock: context.clock,
      resolveTimeoutMs: configForStep(context, step).resolveTimeoutMs,
      session: await sessionForStep(context, step),
      target: targetForStep(context, step),
      runState: runStateValues(context.runState),
      secrets: context.secrets,
      resolvedSecrets: context.resolvedSecrets,
      allowedRunRefs: context.allowedRunRefs,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    };
    if (await replayCoveredTraceWithoutAi(classified.data.trace, replayContext, secretRefs)) {
      return { kind: 'passed', via: 'trace-replay' };
    }
  } catch (error) {
    if (error instanceof IntegrityViolationError || error instanceof SecretUnresolvedError || error instanceof CaseAbort) {
      throw error;
    }
  }

  context.signal?.throwIfAborted();

  if (!resolve) {
    throw new GroundingUnresolvedError(
      'AI trace replay missed because AI resolution is not permitted. Pass --resolve to permit resolution.',
      { stepId: step.id, reason: 'recoverable-miss' },
    );
  }

  return executeAgentic(step, context, undefined, true);
}

/**
 * Binds a source-backed element intent for an action or capture step.
 *
 * An existing entry is confirmed only when `grounding.entries[step.id]` is a
 * v3 element entry whose `intentDigest` equals `computeIntentDigest(step)`.
 * Absence, another kind, or a digest mismatch means no entry for this step;
 * none invalidates the whole grounding document. For a confirmed entry,
 * await its locator's presence once with the remaining step budget, then
 * verify-bind against its fingerprint, repeating the verification until it
 * hits or the step deadline is spent. A hit on any attempt returns the
 * operation-ready element without AI and reports `grounding` provenance. A
 * missing entry with `--resolve` off throws `GroundingUnresolvedError` with
 * reason `missing`; a final verification that returns a miss, whatever its
 * reason, with `--resolve` off uses reason `recoverable-miss`. Both exit 4 and perform no
 * operation for this step.
 *
 * Repeating the verification is what lets a replay survive a page that is
 * still switching when the step starts: the stored entry describes the page
 * the step will act on, and a screen that is mid-transition can disagree with
 * it for a moment without the entry being stale. The repetition uses the same
 * bounded polling loop as the first-binding observations, so spacing, the
 * unconditional final attempt, and the abort check before every attempt
 * behave identically. The presence wait is not re-issued between attempts,
 * and the query handed to the port is the stored entry's own values on every
 * attempt. Whatever the miss reason was on an earlier attempt, only the last
 * attempt decides the outcome: it alone supplies the diagnostics of a
 * `recoverable-miss` and the reason that gates exclusion of drifting
 * neighbor names. A port exception from either call propagates unchanged
 * rather than being retried. An abort is also honored while waiting between
 * attempts; once it is observed, no further verification, re-resolution, AI
 * call, or operation happens. An abort that arrives while a verification is in
 * flight is not re-checked after a hit, because the port takes no signal.
 *
 * The sole waiting deadline is step start plus `resolveTimeoutMs`. Presence
 * waiting for the old locator, the repeated verification, and first-binding
 * stage 1 share it; none of them re-counts time, and the deadline only
 * decides whether another wait may start rather than capping real elapsed
 * time. With `--resolve` on, re-resolution after the last verify miss starts
 * from whatever time remains and does not inherit the repetition's "final
 * wait taken" state, because that loop's termination applies only to its own
 * attempts. Stage 1 therefore receives only the remaining time. Its first
 * snapshot is always taken, including at zero remaining time. A matching
 * observation ends polling immediately; otherwise another wait occurs only
 * while time remains. When a wait consumes the remaining budget, one more
 * snapshot is taken unconditionally and judged even if the real timer
 * overruns. When the repetition has already spent the deadline, stage 1 is
 * therefore a single observation.
 *
 * With `--resolve` on and no usable entry, first binding has four stages:
 *
 * 1. If the intent has a quote, poll `accessibilitySnapshot()` with waits of
 *    at most 100 ms and select the snapshot when
 *    `matchQuotedCandidates` returns exactly one candidate; provenance is
 *    `quoted-match`. Without a quote, compare `rawYaml` across consecutive
 *    valid snapshots, ignoring invalid snapshots between them. If no match
 *    ends polling, stage 2 uses the last valid snapshot. Classify
 *    `snapshot-invalid` as a CaseAbort (exit 3) without calling AI only when
 *    every observation in the loop is invalid, including the observation
 *    after the final wait.
 * 2. If stage 1 found no candidate, send at most one AI proposal request per
 *    step per run. Its context is `{ description, quote?, roleHint?, excerpt,
 *    accessibilityTree }`, where `excerpt` is re-extracted source-span text.
 *    Redact it with `redactJsonStrings`, then check immediately before send
 *    with `jsonContainsResolvedSecret`; a match aborts as the existing
 *    `secret-contaminated` CaseAbort (exit 3). The
 *    `ElementBindingProposalResponse` carries one `ElementBindingProposal`
 *    under `proposal`, discriminated by `outcome`: `none` throws
 *    `GroundingUnresolvedError` reason `no-candidate`, and `ambiguous` uses
 *    reason `ambiguous`. Never ask again. Provider failures and `aiTimeoutMs`
 *    timeouts retain the current AI error classification via `callAiExecutor`.
 *    The request and its response share the same `ElementBindingProposalResponse`
 *    wrapper, so the proposal is unwrapped once validation succeeds, before the
 *    local-matching checks below. It uses the same AI dispatch path, `ai-call` /
 *    `ai-result` events, and heal AI dispatch accounting as other AI steps.
 * 3. Verify locally against the selected stage-1 snapshot, or the original
 *    unredacted source snapshot for stage 2. Accept an AI proposal only when
 *    `matchQuotedCandidates(tree, { text: name, roleHint: role })` returns
 *    exactly one node. Build the locator from that node's observed `{ role,
 *    name }`, never the proposal strings; stage 1 also uses observed values.
 *    Continue only if `computeAccessibilityFingerprint` returns `ok` and its
 *    role matches `roleHint` when supplied. Zero or multiple proposal matches,
 *    `no-match`, `ambiguous-match`, and a role mismatch become
 *    `proposal-rejected`; `snapshot-invalid` and `secret-contaminated` retain
 *    their existing classifications.
 * 4. Immediately before the operation, verify-bind again using the stage-3
 *    fingerprint. A miss is `candidate-changed`; a hit permits the operation.
 *
 * Stage 3 yields a `candidate` BindingState; only a successful operation may
 * advance it to `acted`. Promotion to `confirmed` has two triggers: every
 * step listing the action in `confirms` passes with a valid basis, or the
 * case completes with every step passed. Both triggers share entry assembly
 * so replay receives the same locator, fingerprint, intent digest, and
 * persisted provenance regardless of the trigger. Case-end write-back runs
 * once under the existing write-back and secret checks. It replaces only
 * confirmed step entries, preserving all other loaded entries, including stale digests,
 * unknown IDs, and entries for non-action steps. Never operate without a
 * candidate (except a verified confirmed-entry hit), persist an `acted`-only
 * binding from a case that does not complete, or retry an operation after its
 * failure in the same run; discard that binding and fail the step. A later failure never deletes a confirmed
 * entry that hit. An unconfirmed replacement after verify miss leaves the
 * old entry untouched.
 *
 * For `fill-secret`, `executeAction` checks sink origin and resolves the
 * secret before calling this function for all binding stages, then fills.
 * A denied sink or unresolved secret takes no snapshot and makes no AI call.
 *
 */
/** Builds the redacted stage-2 proposal context before the pre-send secret check. */
export function buildRedactedAiProposalContext(
  value: { description: string; quote?: string; roleHint?: string; excerpt: string; accessibilityTree: unknown },
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
  runState: ReadonlyMap<RunVariableName, string>,
  redactor: typeof redactJsonStrings = redactJsonStrings,
): unknown {
  const redacted = redactor(value, resolvedSecrets, runState);
  // Contaminated grounding reports a reason, never the resolved secret.
  if (jsonContainsResolvedSecret(redacted, resolvedSecrets)) throw groundingAbort('secret-contaminated');
  return redacted;
}

/** Keeps binding proposals grounded in accessible evidence without inventing names. */
const BINDING_PROPOSAL_BASE_INSTRUCTION = 'Identify the exact accessible element matching the supplied description, quote, and role hint in the accessibility tree. If that element has no accessible name, return its role with an empty name (""). Return one ElementBindingProposal outcome. Put it under the "proposal" key.';
/**
 * Preserves unchanged test intent when a repair replay encounters a renamed label.
 */
const LABEL_DRIFT_SENTENCE = ' This replay repairs a test after the application UI changed, so the visible label of the element may have been renamed. If exactly one element in the accessibility tree fulfils the described intent, return that element even when its name differs from the words in the description. Return the outcome "none" when no element fulfils the intent, and "ambiguous" when more than one does.';

/** Preserves the AI's original answer when observed candidate names are normalized. */
export function buildProposalDiagnostics(
  proposal: Extract<ElementBindingProposal, { outcome: 'found' }>,
  matches?: ReturnType<typeof matchQuotedCandidates>,
): Pick<ConstructorParameters<typeof GroundingUnresolvedError>[1], 'proposalOutcome' | 'proposalRole' | 'proposalName' | 'rejection' | 'proposalMatchCount'> {
  return {
    proposalOutcome: 'found',
    proposalRole: proposal.role,
    proposalName: proposal.name,
    ...(matches === undefined ? {} : Array.isArray(matches)
      ? { rejection: 'not-unique' as const, proposalMatchCount: matches.length }
      : { rejection: 'snapshot-invalid' as const }),
  };
}

/** Uses the observed roles to distinguish name collisions from a missing role constraint. */
function suggestedFixForMatches(matches: readonly { role: string }[]): NonNullable<ConstructorParameters<typeof GroundingUnresolvedError>[1]['suggestedFix']> {
  if (matches.length < 2) return 'check-page-state';
  return new Set(matches.map(({ role }) => role)).size === 1 ? 'make-target-unique' : 'specify-element-kind';
}

async function groundedTarget(
  context: DispatchContext,
  step: ElementBindingStep,
  intent: ElementIntent,
): Promise<BoundElement> {
  const session = await sessionForStep(context, step);
  const deadlineMs = context.stepStartedMs + configForStep(context, step).resolveTimeoutMs;
  const entry = context.grounding.entries[step.id];
  const operation = step.kind === 'capture' ? 'capture' : step.action;
  if (operation === 'navigate') throw new IntegrityViolationError('Navigation cannot bind an element intent.');
  const intentDigest = computeIntentDigest({ stepKind: step.kind, operation, intent });
  const stored = entry?.kind === 'element' && entry.intentDigest === intentDigest ? entry : undefined;
  // Stored components and exclusions reach verify even when resolve is
  // disabled: that permission controls re-resolution, not existing matching
  // rules. A hit retains the stored fingerprint, components, and exclusions
  // in BindingState for persistence, while its live handle uses current full
  // evidence. No hit refreshes an entry or backfills missing components.
  // The reason of the last verify attempt survives to the re-resolution merge
  // below; an earlier attempt's reason, taken mid-transition, must not choose
  // new exclusions, and diagnostics from the replacement observation must not
  // either.
  let storedMissReason: string | undefined;
  if (stored !== undefined) {
    await session.awaitElementPresence(stored.locator, Math.max(0, deadlineMs - context.clock.monotonicMs()));
    const query = { mode: 'verify' as const, fingerprint: stored.fingerprint, ...(stored.components === undefined ? {} : { components: stored.components }), ...(stored.ignoredNames === undefined ? {} : { ignoredNames: stored.ignoredNames }) };
    const verified = await pollUntilDeadline(context, deadlineMs, async () => {
      const attempt = await session.resolveGrounded(stored.locator, query);
      // Use type assertion because TypeScript cannot narrow the union across the conditional
      return attempt.kind === 'hit' ? { done: true, value: attempt as GroundedResolution } : { done: false, last: attempt as GroundedResolution };
    }) as GroundedResolution;
    if (verified.kind === 'hit') {
      context.bindingStates.set(step.id, { stage: 'acted', locator: stored.locator, fingerprint: stored.fingerprint, storedEntry: stored, ...(stored.components === undefined ? {} : { components: stored.components }), ...(stored.ignoredNames === undefined ? {} : { ignoredNames: stored.ignoredNames }), provenance: 'grounding' });
      context.resolvedVias.set(step.id, 'grounding');
      return verified.element;
    }
    storedMissReason = verified.reason;
    // Only the final verification supplies the failure diagnostics; earlier
    // misses contribute no evidence to this result. This stop point owns diagnostic combinations: only a known fingerprint
    // difference justifies difference evidence. Closed slot identities explain
    // the miss without disclosing current screen text.
    if (!context.resolve) {
      const difference = verified.reason === 'fingerprint-mismatch' ? verified.difference : undefined;
      throw new GroundingUnresolvedError(unresolvedMessage(verified.reason, difference), {
        stepId: step.id, reason: 'recoverable-miss', verification: verified.reason,
        ...(difference === undefined ? {} : { difference }),
        ...(difference !== 'neighbor-names' || verified.changedNames === undefined ? {} : { changedNames: NeighborNameSlots.parse(verified.changedNames) }),
      });
    }
  } else if (!context.resolve) {
    throw new GroundingUnresolvedError(unresolvedMessage('missing'), { stepId: step.id, reason: 'missing' });
  }

  const quoteStartedMs = context.clock.monotonicMs();
  let lastValidCapture: AccessibilityCapture | undefined;
  let quotedCandidate: { role: string; name: string } | undefined;
  let previousRawYaml: string | undefined;
  const result = await pollUntilDeadline(context, deadlineMs, async () => {
    context.signal?.throwIfAborted();
    const capture = await session.accessibilitySnapshot();
    if (!isSnapshotInvalid(capture.tree)) {
      lastValidCapture = capture;
      if (intent.quote !== undefined) {
        const matches = matchQuotedCandidates(capture.tree as AccessibilityNode, { text: intent.quote.text, ...(intent.roleHint === undefined ? {} : { roleHint: intent.roleHint }) });
        if (Array.isArray(matches) && matches.length === 1) { quotedCandidate = matches[0]; return { done: true, value: { capture, quotedCandidate: matches[0] } }; }
      } else if (previousRawYaml === capture.rawYaml) {
        return { done: true, value: { capture, quotedCandidate: undefined } };
      }
      previousRawYaml = capture.rawYaml;
    }
    return { done: false, last: { capture, quotedCandidate } };
  });
  // A matching observation records a valid capture before completing, so this
  // all-invalid path receives the last non-matching observation's raw capture.
  // An unusable snapshot retains observed evidence without widening the reason vocabulary.
  if (lastValidCapture === undefined) throw groundingClassificationAbort('snapshot-invalid', result.capture.tree ?? null);
  const quoteWaitMs = Math.max(0, Math.round(context.clock.monotonicMs() - quoteStartedMs));
  let candidate = quotedCandidate;
  let provenance: 'quoted-match' | 'ai-proposed' = 'quoted-match';
  let aiProposalMs: number | undefined;
  let proposal: Extract<ElementBindingProposal, { outcome: 'found' }> | undefined;
  if (candidate === undefined) {
    const excerpt = extractSpan(context.normalizedTestMd, intent.sourceSpan);
    if (excerpt === undefined) throw new IntegrityViolationError('The validated element intent source span could not be re-extracted.');
    const proposalContext = buildRedactedAiProposalContext({ description: intent.description, ...(intent.quote === undefined ? {} : { quote: intent.quote.text }), ...(intent.roleHint === undefined ? {} : { roleHint: intent.roleHint }), excerpt, accessibilityTree: lastValidCapture.tree }, context.resolvedSecrets, runStateValues(context.runState));
    // Proposal context is checked before provider use; the report carries only the closed reason.
    if (jsonContainsResolvedSecret(proposalContext, context.resolvedSecrets)) throw groundingAbort('secret-contaminated');
    const executor = await context.resolveAiExecutor();
    const aiDeadline = composeAiDeadline(context.signal, context.aiTimeoutMs);
    // Repair replays can encounter a renamed label without a change in intent.
    // Quoted intents are excluded because a quote is the author's exact wording;
    // this exclusion introduces no additional exact-match enforcement.
    // LABEL_DRIFT_SENTENCE belongs only to this binding proposal, never plan
    // generation, stage-2 regeneration, or AI-step execution. It and
    // BINDING_PROPOSAL_BASE_INSTRUCTION lie outside the fingerprinted
    // plan-producer bundle, so changes to these strings keep existing plans fresh.
    const request = { prompt: buildGeneratorTask(BINDING_PROPOSAL_BASE_INSTRUCTION + (context.labelDriftHint && intent.quote === undefined ? LABEL_DRIFT_SENTENCE : '')), responseSchema: typedJsonSchema(ElementBindingProposalResponse), context: proposalContext as JsonValueT, signal: aiDeadline.signal };
    const result = await callAiExecutor(context, step.id, aiDeadline, () => executor.execute(request), (durationMs) => { aiProposalMs = durationMs; });
    // Reuse the binding observation so the advice reflects the page that
    // led to the failure.
    if (result.data.proposal.outcome !== 'found') {
      let suggestedFix: ReturnType<typeof suggestedFixForMatches> | undefined;
      try {
        const matches = intent.quote === undefined ? [] : matchQuotedCandidates(lastValidCapture.tree as AccessibilityNode, { text: intent.quote.text, ...(intent.roleHint === undefined ? {} : { roleHint: intent.roleHint }) });
        if (Array.isArray(matches)) suggestedFix = suggestedFixForMatches(matches);
      } catch {
        // Keep the original binding failure authoritative.
      }
      throw new GroundingUnresolvedError('No unique element binding proposal was returned.', {
        stepId: step.id,
        reason: result.data.proposal.outcome === 'none' ? 'no-candidate' : 'ambiguous',
        proposalOutcome: result.data.proposal.outcome,
        ...(suggestedFix === undefined ? {} : { suggestedFix }),
      });
    }
    proposal = result.data.proposal;
    const matches = matchQuotedCandidates(lastValidCapture.tree as AccessibilityNode, { text: proposal.name, roleHint: proposal.role });
    // Reuse the proposal re-match as evidence so the advice describes the
    // observation that rejected it.
    // Elements of a kind the prompt did not ask for should never prompt advice to make them distinct.
    if (!Array.isArray(matches) || matches.length !== 1) throw new GroundingUnresolvedError('The proposed element was not uniquely present in the selected snapshot.', {
      stepId: step.id,
      reason: 'proposal-rejected',
      ...buildProposalDiagnostics(proposal, matches),
      ...(Array.isArray(matches) ? {
        suggestedFix: matches.length >= 2 && intent.roleHint !== undefined && proposal.role !== intent.roleHint
          ? 'check-page-state'
          : suggestedFixForMatches(matches),
      } : {}),
    });
    candidate = matches[0];
    provenance = 'ai-proposed';
  }
  const locator: AccessibilityElementRef = { strategy: 'accessibility', role: candidate!.role, name: candidate!.name };
  const fingerprint = computeAccessibilityFingerprint(lastValidCapture.tree, locator, context.resolvedSecrets.values());
  // Classification failures preserve the observation for redacted evidence capture.
  if (fingerprint.kind === 'snapshot-invalid' || fingerprint.kind === 'secret-contaminated') throw groundingClassificationAbort(fingerprint.kind, lastValidCapture.tree);
  // An unavailable fingerprint takes precedence because role agreement alone
  // cannot establish that the candidate is safe to use.
  if (fingerprint.kind !== 'ok' || (intent.roleHint !== undefined && locator.role !== intent.roleHint)) throw new GroundingUnresolvedError('The selected element could not be verified locally.', {
    stepId: step.id,
    reason: 'proposal-rejected',
    ...(fingerprint.kind !== 'ok' ? { rejection: 'fingerprint-unavailable' } : { rejection: 'role-mismatch', suggestedFix: 'check-page-state' }),
    ...(proposal === undefined ? {} : buildProposalDiagnostics(proposal)),
  });
  // Only the replacement observation justifies new exclusions: an earlier
  // transient mismatch must not weaken evidence that is stable at rebinding.
  // Changed identity, structure, or absent component evidence starts strict.
  let ignoredNames: FingerprintNameSlot[] | undefined;
  let addedIgnoredNames: FingerprintNameSlot[] = [];
  if (context.resolve && stored !== undefined && storedMissReason === 'fingerprint-mismatch'
    && stored.locator.role === locator.role && normalizeName(stored.locator.name) === normalizeName(locator.name)
    && stored.components !== undefined && stored.components.structure === fingerprint.components.structure) {
    const storedComponents = stored.components;
    const slots: FingerprintNameSlot[] = ['parent', 'siblingBefore', 'siblingAfter'];
    const retained: readonly FingerprintNameSlot[] = stored.ignoredNames ?? [];
    const union = slots.filter(slot => retained.includes(slot) || storedComponents[`${slot}Name`] !== fingerprint.components[`${slot}Name`]);
    if (union.length > 0) ignoredNames = union;
    addedIgnoredNames = union.filter(slot => !retained.includes(slot));
  }
  context.bindingStates.set(step.id, { stage: 'candidate', locator, fingerprint: fingerprint.fingerprint, components: fingerprint.components, ...(ignoredNames === undefined ? {} : { ignoredNames }), addedIgnoredNames, provenance, quoteWaitMs, ...(aiProposalMs === undefined ? {} : { aiProposalMs }) });
  const verified = await session.resolveGrounded(locator, { mode: 'verify', fingerprint: fingerprint.fingerprint });
  // Keep verification as the guidance evidence here. A changed candidate
  // says what happened before the action without establishing a prompt fix.
  if (verified.kind === 'miss') throw new GroundingUnresolvedError('The selected element changed before the operation.', { stepId: step.id, reason: 'candidate-changed', verification: verified.reason, ...(proposal === undefined ? {} : buildProposalDiagnostics(proposal)) });
  context.resolvedVias.set(step.id, provenance);
  return verified.element;
}

/**
 * Supplies abort diagnostics when resolution is allowed: the local
 * classification path uses it before AI confirmation, and a failed verify
 * bind uses it after confirmation. With resolution disabled, element
 * grounding misses use `unresolvedMessage` to describe stored evidence.
 * Ambiguous, invalid, and secret-contaminated evidence can share wording
 * across both policies; fingerprint changes and missing elements need
 * distinct wording before resolution because no AI candidate was confirmed.
 * The `fingerprint-mismatch` reason reaches this function only from the
 * post-confirmation verify miss in `groundingAbort`, never from
 * `groundingClassificationAbort`.
 */
function groundingAbortMessage(reason: GroundingMissReason): string {
  switch (reason) {
    case 'fingerprint-mismatch':
      return 'The supplied locator changed shape after AI confirmation and cannot be safely bound.';
    case 'element-not-found':
      return 'The supplied locator has no matching element in the current accessibility evidence.';
    case 'ambiguous-match':
      return 'The supplied locator matches more than one element in the current accessibility evidence. Add a distinguishing aria-label (or other accessible-name difference) to one of the matching elements so the locator can identify a single element.';
    case 'snapshot-invalid':
      return 'The current accessibility evidence could not be parsed and cannot be trusted for this locator. Retry the run; if this persists, the page structure may use a form this parser does not recognize.';
    case 'secret-contaminated':
      return 'The supplied locator\'s accessibility evidence contains a resolved secret value and cannot be fingerprinted or cached. Add an aria-label that does not echo the secret value to the affected element.';
  }
}

/**
 * Describes fail-closed element grounding when resolution is disabled.
 * A stored entry that no longer verifies needs a diagnostic about stale
 * evidence; an absent entry needs a different diagnostic because no prior
 * evidence can be retried. Fingerprint changes and missing elements therefore
 * differ from the resolution-enabled abort wording, while ambiguous, invalid,
 * and secret-contaminated evidence can reuse those explanations.
 */
function unresolvedMessage(reason: 'missing' | GroundingMissReason, difference?: 'neighbor-names' | 'structure'): string {
  switch (reason) {
    case 'missing':
      return 'No grounding is stored for this locator.';
    case 'fingerprint-mismatch':
      if (difference === 'neighbor-names') return 'The element was found, but the text next to it differs from the stored grounding.';
      if (difference === 'structure') return 'The element was found, but the elements around it differ from the stored grounding.';
      return 'The stored grounding for this locator no longer matches the current page.';
    case 'element-not-found':
      return 'The stored grounding for this locator has no matching element on the current page.';
    case 'ambiguous-match':
    case 'snapshot-invalid':
    case 'secret-contaminated':
      return groundingAbortMessage(reason);
  }
}

function groundingAbort(reason: 'secret-contaminated' | 'snapshot-invalid'): CaseAbort {
  // Only these grounding reasons become case aborts, keeping the report's reason set finite.
  const abortReason: CaseAbortReason = reason === 'secret-contaminated'
    ? 'grounding-secret-contaminated' : 'grounding-snapshot-invalid';
  return new CaseAbort(groundingAbortMessage(reason), abortReason);
}

/**
 * Builds the classification counterpart to `groundingAbort` with the same
 * message while retaining the snapshot being classified, so its failing
 * report shows the exact evidence that caused the abort.
 */
function groundingClassificationAbort(
  reason: 'secret-contaminated' | 'snapshot-invalid',
  accessibilityTree: JsonValueT,
): GroundingClassificationAbort {
  // The narrowed reason travels with the snapshot to the case catch boundary.
  const abortReason: CaseAbortReason = reason === 'secret-contaminated'
    ? 'grounding-secret-contaminated' : 'grounding-snapshot-invalid';
  return new GroundingClassificationAbort(groundingAbortMessage(reason), abortReason, accessibilityTree);
}

/**
 * Materializes and performs one deterministic action through the live session.
 *
 * Element actions resolve trusted grounding immediately before browser use.
 * A `fill-secret` applies its sink-origin gate before resolving its value,
 * then retains that value for later diagnostic redaction before grounding can
 * reject a descriptor contaminated by the secret. This keeps plans and
 * grounding reference-only while preserving the values required to sanitize a
 * subsequent failure.
 *
 * The per-action lookup reads the IR recovery table at the grounding decision
 * boundary. Individual switch cases retain their field-specific narrowing,
 * while the table remains the single authority on which variants consume
 * element grounding.
 */
async function executeAction(step: Step, context: DispatchContext): Promise<DispatchOutcome> {
  if (step.kind !== 'action') {
    throw new Error('The action dispatcher received a non-action step.');
  }

  let action: MaterializedAction;
  switch (step.action) {
    case 'click':
      if (ACTION_GROUNDING_MODE[step.action] !== 'element-reground') throw new Error('A click action must consume element grounding.');
      action = { type: 'click', target: await groundedTarget(context, step, step.intent) };
      break;
    case 'navigate':
      action = { type: 'navigate', url: step.url };
      break;
    case 'press':
      if (ACTION_GROUNDING_MODE[step.action] !== 'element-reground') throw new Error('A press action must consume element grounding.');
      action = {
        type: 'press',
        target: await groundedTarget(context, step, step.intent),
        key: step.key,
      };
      break;
    case 'fill':
      if (ACTION_GROUNDING_MODE[step.action] !== 'element-reground') throw new Error('A fill action must consume element grounding.');
      if ([...context.resolvedSecrets.values()].some((values) => values.has(step.value))) {
        throw new IntegrityViolationError('A plan fill contains a materialized secret value.');
      }
      action = {
        type: 'fill',
        target: await groundedTarget(context, step, step.intent),
        value: step.value,
      };
      break;
    case 'fill-secret': {
      const policy = await assertAllowedSecretSinkOrigin({
        session: await sessionForStep(context, step),
        target: targetForStep(context, step),
        secrets: context.secrets,
        resolvedSecrets: context.resolvedSecrets,
      }, step.secretRef);
      const value = context.secrets.resolve(step.secretRef);
      if (value === undefined) {
        throw new SecretUnresolvedError('The referenced secret is unavailable.', { secretRef: step.secretRef });
      }

      recordResolvedSecret(context.resolvedSecrets, step.secretRef, value);
      if (ACTION_GROUNDING_MODE[step.action] !== 'element-reground') throw new Error('A secret fill action must consume element grounding.');
      const target = await groundedTarget(context, step, step.intent);
      action = { type: 'fill-secret', target, value, policy };
      break;
    }
  }

  await performMaterializedAction(action, await sessionForStep(context, step));
  const binding = context.bindingStates.get(step.id);
  if (binding !== undefined) context.bindingStates.set(step.id, { ...binding, stage: binding.provenance === 'grounding' ? 'confirmed' : 'acted' });
  return { kind: 'passed' };
}

/**
 * Polls accessibility snapshots every 100 ms until the shared deadline for
 * an element-visible assertion, without grounding or AI in either resolve mode.
 * Each observation matches `step.intent.quote.text` and its optional roleHint
 * with `matchQuotedCandidates`. One or more matches pass. On deadline, return
 * the existing assertion failure (exit 1): expected uses the quote text and
 * appends the role when hinted; actual comes from the last observation as
 * `matched <n>` for zero matches or another count mismatch, or
 * `snapshot-invalid` for an invalid snapshot. Invalid snapshots are retryable.
 * A passed outcome must set `confirmationBasisValid` true for exactly one match and false for multiple matches.
 *
 */
async function evaluateElementVisibleAssert(
  step: Extract<Step, { kind: 'assert'; check: 'element-visible' }>,
  context: DispatchContext,
  deadline: number,
): Promise<DispatchOutcome> {
  const session = await sessionForStep(context, step);
  const quote = step.intent.quote;
  const expected = step.intent.roleHint === undefined
    ? `Element "${quote.text}" is visible.`
    : `Element ${step.intent.roleHint} "${quote.text}" is visible.`;
  return pollUntilDeadline(context, deadline, async (): Promise<{ done: true; value: DispatchOutcome } | { done: false; last: DispatchOutcome }> => {
    context.signal?.throwIfAborted();
    const capture = await session.accessibilitySnapshot();
    const matches = matchQuotedCandidates(capture.tree as AccessibilityNode, { text: quote.text, ...(step.intent.roleHint === undefined ? {} : { roleHint: step.intent.roleHint }) });
    if (Array.isArray(matches) && matches.length > 0) return { done: true, value: { kind: 'passed', confirmationBasisValid: matches.length === 1 } };
    const actual = Array.isArray(matches) ? `matched ${matches.length}` : 'snapshot-invalid';
    return { done: false, last: { kind: 'assertion-failed', expected, actual } };
  });
}

/**
 * Polls accessibility snapshots every 100 ms until the shared deadline for
 * a text-equals assertion, without grounding or AI in either resolve mode.
 * Match `step.intent.quote.text` and its optional roleHint using
 * `matchQuotedCandidates`; exactly one candidate can pass. Compute-bind its
 * `{role,name}` with `session.resolveGrounded(ref, { mode: 'compute',
 * resolvedSecrets: context.resolvedSecrets.values() })`, then require
 * `session.captureValue(bound, 'text')` to equal the run-expanded `step.text`
 * byte for byte, without normalization. A compute-bind miss or
 * `BoundElementRejectedError` from capture is `binding-lost` and retryable;
 * all other exceptions propagate as case errors. Two or more matches are
 * retryable `ambiguous`; an invalid snapshot is retryable `snapshot-invalid`.
 * On deadline return the existing assertion failure (exit 1): expected uses
 * the quote text and appends the role when hinted; actual is the last sample's
 * `matched 0`, `snapshot-invalid`, `binding-lost`, `ambiguous`, or the
 * mismatching `innerText` from the single bound candidate.
 *
 */
async function evaluateTextEqualsAssert(
  step: Extract<Step, { kind: 'assert'; check: 'text-equals' }>,
  context: DispatchContext,
  deadline: number,
): Promise<DispatchOutcome> {
  const session = await sessionForStep(context, step);
  const quote = step.intent.quote;
  const expected = step.intent.roleHint === undefined
    ? `Element "${quote.text}" has text "${step.text}".`
    : `Element ${step.intent.roleHint} "${quote.text}" has text "${step.text}".`;
  return pollUntilDeadline(context, deadline, async (): Promise<{ done: true; value: DispatchOutcome } | { done: false; last: DispatchOutcome }> => {
    context.signal?.throwIfAborted();
    const capture = await session.accessibilitySnapshot();
    const matches = matchQuotedCandidates(capture.tree as AccessibilityNode, { text: quote.text, ...(step.intent.roleHint === undefined ? {} : { roleHint: step.intent.roleHint }) });
    let actual: string;
    if (!Array.isArray(matches)) actual = 'snapshot-invalid';
    else if (matches.length > 1) actual = 'ambiguous';
    else if (matches.length === 0) actual = 'matched 0';
    else {
      const bound = await session.resolveGrounded({ strategy: 'accessibility', role: matches[0]!.role, name: matches[0]!.name }, { mode: 'compute', resolvedSecrets: context.resolvedSecrets.values() });
      if (bound.kind === 'miss') actual = 'binding-lost';
      else {
        try {
          actual = await session.captureValue(bound.element, 'text');
          if (actual === step.text) return { done: true, value: { kind: 'passed' } };
        } catch (error) {
          if (!(error instanceof BoundElementRejectedError)) throw error;
          actual = 'binding-lost';
        }
      }
    }
    return { done: false, last: { kind: 'assertion-failed', expected, actual } };
  });
}

/**
 * Polls accessibility snapshots every 100 ms until the shared deadline for
 * an element-count assertion, without grounding or AI in either resolve mode.
 * Each observation matches `step.intent.quote.text` and its optional roleHint
 * with `matchQuotedCandidates`. Pass when the match count equals `step.count`,
 * including zero. On deadline return the existing assertion failure (exit 1):
 * expected uses the quote text and appends the role when hinted; actual from
 * the last sample is `matched <n>` for a count mismatch or
 * `snapshot-invalid` for an invalid snapshot. Invalid snapshots are retryable.
 *
 */
async function evaluateElementCountAssert(
  step: Extract<Step, { kind: 'assert'; check: 'element-count' }>,
  context: DispatchContext,
  deadline: number,
): Promise<DispatchOutcome> {
  const session = await sessionForStep(context, step);
  const quote = step.intent.quote;
  const expected = step.intent.roleHint === undefined
    ? `Element "${quote.text}" has count ${step.count}.`
    : `Element ${step.intent.roleHint} "${quote.text}" has count ${step.count}.`;
  return pollUntilDeadline(context, deadline, async (): Promise<{ done: true; value: DispatchOutcome } | { done: false; last: DispatchOutcome }> => {
    context.signal?.throwIfAborted();
    const capture = await session.accessibilitySnapshot();
    const matches = matchQuotedCandidates(capture.tree as AccessibilityNode, { text: quote.text, ...(step.intent.roleHint === undefined ? {} : { roleHint: step.intent.roleHint }) });
    if (Array.isArray(matches) && matches.length === step.count) return { done: true, value: { kind: 'passed' } };
    const actual = Array.isArray(matches) ? `matched ${matches.length}` : 'snapshot-invalid';
    return { done: false, last: { kind: 'assertion-failed', expected, actual } };
  });
}

/**
 * Executes one deterministic assertion and preserves its materialized
 * expectation when the browser reports a mismatch.
 *
 * The expected description is created from the browser-facing check rather
 * than the authored plan step, so a failure explains the value the browser
 * actually evaluated after run-value materialization.
 *
 * Element assertions delegate to their own snapshot polling loops. Text
 * visibility and URL matching retain the browser check and shared loop.
 */
async function pollAssert(step: Step, context: DispatchContext, deadline: number): Promise<DispatchOutcome> {
  if (step.kind !== 'assert') {
    throw new Error('The assertion dispatcher received a non-assertion step.');
  }

  switch (step.check) {
    case 'element-visible':
      return evaluateElementVisibleAssert(step, context, deadline);
    case 'text-equals':
      return evaluateTextEqualsAssert(step, context, deadline);
    case 'element-count':
      return evaluateElementCountAssert(step, context, deadline);
    case 'text-visible':
    case 'url-matches': {
      const session = await sessionForStep(context, step);
      const check: AssertCheck = step.check === 'text-visible'
        ? { check: 'text-visible', text: step.text }
        : { check: 'url-matches', pattern: step.pattern };
      return pollUntilDeadline(context, deadline, async () => {
        context.signal?.throwIfAborted();
        const outcome = await session.evaluateAssert(check);
        if (outcome.passed) return { done: true, value: { kind: 'passed' } as DispatchOutcome };
        const expected = expectedForAssert(check);
        const mismatch: DispatchOutcome = { kind: 'assertion-failed', expected, actual: outcome.message };
        return { done: false, last: mismatch };
      });
    }
  }
}

/**
 * Describes the browser check that a failed assertion expected to hold.
 *
 * Each assertion variant has a deliberately fixed English sentence so report
 * consumers receive stable, actionable evidence without reconstructing a
 * check from its internal discriminant and locator structure.
 */
function expectedForAssert(check: AssertCheck): string {
  switch (check.check) {
    case 'text-visible':
      return `Text "${check.text}" is visible.`;
    case 'element-visible':
      return `Element ${check.target.ref.role} "${check.target.ref.name}" is visible.`;
    case 'text-equals':
      return `Element ${check.target.ref.role} "${check.target.ref.name}" has text "${check.text}".`;
    case 'url-matches':
      return `URL matches "${check.pattern}".`;
    case 'element-count':
      return `Element ${check.target.role} "${check.target.name}" has count ${check.count}.`;
  }
}

/**
 * Captures an allowed run value for later materialization in the same case.
 *
 * Captures use the text mode deliberately: this state becomes both a trusted
 * input to later plan steps and a redaction candidate for diagnostics, so it
 * is recorded only after grounding identifies the intended live element.
 */
async function executeCapture(step: Step, context: DispatchContext): Promise<DispatchOutcome> {
  if (step.kind !== 'capture') {
    throw new Error('The capture dispatcher received a non-capture step.');
  }

  const target = await groundedTarget(context, step, step.intent);
  const value = await (await sessionForStep(context, step)).captureValue(target, 'text');
  context.runState.set(step.variable, { value, stepId: step.id, target: step.target });
  const binding = context.bindingStates.get(step.id);
  if (binding !== undefined) context.bindingStates.set(step.id, { ...binding, stage: binding.provenance === 'grounding' ? 'confirmed' : 'acted' });
  return { kind: 'passed' };
}

/**
 * Captures and persists a screenshot for a failed live browser step.
 *
 * This helper runs only after the failure coordinator has established that
 * the step's raw text evidence contains no resolved secret. Keeping the
 * screenshot decision there makes the security guard auditable in one place,
 * while this helper owns the independent best-effort browser and storage
 * boundary. Ordinary diagnostic failures, such as a browser crash or disk
 * error, leave the diagnosed failure authoritative and degrade to omitted
 * screenshot evidence. A containment-derived `IntegrityViolationError` is the
 * narrow exception: it is a correctness and safety signal rather than a
 * diagnostic-quality concern, so it takes precedence.
 * Layout has already established the destination's containment.
 */
async function captureScreenshotEvidence(
  session: BrowserSession,
  storage: StorageAdapter,
  evidenceDir: string,
  stepId: Step['id'],
): Promise<Pick<FailureDetail, 'screenshot'>> {
  try {
    const path = joinPath(evidenceDir, `${stepId}.png`);
    await storage.writeBinary(path, await session.screenshot());
    return { screenshot: path };
  } catch (error) {
    if (error instanceof IntegrityViolationError) throw error;
    return {};
  }
}

/**
 * Captures redacted accessibility evidence for a failed live browser step.
 *
 * Accessibility capture supports separate detection and persistence decisions.
 * `accessibilityCaptureContainsResolvedSecret` uses all three capture channels
 * to decide whether a screenshot is unsafe to retain, while `Observed` keeps
 * only the redacted parsed tree. Redaction must precede serialization because
 * JSON escaping can hide a raw value from string-based replacement. Snapshot
 * acquisition must fail closed after any case secret resolves: an
 * uninspectable page can still display a value filled by an earlier step. Once
 * a capture exists, detector failure is likewise unsafe and returns a true
 * signal: a throwing getter or other malformed evidence must not turn
 * uncertain secret presence into permission to capture a screenshot.
 * Rendering is separately best-effort and retains the already-established
 * signal.
 *
 * When supplied, a preset tree is redacted into `observed.accessibilitySnapshot`
 * instead of the freshly captured tree. The fresh capture is still always
 * taken and exclusively drives the three-channel secret detector, so it alone
 * controls screenshot retention. If that re-capture throws, this boundary
 * remains fail-closed and returns no observed evidence even when a preset tree
 * exists; preset evidence must not weaken the safety-relevant capture check.
 */
async function captureObservedEvidence(
  session: BrowserSession,
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
  runState: ReadonlyMap<RunVariableName, string>,
  presetAccessibilityTree?: JsonValueT,
): Promise<{ readonly observed?: Observed; readonly captureContainsResolvedSecret: boolean }> {
  let capture: AccessibilityCapture;
  try {
    capture = await session.accessibilitySnapshot();
  } catch (error) {
    if (error instanceof IntegrityViolationError) throw error;
    // An uninspectable page cannot authorize a screenshot once this case knows a secret exists.
    return { captureContainsResolvedSecret: resolvedSecrets.size > 0 };
  }

  let captureContainsResolvedSecret: boolean;
  try {
    captureContainsResolvedSecret = accessibilityCaptureContainsResolvedSecret(capture, resolvedSecrets);
  } catch {
    return { captureContainsResolvedSecret: true };
  }

  try {
    return {
      captureContainsResolvedSecret,
      observed: {
        note: OBSERVED_NOTE,
        accessibilitySnapshot: JSON.stringify(redactJsonStrings(presetAccessibilityTree ?? capture.tree, resolvedSecrets, runState)),
      },
    };
  } catch {
    return { captureContainsResolvedSecret };
  }
}

/**
 * Decides whether one accessibility capture contains a resolved secret before
 * a screenshot may be retained.
 *
 * @remarks
 * The detector combines raw renderer output, the identity-bearing tree, and
 * decoded discarded scalars. It reuses the established string and JSON
 * traversal rules instead of an exact-only tree comparator. Those rules
 * protect longer substrings and short exact values. An invalid
 * tree with a resolved secret is unsafe independently of the other channels:
 * failed identity parsing cannot establish that the page is safe to capture.
 *
 * Canvas/image/CSS-rendered pixel content and the scan-vs-screenshot timing
 * gap remain undetectable.
 */
function accessibilityCaptureContainsResolvedSecret(
  capture: AccessibilityCapture,
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (isSnapshotInvalid(capture.tree) && resolvedSecrets.size > 0) {
    return true;
  }

  return containsResolvedSecret(capture.rawYaml, resolvedSecrets)
    || jsonContainsResolvedSecret(capture.tree, resolvedSecrets)
    || capture.scalarValues.some((value) => containsResolvedSecret(value, resolvedSecrets));
}

/**
 * Coordinates failure evidence while keeping screenshot capture from writing
 * a known secret disclosure to disk.
 *
 * Accessibility capture precedes the screenshot decision so known secrets
 * gate pixel persistence before it can occur. Persisted observed evidence is
 * the redacted parsed tree, while detection-only capture channels never cross
 * that boundary. Diagnostic failures remain independent, so losing one form
 * of evidence does not discard other available failure detail or invent
 * assertion-specific fields. An optional preset tree passes unchanged to
 * `captureObservedEvidence`.
 */
async function captureFailureEvidence(
  session: BrowserSession,
  storage: StorageAdapter,
  evidenceDir: string,
  stepId: Step['id'],
  resolvedSecrets: ReadonlyMap<string, ReadonlySet<string>>,
  runState: ReadonlyMap<RunVariableName, string>,
  rawAssertionText: readonly string[] = [],
  presetAccessibilityTree?: JsonValueT,
): Promise<FailureDetail> {
  const { observed, captureContainsResolvedSecret } = await captureObservedEvidence(session, resolvedSecrets, runState, presetAccessibilityTree);
  if (captureContainsResolvedSecret || rawAssertionText.some((text) => containsResolvedSecret(text, resolvedSecrets))) {
    return { ...(observed === undefined ? {} : { observed }), screenshotOmitted: 'secret-detected' };
  }

  return {
    ...(observed === undefined ? {} : { observed }),
    ...await captureScreenshotEvidence(session, storage, evidenceDir, stepId),
  };
}

const DISPATCH_TABLE = {
  action: executeAction,
  capture: executeCapture,
} satisfies Record<Exclude<Step['kind'], 'ai' | 'assert'>, StepExecutor>;

/** SPEC-R9: a grounding binding came from an entry confirmed in an earlier run. */
function isBindingConfirmed(state: BindingState): boolean {
  return state.provenance === 'grounding' || state.stage === 'confirmed';
}

/**
 * Reports bindings only for steps that passed stage 3; a step stopped
 * before stage 3 has no state and no binding. `confirmed` is always true for a
 * `grounding` binding, whose entry was confirmed in an earlier run; for other
 * provenances it reflects the current stage here, and the case-end backfill
 * accounts for later confirmation.
 * Ignored slots are projected whenever the state has them, for both stored
 * hits and newly decided bindings. This is persistent binding evidence rather
 * than a one-time notice, so ordinary zero-AI replay and heal retain it too.
 */
function reportBindingFor(context: DispatchContext, stepId: StepId): StepResult['binding'] {
  const state = context.bindingStates.get(stepId);
  if (state === undefined) return undefined;
  return {
    provenance: state.provenance,
    confirmed: isBindingConfirmed(state),
    ...(state.ignoredNames === undefined || state.ignoredNames.length === 0 ? {} : { ignoredNames: NeighborNameSlots.parse(state.ignoredNames) }),
    ...(state.quoteWaitMs === undefined ? {} : { quoteWaitMs: state.quoteWaitMs }),
    ...(state.aiProposalMs === undefined ? {} : { aiProposalMs: state.aiProposalMs }),
  };
}

/**
 * Keeps validated entries with their bindings so application preserves metadata
 * and cannot fail partway through entry construction.
 */
interface CompletionPromotion {
  readonly stepId: StepId;
  readonly state: BindingState;
  readonly entry: GroundingEntry;
}

/**
 * Both promotion triggers must produce identical replay identity from the
 * original intent and verified binding. Persisted provenance is resolved by
 * the caller because a cache hit inherits its stored origin.
 */
function buildElementEntry(
  context: Pick<DispatchContext, 'actionSteps'>,
  stepId: StepId,
  state: BindingState,
  provenance: 'quoted-match' | 'ai-proposed',
): Extract<GroundingEntry, { kind: 'element' }> {
  // Fresh bindings contribute the components observed at bind time and
  // any retained ignoredNames. Hit bindings never rewrite their entries:
  // doing so would silently refresh stale neighbor evidence. Even a defensive
  // reconstruction must serialize identically to the stored entry, without
  // backfilling components into a legacy hit. Confirmation and successful
  // write-back remain prerequisites for fresh evidence to survive a failure.
  // The merged components and exclusions enter an entry only on confirms
  // promotion or case completion. Failure or interruption before confirmation
  // leaves the original entry untouched. A confirms-promoted entry survives
  // later failure or interruption in memory, and on disk only when
  // write-back is permitted, secret and serialization guards pass, and the
  // write succeeds. Refused or failed write-back leaves original file bytes.
  if (state.storedEntry !== undefined) return state.storedEntry;
  const actionStep = context.actionSteps.get(stepId);
  if (actionStep === undefined || (actionStep.kind === 'action' && actionStep.action === 'navigate')) {
    throw new IntegrityViolationError('A confirming step references no element action.');
  }
  const operation = actionStep.kind === 'capture' ? 'capture' : actionStep.action;
  return {
    kind: 'element',
    locator: state.locator,
    fingerprint: state.fingerprint,
    ...(state.components === undefined ? {} : { components: state.components }),
    ...(state.ignoredNames === undefined || state.ignoredNames.length === 0 ? {} : { ignoredNames: state.ignoredNames }),
    intentDigest: computeIntentDigest({ stepKind: actionStep.kind, operation, intent: actionStep.intent }),
    provenance,
  } as Extract<GroundingEntry, { kind: 'element' }>;
}

/**
 * Plans completion promotions without changing bindings or grounding.
 *
 * @param context - Case bindings and their original element steps.
 * @returns Validated promotions in binding insertion order.
 * @throws IntegrityViolationError if an acted binding has no element step
 * or its provenance is not a persistable fresh-binding origin.
 *
 * @remarks
 * Only acted bindings are eligible: candidates have no successful operation,
 * and confirmed bindings already have entries. This also skips verified
 * cache hits, preserving their entries and avoiding writes when all entries
 * match. AI-step traces retain their separate persistence rules.
 * Invalid entries must leave all completion targets untouched while preserving
 * earlier confirms-triggered promotions.
 * Completion accepts acted bindings independently of confirms coverage and
 * confirmation-basis validity, including multiple element-visible matches.
 */
export function planCompletionPromotions(
  context: Pick<DispatchContext, 'bindingStates' | 'actionSteps'>,
): readonly CompletionPromotion[] {
  const promotions: CompletionPromotion[] = [];
  for (const [stepId, state] of context.bindingStates) {
    if (state.stage !== 'acted') continue;
    const provenance = state.provenance;
    if (provenance === 'grounding' || provenance === undefined) {
      throw new IntegrityViolationError('A cached binding has no persisted provenance.');
    }
    promotions.push({
      stepId,
      state,
      entry: buildElementEntry(context, stepId, state, provenance),
    });
  }
  return promotions;
}

/**
 * Application must not throw: the plan belongs to this context with no
 * intervening binding changes. Confirmation and entry registration must stay
 * together so reports never claim confirmation without an entry to save.
 * Binding metadata and entries outside the plan remain intact.
 *
 * The case-end write-back boundary alone owns persistence and secret checks;
 * confirmation survives disallowed or failed writes. An empty
 * plan preserves the no-write contract for matching cache hits.
 */
function applyCompletionPromotions(context: DispatchContext, plan: readonly CompletionPromotion[]): void {
  for (const promotion of plan) {
    context.bindingStates.set(promotion.stepId, { ...promotion.state, stage: 'confirmed' });
    context.updateGroundingEntry(promotion.stepId, promotion.entry);
  }
}

/**
 * Promote bindings after a passing step, with no effect unless it has a
 * non-empty `confirms` list (available only on assertions and AI steps).
 * Each listed action ID is a possible confirmation trigger. For an
 * element-visible assertion, only `outcome.confirmationBasisValid === true`
 * makes this pass a valid basis: a pass on multiple matches remains an
 * assertion pass but cannot confirm. Ordinary passes from the other four
 * assertion kinds and AI steps are valid bases. An invalid basis leaves the
 * case running and may be followed by another confirmer for the same action.
 * This is the mid-case trigger; successful case completion separately
 * promotes any remaining acted bindings, even without a valid confirmer.
 *
 * Confirm an action only when every ID in `context.confirmsIndex.get(actionId)`
 * has a passing result in this case with a valid basis. Missing, skipped,
 * unreached, and not-yet-executed results do not satisfy that requirement.
 * On first confirmation, the action must already have a BindingState at
 * stage `acted`; an absent state or `candidate` is an invariant violation.
 * Confirmation preserves binding metadata. For a SPEC-R2 fast-path binding,
 * report provenance is `grounding`, but persisted provenance must
 * remain the pre-existing entry's `quoted-match` or `ai-proposed` value;
 * never persist the literal `grounding` as that entry's provenance.
 *
 * Never demote or re-promote an already confirmed binding. This function
 * updates only the in-memory binding map and, through updateGroundingEntry,
 * the in-memory grounding document. The existing case-end finally block
 * alone handles one disk write, subject to groundingWriteBackAllowed and its
 * immediate pre-write secret scan.
 *
 * @param context - Case-local dispatch and binding state.
 * @param passedStep - The newly passed confirming step.
 * @param outcome - Dispatch result supplying the confirmation basis.
 * @param completed - Accumulated case results, including `passedStep`.
 */
function promoteConfirmedBindings(
  context: DispatchContext,
  passedStep: Step,
  outcome: DispatchOutcome,
  completed: readonly StepResult[],
): void {
  if (outcome.kind !== 'passed' || !('confirms' in passedStep) || !passedStep.confirms?.length) return;
  if (passedStep.kind === 'assert' && passedStep.check === 'element-visible' && outcome.confirmationBasisValid !== true) return;
  for (const actionId of passedStep.confirms) {
    const confirmingIds = context.confirmsIndex.get(actionId) ?? [];
    if (!confirmingIds.every((id) => context.validConfirmationSteps.has(id) && completed.some((entry) => entry.id === id && entry.status === 'passed'))) continue;
    const state = context.bindingStates.get(actionId);
    if (state?.stage === 'confirmed') continue;
    if (state?.stage !== 'acted') throw new IntegrityViolationError('A confirming step has no acted binding.');
    const actionStep = context.actionSteps.get(actionId);
    if (actionStep === undefined || (actionStep.kind === 'action' && actionStep.action === 'navigate')) throw new IntegrityViolationError('A confirming step references no element action.');
    context.bindingStates.set(actionId, { ...state, stage: 'confirmed' });
    const provenance = state.provenance === 'grounding'
      ? context.grounding.entries[actionId]?.kind === 'element' ? context.grounding.entries[actionId].provenance : undefined
      : state.provenance;
    if (provenance === undefined) throw new IntegrityViolationError('A cached binding has no persisted provenance.');
    context.updateGroundingEntry(actionId, buildElementEntry(context, actionId, state, provenance));
  }
}

/**
 * SPEC-R5 requires `confirmed` to reflect case-end state, including a later
 * confirming step that changes a binding projected earlier as false; a
 * `grounding` binding stays true (SPEC-R9) even though its stage remains `acted`
 * after a failed operation.
 */
function backfillConfirmedBindings(
  context: DispatchContext | undefined,
  steps: readonly StepResult[],
): StepResult[] {
  if (context === undefined) return [...steps];
  return steps.map((entry) => {
    if (entry.binding === undefined) return entry;
    const state = context.bindingStates.get(entry.id as StepId);
    const confirmed = state !== undefined && isBindingConfirmed(state);
    return confirmed === entry.binding.confirmed ? entry : { ...entry, binding: { ...entry.binding, confirmed } };
  });
}

/**
 * Creates the report representation of one executed or skipped plan step.
 *
 * Failure evidence is an object rather than additional positional arguments
 * so the assertion-specific and environment-specific paths can share one
 * stable constructor while omitting diagnostics unavailable to either path.
 * It is copied only to the currently failing step; skipped and pre-launch
 * steps never acquire diagnostic fields they did not produce.
 */
function stepResult(
  step: Step,
  status: StepResult['status'],
  kind?: StepResult['kind'],
  detail?: FailureDetail,
  context?: DispatchContext,
): StepResult {
  const binding = context === undefined ? undefined : reportBindingFor(context, step.id);
  const presentDetail = Object.fromEntries(
    Object.entries(detail ?? {}).filter(([, value]) => value !== undefined),
  ) as FailureDetail;
  return {
    id: step.id,
    target: step.target,
    type: step.kind,
    status,
    ...(status === 'passed' && step.kind === 'capture' ? { variable: step.variable } : {}),
    ...(kind === undefined ? {} : { kind }),
    ...presentDetail,
    ...(binding === undefined ? {} : { binding }),
  } as StepResult;
}

function skippedSteps(steps: readonly Step[], after: number): StepResult[] {
  return steps.slice(after + 1).map((step) => stepResult(step, 'skipped'));
}

/**
 * Builds the stable partial result for an error that interrupts case dispatch.
 *
 * The current step receives environment evidence only when it exists, while
 * a pre-launch failure retains no synthetic step. This preserves the report's
 * distinction between a live-session dispatch failure and work that never
 * reached the browser. Its identity is deliberately restricted to
 * {@link ExecutedRunResult}, because only a case-dispatch abort can produce the
 * partial executed-step evidence this helper assembles. This helper does not
 * represent batch interruption; batch-level skipped identities and the
 * run-scoped interruption error are carried outside execution-backed case
 * results.
 */
function resultForAbort(
  identity: Pick<ExecutedRunResult, 'id' | 'file' | 'planFile'>,
  steps: readonly Step[],
  completed: readonly StepResult[],
  currentStep: Step | undefined,
  context: DispatchContext | undefined,
  explanation: string,
  detail?: FailureDetail,
): ResultWithoutDuration {
  const currentIndex = currentStep === undefined ? -1 : steps.indexOf(currentStep);
  return {
    ...identity,
    status: 'error',
    steps: currentStep === undefined
      ? [...completed]
      : [...completed, stepResult(currentStep, 'error', 'environment', detail, context), ...skippedSteps(steps, currentIndex)],
    explanation,
  };
}

function grepMatches(grep: RegExp, path: string, testDir: string): boolean {
  const relativePath = relativeWithin(testDir, path) ?? path;
  grep.lastIndex = 0;
  const matches = grep.test(relativePath);
  grep.lastIndex = 0;
  return matches;
}

/**
 * Declares replay selection, reporting, and AI-fallback policy for one run batch.
 *
 * @remarks
 * A caller may give literal prompt paths or let the use case ask the injected
 * discovery seam for them. The shared core target policy is batch-wide because
 * its one selected definition participates in the plan's input digest and is
 * the only definition allowed to choose browser behavior. Selecting a
 * different configured target must fail as stale rather than replaying a plan
 * against a silently different browser target. Empty-selection acceptance
 * remains report policy, while list mode is the sole selection policy that
 * prevents case execution.
 */
export interface RunOptions {
  /**
   * Disables advisory assertion observation for internal heal replays.
   *
   * @remarks
   * Internal orchestration only; this is not exposed through CLI, config or MCP.
   */
  readonly skipAssertObservation?: boolean;

  /** Literal prompt paths, or an empty list to use configured discovery. */
  readonly files: readonly string[];

  /**
   * Optional path filter already validated by the command parser.
   *
   * The compiled pattern tests every discovered-or-literal `.test.md` path in
   * its POSIX-relative form: the same path shape `generate --list` inspects,
   * not a test name or step content.
   */
  readonly grep?: RegExp;

  /** Caller cancellation observed during acquisition, dispatch, and polling. */
  readonly signal?: AbortSignal;

  /** Whether AI may resolve grounding and trace misses. */
  readonly resolve: boolean;

  /**
   * Internal hint set only by heal's repair replays to warn the candidate query
   * that a visible label may have been renamed after the UI changed.
   * Omission behaves as false; CLI, configuration, and MCP do not expose it.
   */
  readonly labelDriftHint?: boolean;

  /*
   * Records the caller's explicit request to persist grounding changes when
   * the write-back posture would otherwise keep this invocation memory-only.
   * Environment detection remains a dependency instead of becoming another
   * command option, so the predicate can keep user intent and host facts apart.
   */
  readonly updateCache: boolean;

  /**
   * Lets reporting accept an empty resolved selection without changing replay.
   *
   * The use case carries this command policy unchanged so the report boundary
   * can choose exit status; only discovery and list selection belong here.
   */
  readonly allowEmpty: boolean;

  /**
   * Reports the resolved file selection without starting any case execution.
   *
   * The short-circuit runs after grep filtering and first-seen deduplication,
   * preserving the exact selection a normal replay would schedule while
   * avoiding browser, artifact, event, and AI-fallback work.
   */
  readonly list: boolean;

  /** Parsed stale-artifact policy; regeneration is rejected before replay begins. */
  readonly stale: 'fail' | 'regenerate';
}

/**
 * Lazy resolver contract for criterion-aware live AI fallback.
 *
 * @remarks
 * The criterion-aware run contract uses this resolver in place of the base
 * `RunDeps.resolveAiExecutor` shape at the same lazy boundary. Covered replay
 * therefore never probes a provider. Request construction and journal tag
 * storage remain separate pipeline contracts and are not performed by the
 * resolver.
 */
export type InstructionCoveredAiExecutorResolver = (
  signal?: AbortSignal,
) => Promise<InstructionCoveredAiExecutor>;

/**
 * Dependencies at the deterministic replay boundary.
 *
 * @remarks
 * A fully grounded replay must run on a machine without an AI provider, so
 * AI resolution remains lazy and is reached only by an allowed grounding or
 * trace fallback. Storage, target configuration, and browser launch are kept
 * separate so plan trust can be established before a browser process exists.
 */
export interface RunDeps {
  /**
   * Command-owned state store shared by all cases and inherited by HealDeps.
   * Heal forwards the same instance to every replay. Omission performs no
   * state reads; configured state is inspected only for referenced targets.
   * Runtime creates a new store for the next command, never for each case.
   */
  readonly storageStates?: StorageStateStore;

  /** Reads the source prompt and generated plan/grounding artifacts. */
  readonly storage: StorageAdapter;

  /** Derives committed companions and invocation-scoped evidence paths. */
  readonly layout: LayoutResolver;

  /** Monotonic time source used to measure each case's duration. */
  readonly clock: Clock;

  /**
   * Allocates provider-call IDs across the entire top-level command.
   *
   * This dependency stays outside case state because heal reuses run and
   * generate within one command, where a per-case allocator would make
   * progress pairing ambiguous.
   */
  readonly allocateCallId: () => string;

  /**
   * Collision-resistant identity assigned to this command invocation.
   *
   * It belongs with cancellation and events as invocation-scoped context,
   * rather than with reusable services or batch replay policy, because every
   * case uses it unchanged to place evidence beneath the same report
   * directory. Runtime supplies a timestamp-plus-UUID value that satisfies
   * the layout resolver's single-segment grammar; this use case neither
   * creates nor rewrites that identity.
   */
  readonly runId: string;

  /**
   * Selects an executor after this case's targets have been resolved.
   *
   * The resolver captures batch-wide launch policy such as `--headed` during
   * composition, while each target's executor configuration belongs to the
   * case. Preflight resolves `deps.uiExecutor(target.config.executor)` once per
   * target and shares that instance with session startup.
   */
  readonly uiExecutor: UiExecutorResolver;

  /** Resolves a `fill-secret` reference only at the point that needs its value. */
  readonly secrets: SecretsProvider;

  /**
   * Lazily resolves the executor used only by an allowed per-case fallback.
   *
   * `runCase` memoizes this resolver after the first actual fallback, so AI
   * re-resolution and fresh agentic execution in the same case share one
   * executor without probing a provider for replay with complete grounding or
   * for a miss that resolution policy rejects. The instruction-coverage boundary narrows this field to
   * {@link InstructionCoveredAiExecutorResolver} without changing that lazy
   * transition point.
   */
  readonly resolveAiExecutor: InstructionCoveredAiExecutorResolver;

  /**
   * Receives successful step and provider lifecycle events without affecting replay.
   *
   * Step results identify deterministic grounding, AI element resolution, or
   * successful trace replay. For each attempted executor dispatch, its caller
   * owns both emissions: one `ai-call` immediately before invocation and one
   * matching `ai-result` from `finally`, whether the invocation succeeds or
   * fails. Full grounding hits and resolution-disallowed paths emit
   * neither event.
   */
  readonly events: EventSink;

  /**
   * Configured prompt discovery supplied by runtime.
   *
   * This structural callback avoids a usecase-to-runtime import: runtime owns
   * filesystem walking, ordering, and deduplication, while replay owns how a
   * resolved prompt is executed.
   */
  readonly discoverTestFiles: (config: {
    readonly testDir: string;
    readonly testMatch: readonly string[];
    readonly testIgnore: readonly string[];
  }) => Promise<readonly string[]>;

  /*
   * The configuration subset used for discovery, target/digest resolution,
   * and per-call AI timeout policy. Its ci.updateGroundingCache and
 * grounding.localWriteBack members also supply the CI and local inputs
   * to the grounding write-back gate, together with isCI and updateCache.
   */
  readonly config: Pick<
    ResolvedConfig,
    'testDir' | 'testMatch' | 'testIgnore' | 'targets' | 'defaultTarget' | 'ai' | 'ci' | 'grounding'
  > & Partial<Pick<ResolvedConfig, 'secrets' | 'projectRoot'>>;

  /** Selected configuration provenance retained for later consent diagnostics. */
  readonly configSource?: { readonly path: string | null };

  /*
   * Runtime supplies this environment fact once per invocation. It belongs
   * with composed dependencies, rather than command options, because parsing
   * must not let a caller claim a local run while actually executing in CI.
   */
  readonly isCI: boolean;

  /**
   * Caller cancellation observed at the sequential case boundary.
   *
   * Completed case outcomes remain execution-backed. Discovered identities
   * that never become terminal are retained separately as evidence-free
   * skipped rows, matching `generate()` without weakening
   * {@link RunCaseOutcome}.
   */
  readonly signal?: AbortSignal;
}

/*
 * Holds the two deliberately separate persistence policies plus the invocation
 * and environment facts that choose between them. Keeping this data at the
 * pure gate makes the write-back decision testable without replay I/O or the
 * surrounding cleanup path.
 */
export interface GroundingWriteBackOptions {
  readonly localWriteBack: 'auto' | 'explicit';
  readonly updateCache: boolean;
  readonly isCI: boolean;
  readonly updateGroundingCacheConfig: boolean;
}

/*
 * A non-CI auto posture always allows write-back regardless of the other two
 * inputs, while a non-CI explicit posture requires updateCache. CI always
 * requires updateCache or ci.updateGroundingCache regardless of
 * localWriteBack.
 *
 * CI never consults localWriteBack, and non-CI never consults
 * ci.updateGroundingCache. Keeping both non-interference directions explicit
 * prevents a CI-only opt-in from changing local behavior, or a local posture
 * from silently broadening CI persistence.
 */
export function groundingWriteBackAllowed(options: GroundingWriteBackOptions): boolean {
  return options.isCI
    ? (options.updateCache || options.updateGroundingCacheConfig)
    : (options.localWriteBack === 'auto' || options.updateCache);
}

/**
 * The reportable outcome of one replayed prompt.
 *
 * @remarks
 * A classified `AmbercastError` is retained so report construction can emit
 * one case-scoped error. The unified case-abort stopgap intentionally leaves
 * `error` absent: it has no reserved `ErrorKind`, yet its result is still
 * `status: 'error'` so the report's priority scan selects a nonzero exit.
 */
export interface RunCaseOutcome {
  /**
   * The complete execution evidence and status for this replayed case.
   *
   * Keeping this execution-only ensures downstream code can safely consume
   * duration and steps without first narrowing a discovery-only result.
   */
  readonly result: ExecutedRunResult;

  /** The first classified failure that aborted this case, when one exists. */
  readonly error?: AmbercastError;
}

/**
 * Ordered replay outcomes, discovery-only listed files, interruption-only
 * skipped identities, and the structural zero-match fact.
 *
 * The separate flag distinguishes an empty discovery result from a batch that
 * ran and happened to produce no passing cases, which matters to report exit
 * selection. Unprocessed identities stay outside {@link RunCaseOutcome}
 * because a skipped batch item has no duration, plan, or step evidence. A
 * batch-level interruption fact tells report construction to emit one
 * run-scoped error without pretending those identities failed as cases.
 */
export interface RunOutcome {
  /** Terminal execution-backed cases in literal or deterministic discovery order. */
  readonly results: readonly RunCaseOutcome[];

  /** Whether discovery resolved no prompt files before case work began. */
  readonly noTestsFound: boolean;

  /**
   * Files selected for discovery-only reporting.
   *
   * This field is always present and is empty outside list mode. Listing is an
   * atomic post-selection result and therefore remains non-interrupted even
   * for an already-aborted caller signal. It remains
   * separate from {@link results} because each case outcome promises executed
   * duration and step evidence, while a listed file has intentionally not
   * entered replay.
   */
  readonly listed: readonly RunListedFile[];

  /** Pending identities that have no execution evidence. */
  readonly skipped: readonly RunListedFile[];

  /** Whether cancellation intersected discovered nonterminal work. */
  readonly interrupted: boolean;
}

/**
 * A prompt file selected by `run --list`.
 *
 * The report boundary derives the public result identity from this path so the
 * use case does not duplicate report-only identifiers alongside selection.
 */
export type RunListedFile = { readonly file: string };

/**
 * Replays canonical, fresh plan artifacts against their configured browser targets.
 *
 * @param deps - Replay I/O, target, clock, browser, secret, event, discovery,
 * and cancellation dependencies.
 * @param options - Batch selection and replay policy.
 * @returns Completed per-case outcomes, discovery-only listed files, ordered
 * unprocessed identities, the interruption fact, and the zero-match fact
 * needed by the command report.
 * @remarks
 * Literal files retain caller order and discovered files retain the injected
 * discovery order after grep filtering and first-seen deduplication. Cases run
 * sequentially. A synchronous tracker marks a case terminal after its result
 * or case-scoped error is retained; caller cancellation stops later scheduling
 * and exposes every remaining identity in the same deterministic order. The
 * tracker is disposed in `finally` even when case execution rejects, so a late
 * signal cannot mutate a completed outcome.
 *
 * List mode stops atomically after the same discovery, grep, and deduplication
 * phase. Its separate listed-file collection guarantees that this inspection
 * path cannot be treated as execution evidence, while an already-aborted
 * signal cannot split one deterministic selection into listed and skipped
 * subsets.
 *
 * Each result uses a monotonic per-case duration so elapsed time remains
 * meaningful when wall-clock time changes. Replay validates the plan before
 * browser startup because only a canonical artifact with current inputs may
 * direct browser work. Absent grounding, stale provenance, invalid JSON, and
 * unrelated coverage-absent malformed grounding are recoverable cache misses.
 * Current-provenance coverage present at the exact own
 * `entries[rawKey].trace.verificationCoverage` path fails integrity before
 * browser or provider dispatch when its document is malformed or
 * noncanonical.
 *
 * The shared core resolver applies the same explicit, validated-default, and
 * sole-own-target policy as generation and freshness inspection. Its
 * one-entry result limits both digest input and browser authority to the same
 * target. A classified selection failure stops the current case before digest
 * computation, plan inspection, provider resolution, or browser launch, then
 * remains captured by that case so later cases keep run's existing per-file
 * isolation.
 * A separate batch-level prompt-path preflight runs after selection filtering
 * and deduplication but before any case starts, so it cannot be confused with
 * that per-case target-selection failure. It throws `PromptPathInvalidError`
 * before per-case work when any selected path is ineligible.
 *
 * Deterministic steps materialize run and secret values only immediately
 * before browser operations. Agentic instructions, provider-visible context,
 * and committed traces retain unresolved references; trusted trace replay
 * precedes a lazy agentic fallback when resolution is enabled. These
 * boundaries prevent materialized secrets and run values from crossing back
 * into provider-visible or persisted data.
 *
 * A failed assertion is a failed result rather than a reportable error.
 * Dispatch-time failures with a live browser preserve best-effort screenshot
 * and redacted accessibility evidence before the session closes, while
 * pre-launch and post-close failures correctly have none. Each case isolates
 * its own failure so later cases may continue and closes its browser session.
 * Changed grounding flushes atomically only when the CI/local posture gate
 * permits it; otherwise it remains memory-only. The secret scan and flush
 * error classification likewise run only on an allowed write path, where
 * a flush error changes only an otherwise successful case. The unified case-abort result covers suppressed
 * fallback and unavailable capture or verification evidence without inventing
 * an error kind that misrepresents those conditions.
 */
export async function run(deps: RunDeps, options: RunOptions): Promise<RunOutcome> {
  const tracker = new BatchInterruptionTracker(options.signal ?? deps.signal);
  try {
  const discovered = options.files.length === 0
    ? (await deps.discoverTestFiles({
      testDir: deps.config.testDir,
      testMatch: deps.config.testMatch,
      testIgnore: deps.config.testIgnore,
    })).map((path) => joinPath(deps.config.testDir, path))
    : [...options.files];
  const filteredFiles = options.grep === undefined
    ? discovered
    : discovered.filter((path) => grepMatches(options.grep!, path, deps.config.testDir));
  const files = [...new Set(filteredFiles)];

  if (files.length === 0) return { results: [], noTestsFound: true, listed: [], skipped: [], interrupted: false };
  if (options.list) return { results: [], noTestsFound: false, listed: files.map((file) => ({ file })), skipped: [], interrupted: false };

  assertPromptPathsEligible(deps.layout, files);

  for (const file of files) tracker.addDiscovered(file, file);
  const results: RunCaseOutcome[] = [];
  for (const file of files) {
    if (tracker.interrupted) {
      break;
    }
    try {
      results.push(await runCase(deps, options, file));
    } finally {
      tracker.markTerminal(file);
    }
  }

  return { results, noTestsFound: false, listed: [], skipped: tracker.pendingIdentities.map((file) => ({ file })), interrupted: tracker.interrupted };
  } finally {
    tracker.dispose();
  }
}

/**
 * Classifies a directly caught browser-launch failure for the
 * `BROWSER_LAUNCH_FAILED` diagnostic.
 *
 * @remarks
 * Distinguishes a missing browser executable from every other launch failure
 * without letting nested causes or hostile thrown values alter the public
 * result. The classifier inspects only the directly caught value,
 * never walks `.cause`, and treats any unsafe inspection as `launch-failed`.
 */
export function classifyBrowserLaunchFailure(
  error: unknown,
  executor: ResolvedUiExecutorConfig,
): { readonly reason: 'executable-missing' | 'launch-failed'; readonly engine: ResolvedUiExecutorConfig['browser'] } {
  let reason: 'executable-missing' | 'launch-failed' = 'launch-failed';

  try {
    const message = error instanceof Error ? error.message : undefined;
    if (typeof message === 'string' && message.includes("Executable doesn't exist at ")) {
      reason = 'executable-missing';
    }
  } catch {
    // Unsafe inspection retains the conservative launch-failed classification.
  }

  return { reason, engine: executor.browser };
}

/**
 * Replays one prompt while its browser session is still available for failure
 * diagnostics.
 *
 * Evidence is attached at the assertion and caught-dispatch boundaries rather
 * than during teardown: both locations retain the original failure context,
 * while post-close grounding persistence cannot safely ask the released
 * browser for a screenshot or accessibility tree.
 */
async function runCase(deps: RunDeps, options: RunOptions, file: string): Promise<RunCaseOutcome> {
  const signal = options.signal ?? deps.signal;
  const startedAt = deps.clock.monotonicMs();
  const planPath = deps.layout.planPathFor(file);
  const identity = { id: file, file, planFile: planPath };
  const completed: StepResult[] = [];
  let planSteps: readonly Step[] = [];
  let currentStep: Step | undefined;
  let session: BrowserSession | undefined;
  let sessions: SessionPool | undefined;
  let sessionTargets: Record<string, { definition: TargetDefinition; config: ResolvedConfig['targets'][string] }> = {};
  let groundingPath: string | undefined;
  let grounding: GroundingDocumentType | undefined;
  let groundingDirty = false;
  let groundingSaved = false;
  let aiExecutorPromise: Promise<InstructionCoveredAiExecutor> | undefined;
  let classifiedError: AmbercastErrorType | undefined;
  let result: ResultWithoutDuration | undefined;
  let resolvedSecrets: Map<string, Set<string>> | undefined;
  // V4 capture state retains value, stepId, and Target for the latest writer
  // of each name. References remain Plan-wide; successful capture results
  // preserve every writer in execution order so reports can reconstruct it.
  let runState: Map<RunVariableName, CapturedRunValue> | undefined;
  let context: DispatchContext | undefined;
  let trustedPlanDocument: PlanDocument | undefined;
  // Existing warnings retain their accumulation order. Notices about newly
  // ignored names are appended only after write-back is decided, in plan
  // step order, so confirmation cannot prematurely promise persistence.
  const warnings: (AssertHeldBeforeActionsWarning | NeighborNameIgnoredWarning | { kind: 'storage-state-unverified'; target: string })[] = [];
  const writeBackAllowed = groundingWriteBackAllowed({
    localWriteBack: deps.config.grounding.localWriteBack,
    updateCache: options.updateCache,
    isCI: deps.isCI,
    updateGroundingCacheConfig: deps.config.ci.updateGroundingCache,
  });
  try {
    let testMd: string;
    try {
      testMd = await deps.storage.readText(file);
    } catch (error) {
      throw fsIoError('The test prompt could not be read.', error);
    }

    const normalizedTestMd = normalizeTestMd(testMd);
    const legacySecretSyntax = scanLegacySecretSyntax(normalizedTestMd);
    if (legacySecretSyntax.length > 0) {
      throw new SecretSyntaxRejectedError('Legacy secret syntax is not supported.', {
        occurrences: legacySecretSyntax,
        hint: 'Delete the offending line(s) and re-run `ambercast generate`.',
      });
    }

    const planText = await readTrustedPlanText(deps.storage, planPath);
    let parsedPlan: ReturnType<typeof PlanDocument.safeParse>;
    try {
      const rawPlan: unknown = JSON.parse(planText);
      if (typeof rawPlan === 'object' && rawPlan !== null && 'schemaVersion' in rawPlan && isRetiredPlanVersion(rawPlan.schemaVersion)) {
        throw new StaleIrError('The generated plan does not match the required schema.', { planPath });
      }
      parsedPlan = PlanDocument.safeParse(rawPlan);
    } catch (error) {
      if (error instanceof StaleIrError) throw error;
      throw new IntegrityViolationError('The generated plan is not valid JSON.', { planPath }, { cause: error });
    }
    if (!parsedPlan.success) {
      throw new IntegrityViolationError('The generated plan does not match the required schema.', { planPath, issues: parsedPlan.error.issues });
    }
    const targetNames = Object.keys(parsedPlan.data.targets).sort();
    const resolvedTargets = projectPlanTargets(targetNames, deps.config.targets);
    const missingTarget = targetNames.find((name) => !Object.hasOwn(resolvedTargets, name));
    if (missingTarget !== undefined) {
      throw new TargetUnresolvedError('The plan references a target that is not configured.', { target: missingTarget });
    }
    sessionTargets = Object.fromEntries(targetNames.map((name) => [name, { definition: resolvedTargets[name]!, config: deps.config.targets[name]! }]));

    const inputsDigest = deriveCurrentPlanInputProvenance({
      normalizedTestMd,
      targetDefinitions: resolvedTargets,
    }).inputsDigest;
    const trustedPlan = await readTrustedInstructionCoveredPlan(
      deps.storage,
      planPath,
      inputsDigest,
      normalizedTestMd,
    );
    /*
     * Retaining the trusted plan includes cases rejected by secret-use checks
     * in the artifact assessment while excluding untrusted plans.
     */
    const plan = trustedPlan.plan;
    trustedPlanDocument = plan;
    assertSecretUsesAllowed(plan, deps.config.secrets?.allow ?? [], {
      configPath: deps.configSource?.path ?? null,
      cwd: deps.config.projectRoot ?? '',
    });
    assertNoEnvVarCollision([...new Set(enumerateSecretUses(plan).map(({ ref }) => ref))]);
    planSteps = plan.steps;
    groundingPath = deps.layout.groundingPathFor(file);
    let retiredGrounding = false;
    const loadedGrounding = await readUsableGrounding(deps.storage, groundingPath, plan, () => { retiredGrounding = true; });
    grounding = loadedGrounding;
    if (retiredGrounding && !options.resolve) {
      const firstGroundedStep = plan.steps.find((step) => step.kind !== 'assert' && groundingRecoveryModeForStep(step) === 'element-reground');
      if (firstGroundedStep !== undefined) {
        currentStep = firstGroundedStep;
        throw new GroundingUnresolvedError(
          'The grounding cache uses a retired schema and AI resolution is not permitted. Pass --resolve to permit resolution.',
          { stepId: firstGroundedStep.id, reason: 'recoverable-miss' },
        );
      }
    }
    const requiredCapabilities = deriveRequiredCapabilities(plan, loadedGrounding, { resolve: options.resolve });
    const executors: Record<string, UiExecutor> = {};
    for (const name of targetNames) {
      const executor = deps.uiExecutor(sessionTargets[name]!.config.executor);
      executors[name] = executor;
      const targetSurface = sessionTargets[name]!.definition.surface;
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
    // Validate state for every referenced target after executor-support checks
    // and before creating the pool or resolving AI. Share the command-owned
    // store with sessions and heal replays so every context uses the same first
    // observation, while unreferenced targets cause no file access.
    if (deps.storageStates !== undefined) await assertStorageStatesReady(deps.storageStates, plan.targets, deps.config);
    sessions = createSessionPool(sessionTargets, executors, deps.storageStates);
    resolvedSecrets = new Map<string, Set<string>>();
    const preflightAllowedRunRefs = new Set<RunVariableName>();
    const preflightRunState = new Map<RunVariableName, string>();
    let firstPreflightAiMiss: { readonly stepId: Step['id']; readonly reason: 'missing' | 'recoverable-miss' } | undefined;
    let firstPreflightAiMissStep: Step | undefined;
    let firstPreflightAiMissMessage = 'AI-directed replay has no covered trace because AI resolution is not permitted. Pass --resolve to permit resolution.';
    let hasPriorExecutableStep = false;
    for (const step of plan.steps) {
      if (step.kind === 'capture') {
        preflightAllowedRunRefs.add(step.variable);
        preflightRunState.set(step.variable, `{{run.${step.variable}}}`);
        hasPriorExecutableStep = true;
        continue;
      }
      if (step.kind !== 'ai') {
        hasPriorExecutableStep = true;
        continue;
      }
      currentStep = step;
      const entry = loadedGrounding.entries[step.id];
      if (entry?.kind !== 'ai') {
        if (!options.resolve && !hasPriorExecutableStep && firstPreflightAiMiss === undefined) {
          firstPreflightAiMiss = { stepId: step.id, reason: 'missing' };
          firstPreflightAiMissStep = step;
        }
        continue;
      }
      const secretRefs = new Set(step.secrets?.map((grant) => grant.ref) ?? []);
      const trustContext: TraceTrustContext = {
        target: sessionTargets[step.target]!.definition,
        runState: preflightRunState,
        secrets: deps.secrets,
        resolvedSecrets,
        allowedRunRefs: preflightAllowedRunRefs,
        deferHighEntropyFillCheck: preflightAllowedRunRefs.size > 0,
        rejectCapturedRunLiterals: !Object.hasOwn(entry.trace, 'verificationCoverage'),
      };
      const preScanned = preScanTraceForInstructionCoverage(entry.trace, trustContext, secretRefs);
      const classified = classifyPreScannedTraceCoverage({
        trace: preScanned,
        criteria: trustedPlan.instructionCoverageByStepId.get(step.id) ?? [],
        runValues: { values: preflightRunState },
      });
      if (!classified.success) {
        throw new IntegrityViolationError('The grounding trace contains invalid instruction coverage or verification proof.', {
          issues: classified.issues,
        });
      }
      // After trust and coverage checks, also treat an unreplaced navigate as
      // unusable before launch only when resolution is disallowed and no
      // executable step precedes it. Remember the first eligible miss, then
      // keep scanning so a later integrity violation takes priority.
      const unreplacedUrl = traceHasUnreplacedUrl(entry.trace);
      if ((unreplacedUrl || classified.data.kind === 'legacy-cache-miss') && !options.resolve && !hasPriorExecutableStep && firstPreflightAiMiss === undefined) {
        firstPreflightAiMiss = { stepId: step.id, reason: 'recoverable-miss' };
        if (unreplacedUrl) firstPreflightAiMissMessage = 'AI trace replay missed because AI resolution is not permitted. Pass --resolve to permit resolution.';
        firstPreflightAiMissStep = step;
      }
      hasPriorExecutableStep = true;
    }
    if (firstPreflightAiMiss !== undefined) {
      currentStep = firstPreflightAiMissStep;
      throw new GroundingUnresolvedError(
        firstPreflightAiMissMessage,
        firstPreflightAiMiss,
      );
    }
    currentStep = undefined;

    const allowedRunRefs = new Set<RunVariableName>();
    const resolvedVias = new Map<Step['id'], ResolutionVia>();
    resolvedSecrets ??= new Map<string, Set<string>>();
    runState = new Map<RunVariableName, CapturedRunValue>();
    context = {
      sessions,
      targets: sessionTargets,
      file,
      normalizedTestMd,
      stepStartedMs: 0,
      clock: deps.clock,
      allocateCallId: deps.allocateCallId,
      aiCalls: 0,
      grounding: loadedGrounding,
      runState,
      secrets: deps.secrets,
      resolvedSecrets,
      allowedRunRefs,
      instructionCoverageByStepId: trustedPlan.instructionCoverageByStepId,
      resolveAiExecutor: () => {
        aiExecutorPromise ??= deps.resolveAiExecutor(signal);
        return aiExecutorPromise;
      },
      resolve: options.resolve,
      labelDriftHint: options.labelDriftHint === true,
      events: deps.events,
      updateGroundingEntry: (stepId, entry) => {
        loadedGrounding.entries[stepId] = entry;
        groundingDirty = true;
      },
      deleteGroundingEntry: (stepId) => {
        if (Object.hasOwn(loadedGrounding.entries, stepId)) {
          delete loadedGrounding.entries[stepId];
          groundingDirty = true;
        }
      },
      resolvedVias,
      bindingStates: new Map<StepId, BindingState>(),
      confirmsIndex: buildConfirmsIndex(plan.steps),
      actionSteps: new Map(plan.steps.filter((candidate): candidate is ElementBindingStep => candidate.kind === 'capture' || candidate.kind === 'action' && candidate.action !== 'navigate').map((candidate) => [candidate.id, candidate])),
      validConfirmationSteps: new Set<StepId>(),
      aiTimeoutMs: deps.config.ai.timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    };
    const activeContext = context;

    const observationPlan = buildObservationPlan(planSteps);
    const observed = new Map<StepId, AssertObservation>();

    for (const [index, originalStep] of planSteps.entries()) {
      // Advisory reads consume no step budget and preserve cancellation events.
      const block = observationPlan.get(index);
      if (block !== undefined && !options.skipAssertObservation) {
        await observeBlock(activeContext, block, observed);
      }
      currentStep = originalStep;
      /*
       * `step-start` emits here, unconditionally, because it records each step
       * attempt rather than completion, including when its assertion fails or
       * its dispatch throws, while `step-result` stays gated on a completed
       * resolution path because it reports the step's `via` field.
       */
      deps.events.emit({ type: 'step-start', stepId: originalStep.id });
      activeContext.stepStartedMs = deps.clock.monotonicMs();
      signal?.throwIfAborted();
      const deadline = originalStep.kind === 'assert'
        ? deps.clock.monotonicMs() + (originalStep.timeoutMs ?? sessionTargets[originalStep.target]!.config.resolveTimeoutMs)
        : undefined;
      try {
        session = await sessions.acquire(originalStep.target);
      } catch (error) {
        // Preserve StorageStateInvalidError unchanged here: wrapping an apply
        // rejection as a launch failure would erase its safe reason and give
        // the user an unrelated Chromium-installation remedy.
        if (error instanceof BrowserLaunchFailedError || error instanceof StorageStateInvalidError) throw error;
        throw new BrowserLaunchFailedError('The browser session could not be launched.', classifyBrowserLaunchFailure(error, sessionTargets[originalStep.target]!.config.executor), { cause: error });
      }
      signal?.throwIfAborted();
      // A v4 ordinary fill whose materialized value equals any resolved
      // secret fails integrity validation before perform, just like a trace
      // fill, so a run interpolation cannot turn it into a secret bypass.
      const step = originalStep.kind === 'ai'
        ? originalStep
        : materializeStep(originalStep, activeContext.runState, sessionTargets[originalStep.target]!.definition.baseUrl);
      const outcome = step.kind === 'ai'
        ? await executeAiStep(step, activeContext, options.resolve)
        : step.kind === 'assert'
          ? await pollAssert(step, activeContext, deadline!)
          : await DISPATCH_TABLE[step.kind](step, activeContext);
      signal?.throwIfAborted();
      if (outcome.kind === 'assertion-failed') {
        /*
         * Assertion diagnostics cross the case-report boundary only after
         * materialized values are restored to their stable references. This
         * keeps deterministic assertions on the same reference-only contract
         * as agentic diagnostics without giving browser adapters secret or
         * case-state access.
         */
        const evidence = await captureFailureEvidence(
          session,
          deps.storage,
          deps.layout.runsDirFor(file, deps.runId),
          originalStep.id,
          resolvedSecrets,
          runStateValues(runState),
          [outcome.expected, outcome.actual],
        );
        const expected = templateMaterializedValues(outcome.expected, resolvedSecrets, runStateValues(runState));
        const templatedActual = templateMaterializedValues(outcome.actual, resolvedSecrets, runStateValues(runState));
        // An empty observed value receives a stable explanatory fallback after
        // templating, so a failed assertion remains diagnosable without a case error.
        const actual = templatedActual.trim() === ''
          ? (originalStep.kind === 'assert' && originalStep.check === 'text-equals'
            ? 'The element text was empty.'
            : 'The browser returned no diagnostic.')
          : templatedActual;
        result = {
          ...identity,
          status: 'failed',
          steps: [
            ...completed,
            stepResult(originalStep, 'failed', 'assertion', { ...evidence, expected, actual }, activeContext),
            ...skippedSteps(planSteps, index),
          ],
          explanation: actual,
        };
        break;
      }

      completed.push(stepResult(originalStep, 'passed', undefined, undefined, activeContext));
      if (step.kind === 'assert') {
        const seen = observed.get(step.id);
        if (seen?.state === 'held' && seen.expectedValue === assertionExpectedValue(step)) {
          warnings.push({ kind: 'assert-held-before-actions', stepId: step.id });
        }
      }
      if (originalStep.kind !== 'assert' || originalStep.check !== 'element-visible' || outcome.confirmationBasisValid === true) {
        activeContext.validConfirmationSteps.add(originalStep.id);
      }
      if (originalStep.kind === 'capture') {
        allowedRunRefs.add(originalStep.variable);
      }
      promoteConfirmedBindings(activeContext, originalStep, outcome, completed);
      deps.events.emit({
        type: 'step-result',
        stepId: originalStep.id,
        via: outcome.via ?? resolvedVias.get(originalStep.id) ?? 'grounding',
      });
    }

    // Failed assertions and exceptions must never promote remaining bindings.
    // Integrity failures during completion belong to the case, preserving passed
    // step rows without duplicating the last one. Earlier confirmations survive.
    if (result === undefined) {
      currentStep = undefined;
      applyCompletionPromotions(activeContext, planCompletionPromotions(activeContext));
    }
    result ??= {
      ...identity,
      status: 'passed',
      steps: completed,
      explanation: 'Replay completed successfully.',
    };
  } catch (error) {
    /*
     * Classified errors cross both case explanation and report-error
     * boundaries, so they are reconstructed with materialized values restored
     * to stable references before either surface retains them. Hoisted maps
     * make this safe for failures before context construction, where redaction
     * correctly becomes a no-op.
     *
     * CaseAbort throw sites construct static explanations. Plain generic
     * errors retain the fixed fallback explanation without examining their
     * message, so neither branch carries materialized case data.
     */
    // The class-wide IntegrityViolationError guard prevents an
    // integrity failure from starting another capture on the same unsafe
    // browser or storage boundary. The specific trace-provider subclass is
    // already covered by that class.
    //
    // The capture attempt below can itself surface an integrity violation.
    // `classificationError` retains it separately
    // from this catch parameter, so final classification can prefer a real
    // containment failure discovered during the sole capture attempt without
    // rebinding the original error. A violation remains equally real
    // regardless of when diagnostics discover it, so it supersedes the
    // unrelated failure that prompted capture.
    let classificationError: unknown = error;
    let evidence: FailureDetail | undefined;
    if (!(error instanceof AgenticCoverageAbort)
      && !(error instanceof IntegrityViolationError)
      && session !== undefined
      && currentStep !== undefined) {
      try {
        evidence = await captureFailureEvidence(
          session,
          deps.storage,
          deps.layout.runsDirFor(file, deps.runId),
          currentStep.id,
          resolvedSecrets ?? new Map(),
          runStateValues(runState ?? new Map()),
          [],
          error instanceof GroundingClassificationAbort ? error.accessibilityTree : undefined,
        );
      } catch (evidenceError) {
        if (evidenceError instanceof IntegrityViolationError) classificationError = evidenceError;
      }
    }
    if (signal?.aborted && !(classificationError instanceof IntegrityViolationError)) {
      result = resultForAbort(identity, planSteps, completed, currentStep, context, 'The run was interrupted.', evidence);
    } else if (classificationError instanceof AmbercastError) {
      classifiedError = redactedError(
        classificationError,
        resolvedSecrets ?? new Map(),
        runStateValues(runState ?? new Map()),
      ) as AmbercastErrorType;
      result = resultForAbort(identity, planSteps, completed, currentStep, context, classifiedError.message, evidence);
    } else if (classificationError instanceof CaseAbort && currentStep !== undefined) {
      // The abort's closed reason and current step become a classified case error.
      classifiedError = new CaseAbortedError(classificationError.message, classificationError.reason, currentStep.id);
      result = resultForAbort(identity, planSteps, completed, currentStep, context, classifiedError.message, evidence);
    } else {
      // Unknown failures, including a CaseAbort outside a step or a leaked
      // AgenticTargetRejection, become safe crash errors with a projected cause name.
      const name = projectCauseName(classificationError);
      deps.events.emit(buildUnclassifiedRejectionEvent(
        file,
        currentStep,
        classificationError,
        resolvedSecrets ?? new Map(),
        runStateValues(runState ?? new Map()),
      ));
      const explanation = `The browser session could not complete this case and no deterministic fallback is available (${name}).`;
      classifiedError = new UnexpectedCrashError(explanation, undefined, { cause: classificationError });
      result = resultForAbort(identity, planSteps, completed, currentStep, context, explanation, evidence);
    }
  } finally {
    if (sessions !== undefined) await sessions.closeAll();

    /*
     * Write-back requires both a changed, addressable grounding artifact
     * and the posture gate above. Keeping the gate around the whole persistence
     * boundary means a disallowed write also avoids its secret scan and
     * write-error reclassification, preserving a genuinely memory-only run.
     */
    if (
      groundingDirty
      && groundingPath !== undefined
      && grounding !== undefined
      && writeBackAllowed
    ) {
      try {
        /*
         * Immediately before serialization, this persistence boundary inspects
         * the parsed grounding tree with `jsonContainsResolvedSecret`. A match
         * refuses `writeText` and unconditionally reclassifies the case with
         * an IntegrityViolationError, so every blocked persistence attempt
         * follows the classified-error/status transition. The scan inspects
         * the object tree's string values without relying on JSON's escaped
         * text representation. Its entry keys are authored plan step
         * identifiers, structurally independent of resolved values, so
         * scanning them would create false positives from incidental
         * identifier overlap.
         */
        if (jsonContainsResolvedSecret(grounding, resolvedSecrets ?? new Map(), { scanObjectKeys: false })) {
          throw new IntegrityViolationError('The grounding cache contains a materialized secret value.');
        }

        await deps.storage.writeText(
          groundingPath,
          serializePersistableGrounding(grounding),
        );
        groundingSaved = true;
      } catch (error) {
        if (error instanceof IntegrityViolationError) {
          const integrityError = redactedError(
            error,
            resolvedSecrets ?? new Map(),
            runStateValues(runState ?? new Map()),
          ) as IntegrityViolationError;
          classifiedError = integrityError;
          result = { ...result!, status: 'error', explanation: integrityError.message };
        } else if (result?.status === 'passed') {
          const flushError = redactedError(
            fsIoError('The grounding cache could not be written.', error),
            resolvedSecrets ?? new Map(),
            runStateValues(runState ?? new Map()),
          ) as FsIoError;
          classifiedError = flushError;
          result = { ...result, status: 'error', explanation: flushError.message };
        }
      }
    }
  }

  /*
   * Notices wait for write-back because in-memory confirmation cannot promise
   * persistence. They remain evidence even when a later failure makes the case
   * error; neither readiness nor the verdict substitutes for the write outcome.
   *
   * Readiness describes saved evidence independently of the case outcome.
   * Using the write-back storage also preserves heal's overlay isolation.
   */
  for (const step of planSteps) {
    const state = context?.bindingStates.get(step.id);
    if (state === undefined || !isBindingConfirmed(state) || !state.addedIgnoredNames?.length) continue;
    warnings.push({ kind: 'neighbor-name-ignored', stepId: step.id, names: NeighborNameSlots.parse(state.addedIgnoredNames), saved: groundingSaved });
  }
  let replayReadiness: RunReplayReadiness | undefined = trustedPlanDocument === undefined
    ? undefined
    : await readReplayReadiness(deps.storage, groundingPath, trustedPlanDocument);
  // Compute storage-state-unverified from final status after write-back handling:
  // failed and error cases receive one { target } warning per state-applied,
  // successfully acquired target, in target-name order. Pool states retain
  // acquisition evidence after sessions close. Passed cases and heal rows carry no
  // such warning; cookie expiry alone never triggers it. It advises recreating
  // state and rerunning when sign-in is required, without changing outcome,
  // summary, or exit status or claiming authentication was checked.
  if (replayReadiness?.status === 'not-ready' && groundingDirty && !writeBackAllowed) {
    replayReadiness = { ...replayReadiness, unsavedReason: 'write-back-not-allowed' };
  }
  if (result!.status !== 'passed' && deps.storageStates !== undefined) {
    for (const name of Object.keys(sessionTargets).sort()) {
      if (sessionTargets[name]!.config.storageState !== undefined && sessions?.states()[name] !== undefined && sessions.states()[name] !== 'not-opened') {
        warnings.push({ kind: 'storage-state-unverified', target: name });
      }
    }
  }
  const durationMs = deps.clock.monotonicMs() - startedAt;
  // Earlier passed assertions remain advisory evidence even if the case fails.
  return {
    result: {
      ...result!,
      ...(trustedPlanDocument === undefined ? {} : { warnings }),
      ...(replayReadiness === undefined ? {} : { replayReadiness }),
      steps: backfillConfirmedBindings(context, result!.steps),
      durationMs,
      aiCalls: context?.aiCalls ?? 0,
      sessions: Object.fromEntries(Object.entries(sessionTargets).map(([name, target]) => [name, {
        surface: target.definition.surface,
        executor: target.config.executor,
        state: sessions?.states()[name] ?? 'not-opened',
      }])),
    } as ExecutedRunResult,
    ...(classifiedError === undefined ? {} : { error: classifiedError }),
  };
}
