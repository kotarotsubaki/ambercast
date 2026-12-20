import { describe, expect, it } from 'vitest';
import { ERROR_EXIT_CODES, type ErrorExitCode } from '../../../src/core/errors/exit-codes.js';
import type { ErrorKind } from '../../../src/core/errors/types.js';
import { REPORT_ERROR_DETAILS } from '../../../src/report/error-mapping.js';
import { ReportError, ReportErrorCode } from '../../../src/report/schema.js';
import { STORAGE_STATE_DIAGNOSTICS, storageStateReportError } from '../../support/storage-state-report-contract.js';

interface SchemaUnderTest {
  safeParse(value: unknown): { success: boolean };
}

type ReportErrorKind = 'usage' | 'environment';

interface ErrorCodeCorrespondence {
  readonly errorKind: ErrorKind | 'interrupted' | 'storage-state-invalid';
  readonly reportCode: string;
  readonly exitCode: ErrorExitCode;
  readonly reportKind: ReportErrorKind;
}

const ERROR_CODE_CORRESPONDENCE = [
  { errorKind: 'storage-state-invalid', reportCode: 'STORAGE_STATE_INVALID', exitCode: 2, reportKind: 'usage' },
  { errorKind: 'config-invalid', reportCode: 'CONFIG_INVALID', exitCode: 2, reportKind: 'usage' },
  { errorKind: 'secret-unresolved', reportCode: 'SECRET_UNRESOLVED', exitCode: 2, reportKind: 'usage' },
  { errorKind: 'target-unresolved', reportCode: 'TARGET_UNRESOLVED', exitCode: 2, reportKind: 'usage' },
  { errorKind: 'prompt-path-invalid', reportCode: 'PROMPT_PATH_INVALID', exitCode: 2, reportKind: 'usage' },
  { errorKind: 'secret-literal-rejected', reportCode: 'SECRET_LITERAL_REJECTED', exitCode: 2, reportKind: 'usage' },
  { errorKind: 'secret-env-var-collision', reportCode: 'SECRET_ENV_VAR_COLLISION', exitCode: 2, reportKind: 'usage' },
  { errorKind: 'secret-consent-required', reportCode: 'SECRET_CONSENT_REQUIRED', exitCode: 2, reportKind: 'usage' },
  { errorKind: 'secret-syntax-rejected', reportCode: 'SECRET_SYNTAX_REJECTED', exitCode: 2, reportKind: 'usage' },
  { errorKind: 'missing-plan', reportCode: 'MISSING_PLAN', exitCode: 4, reportKind: 'usage' },
  { errorKind: 'stale-ir', reportCode: 'STALE_PLAN', exitCode: 4, reportKind: 'usage' },
  { errorKind: 'integrity-violation', reportCode: 'INTEGRITY_VIOLATION', exitCode: 4, reportKind: 'usage' },
  { errorKind: 'grounding-unresolved', reportCode: 'GROUNDING_UNRESOLVED', exitCode: 4, reportKind: 'usage' },
  { errorKind: 'browser-launch-failed', reportCode: 'BROWSER_LAUNCH_FAILED', exitCode: 3, reportKind: 'environment' },
  { errorKind: 'executor-unsupported', reportCode: 'EXECUTOR_UNSUPPORTED', exitCode: 2, reportKind: 'usage' },
  { errorKind: 'ai-executor-unavailable', reportCode: 'AI_EXECUTOR_UNAVAILABLE', exitCode: 3, reportKind: 'environment' },
  { errorKind: 'agentic-step-failed', reportCode: 'AGENTIC_STEP_FAILED', exitCode: 3, reportKind: 'environment' },
  { errorKind: 'ai-response-invalid', reportCode: 'AI_RESPONSE_INVALID', exitCode: 3, reportKind: 'environment' },
  { errorKind: 'fs-io-error', reportCode: 'FS_IO_ERROR', exitCode: 3, reportKind: 'environment' },
  { errorKind: 'unexpected-crash', reportCode: 'UNEXPECTED_CRASH', exitCode: 3, reportKind: 'environment' },
  { errorKind: 'interrupted', reportCode: 'INTERRUPTED', exitCode: 3, reportKind: 'environment' },
  { errorKind: 'case-aborted', reportCode: 'CASE_ABORTED', exitCode: 3, reportKind: 'environment' },
  { errorKind: 'prompt-ambiguous', reportCode: 'PROMPT_AMBIGUOUS', exitCode: 2, reportKind: 'usage' },
] as const satisfies readonly ErrorCodeCorrespondence[];

const LEGACY_ERROR_CODES_WITHOUT_KIND = ['SECRET_GRANT_UNATTRIBUTABLE'] as const;
const CASE_SCOPE_ONLY_CODES = ['SECRET_ENV_VAR_COLLISION', 'SECRET_CONSENT_REQUIRED', 'SECRET_SYNTAX_REJECTED', 'GROUNDING_UNRESOLVED', 'EXECUTOR_UNSUPPORTED', 'CASE_ABORTED', 'PROMPT_AMBIGUOUS', 'STORAGE_STATE_INVALID'] as const;

const REPORTABLE_ERROR_KINDS = [
  'storage-state-invalid',
  'config-invalid',
  'secret-unresolved',
  'target-unresolved',
  'prompt-path-invalid',
  'secret-literal-rejected',
  'secret-env-var-collision',
  'secret-consent-required',
  'secret-syntax-rejected',
  'missing-plan',
  'stale-ir',
  'integrity-violation',
  'grounding-unresolved',
  'browser-launch-failed',
  'executor-unsupported',
  'ai-executor-unavailable',
  'agentic-step-failed',
  'ai-response-invalid',
  'fs-io-error',
  'unexpected-crash',
  'interrupted',
  'case-aborted',
  'prompt-ambiguous',
] as const;

function expectAccepted(schema: SchemaUnderTest, value: unknown): void {
  expect(schema.safeParse(value).success).toBe(true);
}

describe('ErrorKind and ReportErrorCode correspondence', () => {
  it.each(STORAGE_STATE_DIAGNOSTICS)('accepts STORAGE_STATE_INVALID/$reason only at case scope', ({ reason }) => {
    const error = storageStateReportError(reason);
    expect(ReportError.parse(error)).toEqual(error);
    const { caseId: _caseId, ...runError } = error;
    expect(ReportError.safeParse({ ...runError, scope: 'run' }).success).toBe(false);
  });
  it('issue 754 registers the saved-state usage code and exit status', () => {
    expect(ReportErrorCode.options).toContain('STORAGE_STATE_INVALID');
    expect((REPORT_ERROR_DETAILS as Record<string, unknown>)['storage-state-invalid']).toEqual({ kind: 'usage', code: 'STORAGE_STATE_INVALID' });
    expect((ERROR_EXIT_CODES as Record<string, number>)['storage-state-invalid']).toBe(2);
  });
  it.each(ERROR_CODE_CORRESPONDENCE)('maps $errorKind to $reportCode with its documented exit code', ({ errorKind, exitCode }) => {
    expect((ERROR_EXIT_CODES as Record<string, ErrorExitCode>)[errorKind]).toBe(exitCode);
  });

  it('keeps assertion-failed, no-tests-found, and port-unavailable out of the correspondence table', () => {
    const mappedKinds = ERROR_CODE_CORRESPONDENCE.map(({ errorKind }) => errorKind);

    expect(mappedKinds).not.toContain('assertion-failed');
    expect(mappedKinds).not.toContain('no-tests-found');
    expect(mappedKinds).not.toContain('port-unavailable');
  });

  it('maps exactly the reportable ErrorKinds from the exit-code table', () => {
    const excludedKinds = new Set(['assertion-failed', 'no-tests-found', 'port-unavailable']);
    const reportableKinds = Object.keys(ERROR_EXIT_CODES).filter((kind) => !excludedKinds.has(kind));

    expect(new Set(Object.keys(REPORT_ERROR_DETAILS))).toStrictEqual(new Set(reportableKinds));
  });

  it('covers every ReportErrorCode and reportable ErrorKind exactly once', () => {
    const mappedCodes = ERROR_CODE_CORRESPONDENCE.map(({ reportCode }) => reportCode);
    const mappedKinds = ERROR_CODE_CORRESPONDENCE.map(({ errorKind }) => errorKind);

    expect(new Set(mappedCodes).size).toBe(ERROR_CODE_CORRESPONDENCE.length);
    expect(new Set(ReportErrorCode.options)).toStrictEqual(new Set([...mappedCodes, ...LEGACY_ERROR_CODES_WITHOUT_KIND]));
    expect(new Set(mappedKinds).size).toBe(REPORTABLE_ERROR_KINDS.length);
    expect(new Set(mappedKinds)).toStrictEqual(new Set(REPORTABLE_ERROR_KINDS));
  });

  it.each(ERROR_CODE_CORRESPONDENCE.filter(({ errorKind, reportCode }) => errorKind !== 'interrupted' && errorKind !== 'prompt-path-invalid' && reportCode !== 'STORAGE_STATE_INVALID' && reportCode !== 'AGENTIC_STEP_FAILED' && !CASE_SCOPE_ONLY_CODES.includes(reportCode as (typeof CASE_SCOPE_ONLY_CODES)[number])))('accepts $reportCode through both ReportError scopes', ({ reportCode, reportKind }) => {
    expectAccepted(ReportError, {
      scope: 'run',
      kind: reportKind,
      code: reportCode,
      message: 'The command encountered a classified error.',
    });
    expectAccepted(ReportError, {
      scope: 'case',
      kind: reportKind,
      code: reportCode,
      message: 'The test case encountered a classified error.',
      caseId: 'login-succeeds',
    });
  });

  it('accepts GROUNDING_UNRESOLVED only as a case-scoped usage error', () => {
    expectAccepted(ReportError, {
      scope: 'case', kind: 'usage', code: 'GROUNDING_UNRESOLVED', message: 'No cached grounding is available.', caseId: 'case-a',
    });
    expect(ReportError.safeParse({
      scope: 'run', kind: 'usage', code: 'GROUNDING_UNRESOLVED', message: 'No cached grounding is available.',
    }).success).toBe(false);
  });

  it('TEST-B13 accepts AGENTIC_STEP_FAILED only with case-scoped environment details', () => {
    const details = { stepId: 'recorded-ai', actions: 0, assertions: 0, passedAssertions: 0, failedAssertions: 0, targetRejections: 0 };
    expectAccepted(ReportError, {
      scope: 'case', kind: 'environment', code: 'AGENTIC_STEP_FAILED', message: 'Agent declared failure.', caseId: 'case-a', details,
    });
    expect(ReportError.safeParse({
      scope: 'run', kind: 'environment', code: 'AGENTIC_STEP_FAILED', message: 'Agent declared failure.', details,
    }).success).toBe(false);
  });

  it('accepts INTERRUPTED only as a run-scoped environment error', () => {
    expectAccepted(ReportError, {
      scope: 'run', kind: 'environment', code: 'INTERRUPTED', message: 'The command was interrupted.',
    });
    expect(ReportError.safeParse({
      scope: 'case', kind: 'environment', code: 'INTERRUPTED', message: 'The case was interrupted.', caseId: 'case-a',
    }).success).toBe(false);
  });

  it('accepts PROMPT_PATH_INVALID only as a run-scoped usage error', () => {
    expectAccepted(ReportError, {
      scope: 'run', kind: 'usage', code: 'PROMPT_PATH_INVALID', message: 'The selected prompt path is invalid.',
    });
    expect(ReportError.safeParse({
      scope: 'case', kind: 'usage', code: 'PROMPT_PATH_INVALID', message: 'The selected prompt path is invalid.', caseId: 'case-a',
    }).success).toBe(false);
  });

  it.each(CASE_SCOPE_ONLY_CODES.filter((code) => code !== 'CASE_ABORTED' && code !== 'PROMPT_AMBIGUOUS' && code !== 'STORAGE_STATE_INVALID'))('accepts %s only as a case-scoped usage error', (code) => {
    expectAccepted(ReportError, {
      scope: 'case', kind: 'usage', code, message: 'The test case encountered a secret-policy error.', caseId: 'case-a',
    });
    expect(ReportError.safeParse({
      scope: 'run', kind: 'usage', code, message: 'The command encountered a secret-policy error.',
    }).success).toBe(false);
  });

  it.each([
    { code: 'CASE_ABORTED', kind: 'environment', details: { reason: 'run-value-missing', stepId: 'step-a' } },
    { code: 'PROMPT_AMBIGUOUS', kind: 'usage', details: { ambiguities: 2 } },
  ] as const)('accepts $code only as a case-scoped $kind error with validated details', ({ code, kind, details }) => {
    const base = { kind, code, message: 'The case needs attention.', details };
    expectAccepted(ReportError, { ...base, scope: 'case', caseId: 'case-a' });
    expect(ReportError.safeParse({ ...base, scope: 'run' }).success).toBe(false);
  });
});
