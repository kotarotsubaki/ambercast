import { describe, expect, it, vi } from 'vitest';
import { StorageStateInvalidError } from '#core/errors/storage-state-invalid-error.js';
import { STORAGE_STATE_DIAGNOSTICS, STORAGE_STATE_MARKERS } from '../../support/storage-state-report-contract.js';
import { assertNoSecretDisclosure } from '../../support/report-assertions.js';
import { groundingHints } from '../../support/grounding-hints.js';

describe('issue 754 safe storage-state diagnostics', () => {
  it('preserves replacement tokens in the error message and hint', () => {
    const target = "member$&$$$`$'";
    const { message, hint } = STORAGE_STATE_DIAGNOSTICS[0];
    const error = new StorageStateInvalidError(target, 'missing');
    expect.soft(error.message).toBe(message.replace('member', () => target));
    expect(errorMapping.projectReportErrorDetails(error, { scope: 'case', caseId: 'case-a' })).toEqual({
      ok: true, details: { target, reason: 'missing' }, hint: hint.replace('member', () => target),
    });
  });
  it.each(STORAGE_STATE_DIAGNOSTICS)('constructs the fixed $reason message without a cause', ({ reason, message }) => {
    const error = new StorageStateInvalidError('member', reason);
    expect(error.message).toBe(message);
    expect(error.cause).toBeUndefined();
  });
  it.each(STORAGE_STATE_DIAGNOSTICS)('selects the fixed $reason hint independently of the message', ({ reason, hint }) => {
    const error = new ClassifiedError('storage-state-invalid' as ErrorKind, 'Safe synthetic diagnostic.', { target: 'member', reason });
    expect(errorMapping.projectReportErrorDetails(error, { scope: 'case', caseId: 'case-a' })).toEqual({
      ok: true, details: { target: 'member', reason }, hint,
    });
  });
  it.each(STORAGE_STATE_DIAGNOSTICS)('discards additional sensitive details for $reason even in debug mode', ({ reason }) => {
    vi.stubEnv('AMBERCAST_DEBUG', '1');
    try {
      // Projection is a disclosure boundary even when an upstream adapter adds diagnostics.
      const error = new ClassifiedError('storage-state-invalid' as ErrorKind, 'Saved state could not be loaded.',
        { target: 'member', reason, ...STORAGE_STATE_MARKERS, cause: Object.values(STORAGE_STATE_MARKERS).join(' ') });
      const mapped = errorMapping.reportError(error, { scope: 'case', caseId: 'case-a' });
      expect(mapped).toHaveProperty('details', { target: 'member', reason });
      assertNoSecretDisclosure({ secrets: STORAGE_STATE_MARKERS, report: mapped });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each(STORAGE_STATE_DIAGNOSTICS)('maps $reason to fixed message and hint', ({ reason, message, hint }) => {
    const error = new StorageStateInvalidError('member', reason);
    expect(error.kind).toBe('storage-state-invalid');
    expect(error.message).toBe(message);
    expect(error.details).toEqual({ target: 'member', reason });
    expect(error.cause).toBeUndefined();
    const mapped = errorMapping.reportError(error as unknown as AmbercastError, { scope: 'case', caseId: 'case-a' });
    expect(mapped).toEqual({ scope: 'case', caseId: 'case-a', kind: 'usage', code: 'STORAGE_STATE_INVALID',
      message, hint, details: { target: 'member', reason } });
    expect(ReportError.parse(mapped)).toEqual(mapped);
    assertNoSecretDisclosure({ secrets: STORAGE_STATE_MARKERS, report: mapped });
  });
  it.each(STORAGE_STATE_DIAGNOSTICS)('rejects run-scope projection for $reason', ({ reason }) => {
    const error = new StorageStateInvalidError('member', reason) as unknown as AmbercastError;
    expect(() => errorMapping.projectReportErrorDetails(error, { scope: 'run' })).toThrow();
    expect(() => errorMapping.reportError(error, { scope: 'run' })).toThrow();
  });
});
import { AmbercastError, type ErrorKind } from '#core/errors/types.js';
import * as errorMapping from '#report/error-mapping.js';
import { InterruptedError } from '#core/errors/interrupted-error.js';
import { FsIoError } from '#core/errors/fs-io-error.js';
import { BrowserLaunchFailedError } from '#core/errors/browser-launch-failed-error.js';
import { AiExecutorUnavailableError } from '#core/errors/ai-executor-unavailable-error.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { GroundingUnresolvedError } from '#core/errors/grounding-unresolved-error.js';
import { UnexpectedCrashError } from '#core/errors/unexpected-crash-error.js';
import { assertNoLiteralSecrets } from '#usecases/generator-secret-policy.js';
import { ReportError } from '#report/schema.js';
import { CAUSE_NAMES } from './cause-name-fixtures.js';
import { CaseAbortedError, type CaseAbortReason } from '#core/errors/case-aborted-error.js';
import { PromptAmbiguousError } from '#core/errors/prompt-ambiguous-error.js';
import { SecretConsentRequiredError } from '#core/errors/secret-consent-required-error.js';
import { CaseAbortedDetails, PromptAmbiguousDetails } from '#report/schema.js';

const BROWSER_LAUNCH_FAILED_HINT = 'Install Chromium by running `npx playwright install chromium`, then retry.';

describe('grounding diagnostics mapping', () => {
  const diagnostics = { proposalOutcome: 'found', proposalRole: 'button', proposalName: '', proposalMatchCount: 0, rejection: 'not-unique', verification: 'element-not-found' } as const;
  it.each([
    diagnostics,
    ...Object.entries(diagnostics).map(([key, value]) => ({ [key]: value })),
    {},
  ])('TEST-DIAG-1 carries precisely the supplied optional diagnostics: %j', (optional) => {
    const details = { stepId: 'submit', reason: 'proposal-rejected' as const, ...optional };
    const error = new GroundingUnresolvedError('The proposed target cannot be used.', details);
    const mapped = errorMapping.reportError(error, { scope: 'case', caseId: 'login' });
    expect(mapped).toEqual({ scope: 'case', kind: 'usage', code: 'GROUNDING_UNRESOLVED', caseId: 'login', message: error.message,
      hint: 'rejection' in optional && 'proposalMatchCount' in optional ? groundingHints.zero : groundingHints.fallback, details });
    expect(ReportError.parse(mapped)).toEqual(mapped);
  });
  it.each(['missing', 'recoverable-miss', 'no-candidate', 'ambiguous', 'proposal-rejected', 'candidate-changed'] as const)(
    'TEST-DIAG-2 preserves message and hint selection for %s', (reason) => {
      const error = new GroundingUnresolvedError('The target is unavailable.', { stepId: 'submit', reason });
      expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login' })).toEqual({
        scope: 'case', kind: 'usage', code: 'GROUNDING_UNRESOLVED', caseId: 'login', message: error.message,
        details: { stepId: 'submit', reason },
        hint: reason === 'missing' || reason === 'recoverable-miss'
          ? 'Run `ambercast run --resolve` to allow AI resolution for grounding misses.'
          : reason === 'no-candidate' || reason === 'ambiguous' ? groundingHints.identify : groundingHints.fallback,
      });
    },
  );
});

describe('TEST-621-1 / TEST-637-1 grounding hint precedence', () => {
  const reasons = ['missing', 'recoverable-miss', 'no-candidate', 'ambiguous', 'proposal-rejected', 'candidate-changed'] as const;
  const rejections = [undefined, 'not-unique', 'role-mismatch', 'fingerprint-unavailable', 'snapshot-invalid'] as const;
  const counts = [undefined, 0, 1, 2];
  const verifications = [undefined, 'fingerprint-mismatch', 'element-not-found', 'ambiguous-match', 'snapshot-invalid', 'secret-contaminated'] as const;

  describe.each(reasons)('%s', (reason) => {
    const cases = rejections.flatMap(rejection => counts.flatMap(proposalMatchCount =>
      verifications.map(verification => ({ rejection, proposalMatchCount, verification }))));
    it.each(cases)('selects the first applicable hint for %j', (evidence) => {
      const details = { stepId: 'submit', reason, ...Object.fromEntries(Object.entries(evidence).filter(([, value]) => value !== undefined)) };
      const { rejection, proposalMatchCount, verification } = evidence;
      const expected = {
        missing: groundingHints.resolve,
        'recoverable-miss': groundingHints.resolve,
        'no-candidate': groundingHints.identify,
        ambiguous: groundingHints.identify,
        'candidate-changed': ['fingerprint-mismatch', 'element-not-found'].includes(verification ?? '')
          ? groundingHints.candidateChanged : groundingHints.fallback,
        'proposal-rejected': rejection === 'role-mismatch' ? groundingHints.role
          : rejection === 'not-unique' && proposalMatchCount === 0 ? groundingHints.zero : groundingHints.fallback,
      };
      const error = new ClassifiedError('grounding-unresolved', 'Binding stopped.', details);
      expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login' })).toMatchObject({ hint: expected[reason] });
    });
  });

  it.each([
    [{ reason: 'no-candidate', suggestedFix: 'make-target-unique' }, groundingHints.unique],
    [{ reason: 'ambiguous', suggestedFix: 'specify-element-kind' }, groundingHints.kind],
    [{ reason: 'no-candidate', suggestedFix: 'check-page-state' }, groundingHints.identify],
    [{ reason: 'ambiguous', suggestedFix: 'check-page-state' }, groundingHints.identify],
    [{ reason: 'missing', suggestedFix: 'make-target-unique' }, groundingHints.resolve],
    [{ reason: 'recoverable-miss', suggestedFix: 'specify-element-kind' }, groundingHints.resolve],
    [{ reason: 'candidate-changed', verification: 'fingerprint-mismatch', suggestedFix: 'make-target-unique' }, groundingHints.candidateChanged],
    [{ reason: 'candidate-changed', suggestedFix: 'specify-element-kind' }, groundingHints.fallback],
    [{ reason: 'proposal-rejected', rejection: 'role-mismatch', proposalMatchCount: 2, suggestedFix: 'specify-element-kind' }, groundingHints.role],
    [{ reason: 'proposal-rejected', rejection: 'not-unique', suggestedFix: 'make-target-unique' }, groundingHints.fallback],
    [{ reason: 'proposal-rejected', rejection: 'not-unique', proposalMatchCount: 0, suggestedFix: 'make-target-unique' }, groundingHints.zero],
    [{ reason: 'proposal-rejected', rejection: 'not-unique', proposalMatchCount: 1, suggestedFix: 'specify-element-kind' }, groundingHints.fallback],
    [{ reason: 'proposal-rejected', rejection: 'not-unique', proposalMatchCount: 2, suggestedFix: 'make-target-unique' }, groundingHints.unique],
    [{ reason: 'proposal-rejected', rejection: 'not-unique', proposalMatchCount: 2, suggestedFix: 'specify-element-kind' }, groundingHints.kind],
    [{ reason: 'proposal-rejected', rejection: 'not-unique', proposalMatchCount: 0, suggestedFix: 'check-page-state' }, groundingHints.zero],
    [{ reason: 'proposal-rejected', rejection: 'not-unique', proposalMatchCount: 1, suggestedFix: 'check-page-state' }, groundingHints.fallback],
    [{ reason: 'proposal-rejected', rejection: 'not-unique', proposalMatchCount: 2, suggestedFix: 'check-page-state' }, groundingHints.role],
    [{ reason: 'proposal-rejected', rejection: 'not-unique', proposalMatchCount: 3, suggestedFix: 'check-page-state' }, groundingHints.role],
  ] as const)('applies suggestedFix precedence for %j', (evidence, hint) => {
    const error = new ClassifiedError('grounding-unresolved', 'Binding stopped.', { stepId: 'submit', ...evidence });
    expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login' })).toMatchObject({ hint });
  });

  it('keeps the table default when an invalid recommendation drops the details', () => {
    const error = new ClassifiedError('grounding-unresolved', 'Binding stopped.', {
      stepId: 'submit', reason: 'no-candidate', suggestedFix: 'unknown-remedy',
    });
    const mapped = errorMapping.reportError(error, { scope: 'case', caseId: 'login' });
    expect(mapped.hint).toBe(groundingHints.resolve);
    expect(mapped).not.toHaveProperty('details');
  });
});

const INVALID_RESPONSE_HINT = "The AI provider returned a response that ambercast could not use. Run the command again. If it keeps failing, check the error details if present, and try another AI provider if you have one.";

const EXPECTED_REPORT_ERROR_DETAILS = {
  'storage-state-invalid': { kind: 'usage', code: 'STORAGE_STATE_INVALID' },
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
  'grounding-unresolved': { kind: 'usage', code: 'GROUNDING_UNRESOLVED', hint: 'Run `ambercast run --resolve` to allow AI resolution for grounding misses.' },
  'browser-launch-failed': { kind: 'environment', code: 'BROWSER_LAUNCH_FAILED', hint: BROWSER_LAUNCH_FAILED_HINT },
  'executor-unsupported': { kind: 'usage', code: 'EXECUTOR_UNSUPPORTED' },
  'ai-executor-unavailable': { kind: 'environment', code: 'AI_EXECUTOR_UNAVAILABLE' },
  'agentic-step-failed': { kind: 'environment', code: 'AGENTIC_STEP_FAILED' },
  'ai-response-invalid': { kind: 'environment', code: 'AI_RESPONSE_INVALID', hint: INVALID_RESPONSE_HINT },
  'fs-io-error': { kind: 'environment', code: 'FS_IO_ERROR' },
  'unexpected-crash': { kind: 'environment', code: 'UNEXPECTED_CRASH' },
  'interrupted': { kind: 'environment', code: 'INTERRUPTED' },
  'case-aborted': { kind: 'environment', code: 'CASE_ABORTED' },
  'prompt-ambiguous': { kind: 'usage', code: 'PROMPT_AMBIGUOUS' },
} as const;

type ReportableErrorKind = keyof typeof EXPECTED_REPORT_ERROR_DETAILS;

const REPORTABLE_ERROR_DETAILS = Object.entries(EXPECTED_REPORT_ERROR_DETAILS) as ReadonlyArray<readonly [
  ReportableErrorKind,
  (typeof EXPECTED_REPORT_ERROR_DETAILS)[ReportableErrorKind],
]>;

class ClassifiedError extends AmbercastError {
  readonly kind: ErrorKind;

  constructor(kind: ErrorKind, message: string, details?: Record<string, unknown>) {
    super(message, details);
    this.kind = kind;
  }
}

describe('REPORT_ERROR_DETAILS', () => {
  const issues = [{ code: 'invalid-json', path: [] }];
  const attempts = [{ attempt: 1, code: 'AI_RESPONSE_INVALID' }];
  const shapes = [
    { label: 'missing issues', source: {}, projected: undefined },
    { label: 'empty issues', source: { issues: [] }, projected: { issues: [] } },
    { label: 'valid issues', source: { issues }, projected: { issues } },
    { label: 'valid issues and attempts', source: { issues, attempts }, projected: { issues, attempts } },
    { label: 'invalid issues', source: { issues: null }, projected: undefined },
    { label: 'invalid attempts', source: { issues, attempts: 'invalid' }, projected: undefined },
  ];

  describe.each([{ scope: 'run' }, { scope: 'case', caseId: 'case-a' }] as const)('$scope scope', (location) => {
    describe.each([false, true])('competing hint: %s', (competingHint) => {
      it.each(shapes)('uses the fixed invalid-response hint with $label', ({ source, projected }) => {
        const error = new ClassifiedError('ai-response-invalid', 'invalid response', {
          ...source,
          ...(competingHint ? { hint: 'instance hint' } : {}),
        });
        const report = location.scope === 'run'
          ? errorMapping.reportError(error, location)
          : errorMapping.reportError(error, location);
        const { hint, ...diagnostic } = report;
        expect(diagnostic).toStrictEqual({
          ...location, kind: 'environment', code: 'AI_RESPONSE_INVALID', message: 'invalid response',
          ...(projected === undefined ? {} : { details: projected }),
        });
        expect(hint).toBe(INVALID_RESPONSE_HINT);
      });
    });
  });

  it('exports the complete stable ErrorKind-to-report-kind-and-code mapping', () => {
    expect(errorMapping.REPORT_ERROR_DETAILS).toEqual(EXPECTED_REPORT_ERROR_DETAILS);
  });

  it('places a supplied hint before projected details in report errors', () => {
    const error = new SecretConsentRequiredError('Secret consent is required.', {
      reason: 'consent-required',
      secrets: [{ name: 'API_TOKEN', stepId: 'step-a', envVar: 'AMBERCAST_SECRET_API_TOKEN', reason: 'required' }],
      hint: 'Allow the secret before retrying.',
    });
    const keys = Object.keys(errorMapping.reportError(error, { scope: 'case', caseId: 'case-a' }));

    expect(keys).toContain('hint');
    expect(keys).toContain('details');
    expect(keys.indexOf('hint')).toBeLessThan(keys.indexOf('details'));
  });
});

const CASE_ABORT_REASONS = [
  'run-reference-invalid', 'run-value-missing', 'secret-fill-incomplete',
  'agentic-no-terminal-evidence', 'agentic-coverage-inexact', 'agentic-proof-invalid',
  'grounding-secret-contaminated', 'grounding-snapshot-invalid',
] as const satisfies readonly CaseAbortReason[];
// This independent oracle detects matching omissions in core and schema.
const OWNER_APPROVED_REASONS = [
  'run-reference-invalid', 'run-value-missing', 'secret-fill-incomplete',
  'agentic-no-terminal-evidence', 'agentic-coverage-inexact', 'agentic-proof-invalid',
  'grounding-secret-contaminated', 'grounding-snapshot-invalid',
] as const;

describe('issue 540 diagnostic projection', () => {
  it('keeps the three independently maintained abort-reason sets equal', () => {
    const schemaReasons = CaseAbortedDetails.shape.reason.options;
    expect(new Set(CASE_ABORT_REASONS)).toEqual(new Set(schemaReasons));
    expect(new Set(schemaReasons)).toEqual(new Set(OWNER_APPROVED_REASONS));
    expect(new Set(CASE_ABORT_REASONS)).toEqual(new Set(OWNER_APPROVED_REASONS));
  });

  it.each(CASE_ABORT_REASONS)('reports a case abort with reason %s and its step', (reason) => {
    const error = new CaseAbortedError('case stopped', reason, 'step-a');
    const location = { scope: 'case' as const, caseId: 'case-a' };
    const projected = errorMapping.projectReportErrorDetails(error, location);
    expect(projected).toEqual({ ok: true, details: { reason, stepId: 'step-a' } });
    expect(errorMapping.reportError(error, location)).toEqual({
      scope: 'case', caseId: 'case-a', kind: 'environment', code: 'CASE_ABORTED',
      message: 'case stopped', details: { reason, stepId: 'step-a' },
    });
    expect(() => errorMapping.reportError(error, { scope: 'run' })).toThrow();
    expect(() => errorMapping.projectReportErrorDetails(error, { scope: 'run' })).toThrow();
  });

  it('reports prompt ambiguity at case scope and rejects a zero count', () => {
    const location = { scope: 'case' as const, caseId: 'case-a' };
    const error = new PromptAmbiguousError('ambiguous prompt', 2);
    expect(errorMapping.projectReportErrorDetails(error, location)).toEqual({ ok: true, details: { ambiguities: 2 } });
    expect(errorMapping.reportError(error, location)).toEqual({
      scope: 'case', caseId: 'case-a', kind: 'usage', code: 'PROMPT_AMBIGUOUS',
      message: error.message, details: { ambiguities: 2 },
    });
    expect(PromptAmbiguousDetails.safeParse({ ambiguities: 0 }).success).toBe(false);
    const broken = new PromptAmbiguousError('ambiguous prompt', 0);
    const projection = errorMapping.projectReportErrorDetails(broken, location);
    expect(projection.ok).toBe(false);
    if (!projection.ok) expect(projection.issues.length).toBeGreaterThan(0);
    expect(errorMapping.reportError(broken, location)).not.toHaveProperty('details');
    expect(() => errorMapping.reportError(error, { scope: 'run' })).toThrow();
    expect(() => errorMapping.projectReportErrorDetails(error, { scope: 'run' })).toThrow();
  });

  it.each([
    new ClassifiedError('agentic-step-failed', 'bad step', { actions: 0, assertions: 0, passedAssertions: 0, failedAssertions: 0, targetRejections: 0 }),
    new CaseAbortedError('bad reason', 'unknown' as CaseAbortReason, 'step-a'),
  ])('exposes invalid details to tests while production reporting omits them', (error) => {
    const location = { scope: 'case' as const, caseId: 'case-a' };
    const projection = errorMapping.projectReportErrorDetails(error, location);
    expect(projection.ok).toBe(false);
    if (!projection.ok) expect(projection.issues.length).toBeGreaterThan(0);
    expect(errorMapping.reportError(error, location)).not.toHaveProperty('details');
  });

  it.each(['assertion-failed', 'no-tests-found', 'port-unavailable'] as const)('rejects non-reportable kind %s', (kind) => {
    expect(() => errorMapping.projectReportErrorDetails(new ClassifiedError(kind, 'not reportable'), { scope: 'run' })).toThrow();
  });

  it('returns an allowed error without optional diagnostics when none are available', () => {
    const error = new ClassifiedError('config-invalid', 'Configuration failed.');
    expect(errorMapping.projectReportErrorDetails(error, { scope: 'run' })).toEqual({ ok: true });
  });

  it('returns the allowed hint separately from details', () => {
    const error = new ClassifiedError('config-invalid', 'Configuration failed.', { hint: 'Check configuration.' });
    expect(errorMapping.projectReportErrorDetails(error, { scope: 'run' })).toEqual({ ok: true, hint: 'Check configuration.' });
  });

  it.each([
    ['interrupted', { scope: 'case' as const, caseId: 'case-a' }],
    ['prompt-path-invalid', { scope: 'case' as const, caseId: 'case-a' }],
    ['agentic-step-failed', { scope: 'run' as const }],
    ['secret-env-var-collision', { scope: 'run' as const }],
    ['secret-consent-required', { scope: 'run' as const }],
    ['secret-syntax-rejected', { scope: 'run' as const }],
  ] as const)('throws for schema-forbidden %s scope before attempting detail projection', (kind, location) => {
    expect(() => errorMapping.projectReportErrorDetails(new ClassifiedError(kind, 'not allowed'), location)).toThrow();
  });
});

describe('reportError', () => {
  it('keeps agentic failure case-scoped and projects completed-call diagnostics', () => {
    const error = new ClassifiedError('agentic-step-failed', 'The AI-directed interaction did not complete successfully.', {
      stepId: 'recorded-ai', actions: 1, assertions: 2, passedAssertions: 1,
      failedAssertions: 1, targetRejections: 0,
      lastFailedAssertion: { check: 'text-visible', expected: 'Text "X" is visible.' },
      ignored: 'private',
    });
    expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login' })).toEqual({
      scope: 'case', kind: 'environment', code: 'AGENTIC_STEP_FAILED', caseId: 'login',
      message: error.message,
      details: {
        stepId: 'recorded-ai', actions: 1, assertions: 2, passedAssertions: 1,
        failedAssertions: 1, targetRejections: 0,
        lastFailedAssertion: { check: 'text-visible', expected: 'Text "X" is visible.' },
      },
    });
    expect(() => errorMapping.reportError(error, { scope: 'run' }))
      .toThrow('Error kind agentic-step-failed cannot be serialized at run scope.');
  });
  it('round-trips case-scoped grounding-unresolved details through the report schema', () => {
    const error = new GroundingUnresolvedError('No cached grounding is available.', {
      stepId: 'sign-in', reason: 'recoverable-miss',
    });

    expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login' })).toEqual({
      scope: 'case', kind: 'usage', code: 'GROUNDING_UNRESOLVED', caseId: 'login',
      message: error.message, hint: 'Run `ambercast run --resolve` to allow AI resolution for grounding misses.',
      details: { stepId: 'sign-in', reason: 'recoverable-miss' },
    });
  });
  it.each(REPORTABLE_ERROR_DETAILS.filter(([kind]) => kind !== 'interrupted' && kind !== 'prompt-path-invalid' && kind !== 'storage-state-invalid'))('serializes a %s classified error at case scope', (kind, details) => {
    const error = new ClassifiedError(kind as ErrorKind, `The ${kind} failure occurred.`);

    expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login-succeeds' })).toEqual({
      scope: 'case',
      ...details,
      caseId: 'login-succeeds',
      message: error.message,
      ...(kind === 'grounding-unresolved' ? { hint: 'Run `ambercast run --resolve` to allow AI resolution for grounding misses.' } : {}),
      ...(kind === 'browser-launch-failed' ? { hint: BROWSER_LAUNCH_FAILED_HINT } : {}),
      ...(kind === 'unexpected-crash' ? { details: { cause: { name: 'Error' } } } : {}),
    });
  });

  it('serializes a classified error at run scope without a case identifier', () => {
    const error = new ClassifiedError('browser-launch-failed', 'Chromium could not launch.');

    expect(errorMapping.reportError(error, { scope: 'run' })).toEqual({
      scope: 'run',
      kind: 'environment',
      code: 'BROWSER_LAUNCH_FAILED',
      message: 'Chromium could not launch.',
      hint: BROWSER_LAUNCH_FAILED_HINT,
    });
  });

  it('throws when an unmapped and unreportable assertion-failed error is serialized', () => {
    const error = new ClassifiedError('assertion-failed', 'The assertion did not hold.');

    expect(() => errorMapping.reportError(error, { scope: 'run' }))
      .toThrow('Error kind assertion-failed cannot be serialized as a report error.');
  });

  it('serializes interruption only at run scope', () => {
    const error = new InterruptedError();

    expect(errorMapping.reportError(error, { scope: 'run' })).toMatchObject({
      scope: 'run', kind: 'environment', code: 'INTERRUPTED',
    });
    expect(() => errorMapping.reportError(error, { scope: 'case', caseId: 'case-a' })).toThrow();
  });

  it('serializes prompt-path-invalid only at run scope', () => {
    const error = new ClassifiedError('prompt-path-invalid', 'The selected prompt path is not an eligible .test.md file.');

    expect(errorMapping.reportError(error, { scope: 'run' })).toMatchObject({
      scope: 'run', kind: 'usage', code: 'PROMPT_PATH_INVALID',
    });
    expect(() => errorMapping.reportError(error, { scope: 'case', caseId: 'case-a' })).toThrow();
  });

  it.each([
    { partiallyWritten: [] },
    { partiallyWritten: ['plan'] },
    { partiallyWritten: ['grounding'] },
    { partiallyWritten: ['plan', 'grounding'] },
  ] as const)('preserves valid FsIoError partial-write evidence $partiallyWritten at case scope', ({ partiallyWritten }) => {
    const error = new FsIoError('write failed', { partiallyWritten });

    expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login-succeeds' })).toEqual({
      scope: 'case',
      kind: 'environment',
      code: 'FS_IO_ERROR',
      caseId: 'login-succeeds',
      message: 'write failed',
      details: { partiallyWritten: [...partiallyWritten] },
    });
  });

  it('omits details when an FsIoError has no partiallyWritten evidence', () => {
    const error = new FsIoError('write failed');

    expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login-succeeds' })).toEqual({
      scope: 'case',
      kind: 'environment',
      code: 'FS_IO_ERROR',
      caseId: 'login-succeeds',
      message: 'write failed',
    });
  });

  it.each([
    { partiallyWritten: 'plan' },
    { partiallyWritten: ['cache'] },
    { partiallyWritten: ['plan', 'cache'] },
    { partiallyWritten: [1] },
  ])('omits the entire details object for invalid FsIoError partiallyWritten evidence $partiallyWritten', ({ partiallyWritten }) => {
    const error = new FsIoError('write failed', { partiallyWritten });

    expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login-succeeds' })).toEqual({
      scope: 'case',
      kind: 'environment',
      code: 'FS_IO_ERROR',
      caseId: 'login-succeeds',
      message: 'write failed',
    });
  });

  it('omits FsIoError details at run scope', () => {
    const error = new FsIoError('write failed', { partiallyWritten: ['plan'] });

    expect(errorMapping.reportError(error, { scope: 'run' })).toEqual({
      scope: 'run',
      kind: 'environment',
      code: 'FS_IO_ERROR',
      message: 'write failed',
    });
  });

  it('never adds details to a non-fs-io error even if its runtime shape carries them', () => {
    const error = new ClassifiedError('config-invalid', 'configuration failed', {
      partiallyWritten: ['plan'],
    });

    expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login-succeeds' })).toEqual({
      scope: 'case',
      kind: 'usage',
      code: 'CONFIG_INVALID',
      caseId: 'login-succeeds',
      message: 'configuration failed',
    });
  });

  it.each(REPORTABLE_ERROR_DETAILS.filter(([kind]) => kind !== 'storage-state-invalid'))('copies a string hint for every reportable %s scope and code', (kind) => {
    const error = new ClassifiedError(kind as ErrorKind, 'failed', { hint: 'Use the documented remediation.' });
    const location = kind === 'interrupted' || kind === 'prompt-path-invalid' ? { scope: 'run' as const } : { scope: 'case' as const, caseId: 'case-a' };

    expect(errorMapping.reportError(error, location as never)).toMatchObject({
      hint: kind === 'grounding-unresolved'
        ? 'Run `ambercast run --resolve` to allow AI resolution for grounding misses.'
        : kind === 'browser-launch-failed' ? BROWSER_LAUNCH_FAILED_HINT
        : kind === 'ai-response-invalid' ? INVALID_RESPONSE_HINT : 'Use the documented remediation.',
    });
  });

  it.each(['executable-missing', 'launch-failed'] as const)('projects matching browser-launch %s reason and engine unchanged', (reason) => {
    const error = new BrowserLaunchFailedError('browser failed', {
      reason, engine: 'chromium', ignored: 'not reportable',
    });

    expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login-succeeds', engine: 'chromium' })).toEqual({
      scope: 'case', kind: 'environment', code: 'BROWSER_LAUNCH_FAILED', caseId: 'login-succeeds',
      message: 'browser failed', hint: BROWSER_LAUNCH_FAILED_HINT,
      details: { reason, engine: 'chromium' },
    });
  });

  it.each([
    [{ reason: 'other', engine: 'chromium' }, 'an unrecognized reason'],
    [{ reason: 'executable-missing', engine: 'firefox' }, 'a mismatched engine'],
  ] as const)('falls back to launch-failed for browser-launch details with %s', (sourceDetails, _description) => {
    const error = new ClassifiedError('browser-launch-failed', 'browser failed', sourceDetails);

    expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login-succeeds', engine: 'chromium' })).toEqual({
      scope: 'case', kind: 'environment', code: 'BROWSER_LAUNCH_FAILED', caseId: 'login-succeeds',
      message: 'browser failed', hint: BROWSER_LAUNCH_FAILED_HINT,
      details: { reason: 'launch-failed', engine: 'chromium' },
    });
  });

  it('omits browser-launch details but retains the fixed hint without a resolved engine', () => {
    const error = new ClassifiedError('browser-launch-failed', 'browser failed', { reason: 'executable-missing', engine: 'chromium' });

    expect(errorMapping.reportError(error, { scope: 'case', caseId: 'login-succeeds' })).toEqual({
      scope: 'case', kind: 'environment', code: 'BROWSER_LAUNCH_FAILED', caseId: 'login-succeeds',
      message: 'browser failed', hint: BROWSER_LAUNCH_FAILED_HINT,
    });
  });

  it.each([
    { scope: 'run' as const },
    { scope: 'case' as const, caseId: 'login-succeeds', engine: 'chromium' },
  ])('uses the byte-fixed browser-launch hint at every scope even when the error supplies its own hint', (location) => {
    const error = new ClassifiedError('browser-launch-failed', 'browser failed', {
      reason: 'launch-failed', engine: 'chromium', hint: 'instance hint must not win',
    });

    expect(errorMapping.reportError(error, location as never).hint).toBe(BROWSER_LAUNCH_FAILED_HINT);
  });

  it.each([
    [new AiResponseInvalidError('invalid response', { issues: [{ code: 'invalid-json', path: [] }], attempts: [{ attempt: 1, code: 'AI_RESPONSE_INVALID' }] }), { issues: [{ code: 'invalid-json', path: [] }], attempts: [{ attempt: 1, code: 'AI_RESPONSE_INVALID' }] }],
    [new ClassifiedError('secret-literal-rejected', 'literal', { detector: 'credential-prefix-sk', path: 'generatorMeta.apiKey', attempts: [] }), { detector: 'credential-prefix-sk', path: 'generatorMeta.apiKey', attempts: [] }],
    [new AiExecutorUnavailableError('unavailable', { attempts: [] }), { attempts: [] }],
    [new ClassifiedError('prompt-path-invalid', 'invalid path', { path: '/abs/outside.md', reason: 'outside-test-dir' }), { path: '/abs/outside.md', reason: 'outside-test-dir' }],
  ] as const)('projects normalized details for %s', (error, details) => {
    const report = errorMapping.reportError(error, { scope: 'run' });
    expect(report).toMatchObject({ details });
    expect(ReportError.safeParse(report).success).toBe(true);
  });

  it.each([
    ['secret-env-var-collision', { envVar: 'AMBERCAST_SECRET_API_TOKEN', refs: ['{{secrets.API_TOKEN}}', '{{secrets.api_token}}'] }],
    ['secret-consent-required', { reason: 'consent-required', secrets: [{ name: 'API_TOKEN', stepId: 'fill-token', envVar: 'AMBERCAST_SECRET_API_TOKEN', reason: 'API_TOKEN requires consent.' }] }],
    ['secret-syntax-rejected', { occurrences: [{ kind: 'reference', line: 2, column: 8 }] }],
  ] as const)('projects valid %s details at case scope', (kind, details) => {
    const report = errorMapping.reportError(new ClassifiedError(kind, 'secret policy rejected', details), { scope: 'case', caseId: 'case-a' });

    expect(report).toMatchObject({ details });
    expect(ReportError.safeParse(report).success).toBe(true);
    expect(() => errorMapping.reportError(new ClassifiedError(kind, 'secret policy rejected', details), { scope: 'run' })).toThrow();
  });

  it('projects an unexpected crash cause name from error.cause rather than details', () => {
    class AbortFailure extends Error { override name = 'AbortError'; }
    const error = new UnexpectedCrashError('crashed', { cause: { name: 'wrong-source' } }, { cause: new AbortFailure('aborted') });

    expect(errorMapping.reportError(error, { scope: 'run' })).toMatchObject({ details: { cause: { name: 'AbortError' } } });
    expect(errorMapping.projectCauseName(new Error('plain'))).toBe('Error');
    expect(errorMapping.projectCauseName({})).toBe('Error');
    expect(errorMapping.projectCauseName(undefined)).toBe('Error');
  });

  it.each(CAUSE_NAMES)('projects the allowlisted %s Error name', (name) => {
    const cause = Object.assign(new Error('crashed'), { name });

    expect(errorMapping.projectCauseName(cause)).toBe(name);
  });

  it('falls back for a plain object that mimics an allowlisted Error name', () => {
    expect(errorMapping.projectCauseName({ name: 'TypeError' })).toBe('Error');
  });

  it('projects a missing unexpected-crash cause as the generic Error detail', () => {
    const error = new UnexpectedCrashError('crashed');

    expect(errorMapping.reportError(error, { scope: 'run' }))
      .toMatchObject({ details: { cause: { name: 'Error' } } });
  });

  it('falls back safely when reading a crash cause name throws', () => {
    const cause = Object.defineProperty(new Error('crashed'), 'name', { get() { throw new Error('hostile name'); } });
    const error = new UnexpectedCrashError('crashed', undefined, { cause });

    expect(errorMapping.projectCauseName(cause)).toBe('Error');
    expect(errorMapping.reportError(error, { scope: 'run' })).toMatchObject({ details: { cause: { name: 'Error' } } });
  });

  it('omits malformed details rather than throwing or serializing them', () => {
    const error = new ClassifiedError('ai-response-invalid', 'invalid', { issues: [{ code: 'other', path: [] }] });

    expect(errorMapping.reportError(error, { scope: 'run' })).not.toHaveProperty('details');
  });

  it('preserves a real literal-secret rejection through report serialization', () => {
    let caught: unknown;
    try {
      assertNoLiteralSecrets({ generatorMeta: { apiKey: 'sk-test-literal' } });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AmbercastError);
    const report = errorMapping.reportError(caught as AmbercastError, { scope: 'run' });
    expect(report).toMatchObject({ details: { detector: 'credential-prefix-sk', path: 'generatorMeta.apiKey' } });
    expect(ReportError.safeParse(report).success).toBe(true);
  });
});
