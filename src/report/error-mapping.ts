import { z } from 'zod';
import type { AmbercastError, ReportableErrorKind } from '#core/errors/types.js';
import {
  AgenticStepFailedDetails,
  AiExecutorUnavailableDetails,
  AiResponseInvalidDetails,
  BrowserLaunchFailedDetails,
  CaseAbortedDetails,
  CauseName,
  ExecutorUnsupportedDetails,
  GroundingUnresolvedDetails,
  PromptPathInvalidDetails,
  PromptAmbiguousDetails,
  SecretConsentRequiredDetails,
  SecretEnvVarCollisionDetails,
  SecretLiteralRejectedDetails,
  SecretSyntaxRejectedDetails,
  UnexpectedCrashDetails,
  type ReportError,
  type ReportErrorCode,
} from './schema.js';

// STORAGE_STATE_INVALID maps to case-only usage evidence and exit 2. Project
// only target and the closed reason, never paths, validation issues, or causes.
// Fixed reason-specific messages and hints keep parser/browser text out of
// reports even in debug mode. The run-only unverified warning is advisory and
// cannot alter this error mapping or the case's result.
const CAUSE_NAMES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'AbortError', 'TimeoutError']);

/** Remediation uses classified reasons without retaining source exceptions. */
export const STORAGE_STATE_INVALID_HINTS = {
  missing: "Create the file configured by targets.{target}.storageState. Relative paths are resolved from the configuration file's directory.",
  unreadable: 'Check that targets.{target}.storageState points to a readable file.',
  'invalid-json': 'Recreate the file with your browser-state setup tool. Its contents were omitted.',
  'invalid-shape': 'Provide cookies and origins[].localStorage in the Playwright storage-state format.',
  'unsupported-content': 'Export only cookies and localStorage.',
  'apply-failed': 'Recreate the file with your browser-state setup tool. Its contents were omitted.',
} as const;

function readRecordField(value: unknown, key: string): unknown {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Projects a trusted caught error to the report's stable cause vocabulary.
 *
 * Only genuine `Error` instances establish class identity at this public
 * boundary. The conservative fallback prevents untrusted values or hostile
 * accessors from turning crash reporting into a second failure.
 */
export function projectCauseName(cause: unknown): CauseName {
  try {
    if (!(cause instanceof Error)) return 'Error';
    const name = cause.name;
    return CAUSE_NAMES.has(name) ? name as CauseName : 'Error';
  } catch {
    return 'Error';
  }
}

/**
 * Maps classified Ambercast errors to stable report classifications and codes.
 *
 * @remarks
 * All report builders use this identical `ErrorKind` to `{ kind, code }`
 * correspondence. Keeping it here prevents drift between hand-maintained
 * command tables. Interruption maps to the stable environment vocabulary but
 * remains a run-only condition; the conversion boundary rejects any attempt
 * to attach it to a case. `prompt-path-invalid` carries the same run-only
 * restriction for a different reason: it is always raised before any case's
 * work begins, so no case identifier could ever describe it truthfully. Its
 * process status still comes only from
 * `ERROR_EXIT_CODES`, while each interrupted report builder creates exactly
 * one `{ scope: 'run', kind: 'environment', code: 'INTERRUPTED' }` entry. The
 * `test/unit/report/error-code-correspondence.test.ts` contract test pins
 * `ERROR_EXIT_CODES` and `ReportErrorCode` directly, so the correspondence is
 * not coupled to a particular report builder as its home. In the opposite
 * direction, secret syntax, consent, and environment-key collision failures
 * are case-only: their evidence describes one selected prompt and must never
 * be promoted to a run-wide error. An agentic step failure is likewise
 * case-only because its counters describe one selected step. The new abort
 * and ambiguity kinds stay case-only because their evidence belongs
 * to a selected step or prompt rather than the entire command.
 */
// The total reportable-kind table makes omitted mappings a type error;
// scope checks reject combinations the schema forbids.
export const REPORT_ERROR_DETAILS = {
  'config-invalid': { kind: 'usage', code: 'CONFIG_INVALID' },
  'secret-unresolved': { kind: 'usage', code: 'SECRET_UNRESOLVED' },
  'target-unresolved': { kind: 'usage', code: 'TARGET_UNRESOLVED' },
  'prompt-path-invalid': { kind: 'usage', code: 'PROMPT_PATH_INVALID' },
  'secret-literal-rejected': { kind: 'usage', code: 'SECRET_LITERAL_REJECTED' },
  'secret-env-var-collision': { kind: 'usage', code: 'SECRET_ENV_VAR_COLLISION' },
  'secret-consent-required': { kind: 'usage', code: 'SECRET_CONSENT_REQUIRED' },
  'secret-syntax-rejected': { kind: 'usage', code: 'SECRET_SYNTAX_REJECTED' },
  'missing-plan': { kind: 'usage', code: 'MISSING_PLAN' },
  'stale-ir': { kind: 'usage', code: 'STALE_PLAN' },
  'integrity-violation': { kind: 'usage', code: 'INTEGRITY_VIOLATION' },
  'grounding-unresolved': {
    kind: 'usage',
    code: 'GROUNDING_UNRESOLVED',
    hint: 'Run `ambercast run --resolve` to allow AI resolution for grounding misses.',
  },
  'browser-launch-failed': {
    kind: 'environment',
    code: 'BROWSER_LAUNCH_FAILED',
    hint: 'Install Chromium by running `npx playwright install chromium`, then retry.',
  },
  'executor-unsupported': { kind: 'usage', code: 'EXECUTOR_UNSUPPORTED' },
  'ai-executor-unavailable': { kind: 'environment', code: 'AI_EXECUTOR_UNAVAILABLE' },
  'ai-response-invalid': {
    kind: 'environment',
    code: 'AI_RESPONSE_INVALID',
    hint: 'The AI provider returned a response that ambercast could not use. Run the command again. If it keeps failing, check the error details if present, and try another AI provider if you have one.',
  },
  'agentic-step-failed': { kind: 'environment', code: 'AGENTIC_STEP_FAILED' },
  'fs-io-error': { kind: 'environment', code: 'FS_IO_ERROR' },
  'unexpected-crash': { kind: 'environment', code: 'UNEXPECTED_CRASH' },
  interrupted: { kind: 'environment', code: 'INTERRUPTED' },
  'case-aborted': { kind: 'environment', code: 'CASE_ABORTED' },
  'prompt-ambiguous': { kind: 'usage', code: 'PROMPT_AMBIGUOUS' },
  'storage-state-invalid': { kind: 'usage', code: 'STORAGE_STATE_INVALID' },
} as const satisfies Record<ReportableErrorKind, {
  readonly kind: 'usage' | 'environment';
  readonly code: ReportErrorCode;
  readonly hint?: string;
}>;

/**
 * Selects the CLI hint text for a grounding-unresolved failure reason.
 *
 * @remarks `missing` and `recoverable-miss` keep pointing callers at
 * `--resolve`. The four reasons introduced by the first-binding sequence
 * (`no-candidate`, `ambiguous`, `proposal-rejected`, `candidate-changed`)
 * instead point at quoting the UI text in the prompt or running `ambercast
 * heal`, since re-running with `--resolve` alone cannot fix a binding the
 * first-binding sequence already attempted and could not complete.
 *
 * @param reason - The grounding-unresolved reason this run ended with.
 * @param difference - The known stored fingerprint difference, when available.
 * @returns The hint string to attach as `error.details.hint`.
 * @remarks Neighbor-name guidance explains the consequence of resolving again
 * so users can distinguish changing display text from an unexpected record.
 */
export function groundingUnresolvedHint(reason: 'missing' | 'recoverable-miss' | 'no-candidate' |
  'ambiguous' | 'proposal-rejected' | 'candidate-changed', difference?: 'neighbor-names' | 'structure'): string {
  if (reason === 'recoverable-miss' && difference === 'neighbor-names') {
    return 'If that text changes on every run, such as a date or a counter, run `ambercast run --resolve` again; ambercast then stops comparing it for this step. If it should not have changed, check that the page shows the record you expect.';
  }
  switch (reason) {
    case 'missing':
    case 'recoverable-miss':
      return 'Run `ambercast run --resolve` to allow AI resolution for grounding misses.';
    case 'no-candidate':
    case 'ambiguous':
    case 'proposal-rejected':
    case 'candidate-changed':
      return 'Quote the UI text in the prompt or run `ambercast heal` to update the binding.';
  }
}

/**
 * Projects report details for an allowed error kind and scope.
 * Throws for assertion-failed, no-tests-found, port-unavailable, or a
 * schema-forbidden kind/scope pair, matching reportError's precondition.
 * Returns issues only when allowed details fail schema validation; otherwise
 * returns optional details and hint.
 */
export function projectReportErrorDetails(
  error: AmbercastError,
  location: { readonly scope: 'run' } | { readonly scope: 'case'; readonly caseId: string; readonly engine?: string },
): { ok: true; details?: unknown; hint?: string } | { ok: false; issues: readonly string[] } {
  const mapping = REPORT_ERROR_DETAILS[error.kind as ReportableErrorKind];
  if (mapping === undefined) throw new Error(`Error kind ${error.kind} cannot be serialized as a report error.`);
  if ((error.kind === 'interrupted' || error.kind === 'prompt-path-invalid') && location.scope === 'case') {
    throw new Error(`Error kind ${error.kind} cannot be serialized at case scope.`);
  }
  if ((error.kind === 'secret-env-var-collision' || error.kind === 'secret-consent-required' ||
    error.kind === 'secret-syntax-rejected' || error.kind === 'agentic-step-failed' ||
    error.kind === 'case-aborted' || error.kind === 'prompt-ambiguous' || error.kind === 'storage-state-invalid') && location.scope === 'run') {
    throw new Error(`Error kind ${error.kind} cannot be serialized at run scope.`);
  }

  const sourceDetails = error.details;
  let parsed: { success: boolean; data?: unknown; error?: { issues: readonly { path: PropertyKey[]; message: string }[] } } | undefined;
  let fsIoDetails: { partiallyWritten: ('plan' | 'grounding')[] } | undefined;
  let groundingHint: string | undefined;
  let storageStateHint: string | undefined;
  const reportableKind = error.kind as ReportableErrorKind;
  switch (reportableKind) {
    case 'ai-response-invalid':
      if (readRecordField(sourceDetails, 'issues') !== undefined) parsed = AiResponseInvalidDetails.safeParse({
        issues: readRecordField(sourceDetails, 'issues'),
        ...(readRecordField(sourceDetails, 'attempts') === undefined ? {} : { attempts: readRecordField(sourceDetails, 'attempts') }),
      });
      break;
    case 'agentic-step-failed':
      parsed = AgenticStepFailedDetails.safeParse({
        stepId: readRecordField(sourceDetails, 'stepId'), actions: readRecordField(sourceDetails, 'actions'),
        assertions: readRecordField(sourceDetails, 'assertions'), passedAssertions: readRecordField(sourceDetails, 'passedAssertions'),
        failedAssertions: readRecordField(sourceDetails, 'failedAssertions'), targetRejections: readRecordField(sourceDetails, 'targetRejections'),
        ...(readRecordField(sourceDetails, 'lastFailedAssertion') === undefined ? {} : { lastFailedAssertion: readRecordField(sourceDetails, 'lastFailedAssertion') }),
      });
      break;
    case 'secret-literal-rejected':
      parsed = SecretLiteralRejectedDetails.safeParse({ detector: readRecordField(sourceDetails, 'detector'), path: readRecordField(sourceDetails, 'path'),
        ...(readRecordField(sourceDetails, 'attempts') === undefined ? {} : { attempts: readRecordField(sourceDetails, 'attempts') }) });
      break;
    case 'prompt-path-invalid':
      parsed = PromptPathInvalidDetails.safeParse({ path: readRecordField(sourceDetails, 'path'), reason: readRecordField(sourceDetails, 'reason') });
      break;
    case 'secret-env-var-collision':
      parsed = SecretEnvVarCollisionDetails.safeParse({ envVar: readRecordField(sourceDetails, 'envVar'), refs: readRecordField(sourceDetails, 'refs') });
      break;
    case 'secret-consent-required':
      parsed = SecretConsentRequiredDetails.safeParse({ reason: readRecordField(sourceDetails, 'reason'), secrets: readRecordField(sourceDetails, 'secrets') });
      break;
    case 'secret-syntax-rejected':
      parsed = SecretSyntaxRejectedDetails.safeParse({ occurrences: readRecordField(sourceDetails, 'occurrences') });
      break;
    case 'grounding-unresolved': {
      // An empty proposal name and a zero match count remain evidence. The
      // reconstruction retains difference and changedNames when
      // present, alongside verification, so this boundary does not erase the
      // distinction established by run. Absent fields remain absent. Guidance
      // receives the validated difference without changing error policy.
      const candidate = GroundingUnresolvedDetails.safeParse({
        stepId: readRecordField(sourceDetails, 'stepId'), reason: readRecordField(sourceDetails, 'reason'),
        ...(readRecordField(sourceDetails, 'proposalOutcome') === undefined ? {} : { proposalOutcome: readRecordField(sourceDetails, 'proposalOutcome') }),
        ...(readRecordField(sourceDetails, 'proposalRole') === undefined ? {} : { proposalRole: readRecordField(sourceDetails, 'proposalRole') }),
        ...(readRecordField(sourceDetails, 'proposalName') === undefined ? {} : { proposalName: readRecordField(sourceDetails, 'proposalName') }),
        ...(readRecordField(sourceDetails, 'proposalMatchCount') === undefined ? {} : { proposalMatchCount: readRecordField(sourceDetails, 'proposalMatchCount') }),
        ...(readRecordField(sourceDetails, 'rejection') === undefined ? {} : { rejection: readRecordField(sourceDetails, 'rejection') }),
        ...(readRecordField(sourceDetails, 'verification') === undefined ? {} : { verification: readRecordField(sourceDetails, 'verification') }),
        ...(readRecordField(sourceDetails, 'difference') === undefined ? {} : { difference: readRecordField(sourceDetails, 'difference') }),
        ...(readRecordField(sourceDetails, 'changedNames') === undefined ? {} : { changedNames: readRecordField(sourceDetails, 'changedNames') }),
      });
      parsed = candidate;
      if (candidate.success) groundingHint = groundingUnresolvedHint(candidate.data.reason, candidate.data.difference);
      break;
    }
    case 'ai-executor-unavailable':
      if (readRecordField(sourceDetails, 'attempts') !== undefined) parsed = AiExecutorUnavailableDetails.safeParse({ attempts: readRecordField(sourceDetails, 'attempts') });
      break;
    case 'unexpected-crash':
      parsed = UnexpectedCrashDetails.safeParse({ cause: { name: projectCauseName(error.cause) } });
      break;
    case 'executor-unsupported':
      parsed = ExecutorUnsupportedDetails.safeParse({
        target: readRecordField(sourceDetails, 'target'), executor: readRecordField(sourceDetails, 'executor'),
        reason: readRecordField(sourceDetails, 'reason'), missing: readRecordField(sourceDetails, 'missing'),
        ...(readRecordField(sourceDetails, 'surface') === undefined ? {} : { surface: readRecordField(sourceDetails, 'surface') }),
      });
      break;
    case 'browser-launch-failed':
      if (location.scope === 'case' && location.engine !== undefined) {
        const candidate = BrowserLaunchFailedDetails.safeParse({ reason: readRecordField(sourceDetails, 'reason'), engine: readRecordField(sourceDetails, 'engine') });
        parsed = candidate.success && candidate.data.engine === location.engine
          ? candidate : BrowserLaunchFailedDetails.safeParse({ reason: 'launch-failed', engine: location.engine });
      }
      break;
    case 'fs-io-error': {
      const partiallyWritten = readRecordField(sourceDetails, 'partiallyWritten');
      if (location.scope === 'case' && Array.isArray(partiallyWritten) &&
        partiallyWritten.every((artifact): artifact is 'plan' | 'grounding' => artifact === 'plan' || artifact === 'grounding')) {
        fsIoDetails = { partiallyWritten: [...partiallyWritten] };
      }
      break;
    }
    case 'case-aborted':
      parsed = CaseAbortedDetails.safeParse({ reason: readRecordField(sourceDetails, 'reason'), stepId: readRecordField(sourceDetails, 'stepId') });
      break;
    case 'prompt-ambiguous':
      parsed = PromptAmbiguousDetails.safeParse({ ambiguities: readRecordField(sourceDetails, 'ambiguities') });
      break;
    case 'config-invalid': case 'secret-unresolved': case 'target-unresolved': case 'missing-plan':
    case 'stale-ir': case 'integrity-violation': case 'interrupted':
      break;
    case 'storage-state-invalid': {
      const candidate = z.strictObject({ target: z.string(), reason: z.enum(['missing', 'unreadable', 'invalid-json', 'invalid-shape', 'unsupported-content', 'apply-failed']) }).safeParse({ target: readRecordField(sourceDetails, 'target'), reason: readRecordField(sourceDetails, 'reason') });
      parsed = candidate;
      if (candidate.success) storageStateHint = STORAGE_STATE_INVALID_HINTS[candidate.data.reason].replace('{target}', () => candidate.data.target);
      break;
    }
    default:
      assertNever(reportableKind);
  }
  if (parsed && !parsed.success) {
    return { ok: false, issues: parsed.error!.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`) };
  }
  const tableHint = 'hint' in mapping ? mapping.hint : undefined;
  const instanceHint = readRecordField(sourceDetails, 'hint');
  const hint = error.kind === 'storage-state-invalid' && parsed?.success
    ? storageStateHint
    : error.kind === 'grounding-unresolved' && parsed?.success
    ? groundingHint
    : tableHint ?? (typeof instanceHint === 'string' ? instanceHint : undefined);
  return { ok: true, ...(parsed?.success ? { details: parsed.data } : fsIoDetails ? { details: fsIoDetails } : {}),
    ...(hint === undefined ? {} : { hint }) };
}

function assertNever(value: never): never {
  throw new Error('Unreachable error kind: ' + String(value));
}

/**
 * Converts a classified error into a serializable run- or case-scoped report
 * error.
 *
 * @param error - The classified failure to serialize.
 * @param location - The report scope, including a case identifier when needed.
 * @returns The stable report error corresponding to the classified failure.
 * @throws {Error} If the error kind has no report-code correspondence, or if
 * interruption, prompt-path-invalid, or a case-only secret-policy error is
 * requested at an invalid scope. Interruption describes an incomplete batch,
 * while prompt-path-invalid is always raised before any case begins; secret
 * syntax, consent, and environment-key collisions instead retain prompt-level
 * evidence and therefore remain case-only.
 *
 * @remarks
 * Hint selection gives precedence to guidance derived from validated details
 * for `GROUNDING_UNRESOLVED` and `STORAGE_STATE_INVALID`, where the remedy
 * depends on the reason. Otherwise the table supplies the hint when it has
 * one, with a string `error.details.hint` as the fallback. `AI_RESPONSE_INVALID`
 * uses the table because the user's next action is the same on every producer
 * path. When detail validation fails, `reportError` still emits the table
 * hint if one is defined.
 *
 * The eleven existing diagnostic codes construct strict `details` values from normalized
 * producer context; `UNEXPECTED_CRASH` alone reads `error.cause`, never
 * `error.details`. `BROWSER_LAUNCH_FAILED` projects `{ reason, engine }`
 * from source details, validating the reason against its closed three-value
 * vocabulary and the engine against the resolved engine passed through the
 * case location.
 *
 * If the source details are invalid or name a different engine, the report
 * rebuilds `details` with reason `launch-failed` and the case location's
 * resolved engine. The report omits `details` only when the location has no
 * resolved engine or the fallback fails validation. The table hint is present
 * either way.
 * The case location keeps `engine` as a string so this
 * report-layer boundary does not depend on the browser-port vocabulary.
 *
 * A malformed or unexpected producer details shape is omitted defensively
 * rather than causing report construction to throw.
 *
 * The three secret-policy detail shapes are validated here before projection,
 * so malformed error context cannot widen the public report contract or leak
 * a value. `partiallyWritten` is extracted only for a case-scoped `FS_IO_ERROR`.
 * Report schemas reject that field on every other branch, and this conversion
 * otherwise omits `AmbercastError.details`, so preserving validated storage
 * evidence here is required rather than optional metadata.
 */
export function reportError(error: AmbercastError, location: { readonly scope: 'run' }): ReportError;
export function reportError(error: AmbercastError, location: { readonly scope: 'case'; readonly caseId: string; readonly engine?: string }): ReportError;
export function reportError(
  error: AmbercastError,
  location: { readonly scope: 'run' } | { readonly scope: 'case'; readonly caseId: string; readonly engine?: string },
): ReportError {
  const projected = projectReportErrorDetails(error, location);
  const details = REPORT_ERROR_DETAILS[error.kind as ReportableErrorKind];
  if (details === undefined) throw new Error(`Error kind ${error.kind} cannot be serialized as a report error.`);
  const fields = projected.ok
    ? { ...(projected.hint === undefined ? {} : { hint: projected.hint }), ...(projected.details === undefined ? {} : { details: projected.details }) }
    : (() => {
      const instanceHint = readRecordField(error.details, 'hint');
      const hint = 'hint' in details ? details.hint : typeof instanceHint === 'string' ? instanceHint : undefined;
      return hint === undefined ? {} : { hint };
    })();
  return (location.scope === 'run'
    ? { scope: location.scope, ...details, message: error.message, ...fields }
    : { scope: location.scope, ...details, caseId: location.caseId, message: error.message, ...fields }) as ReportError;
}
