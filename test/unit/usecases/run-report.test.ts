import { describe, expect, it } from 'vitest';
import { AiExecutorUnavailableError } from '#core/errors/ai-executor-unavailable-error.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { BrowserLaunchFailedError } from '#core/errors/browser-launch-failed-error.js';
import { CaseAbortedError } from '#core/errors/case-aborted-error.js';
import { ConfigInvalidError } from '#core/errors/config-invalid-error.js';
import { FsIoError } from '#core/errors/fs-io-error.js';
import { IntegrityViolationError } from '#core/errors/integrity-violation-error.js';
import { MissingPlanError } from '#core/errors/missing-plan-error.js';
import { PromptPathInvalidError } from '#core/errors/prompt-path-invalid-error.js';
import { SecretLiteralRejectedError } from '#core/errors/secret-literal-rejected-error.js';
import { SecretUnresolvedError } from '#core/errors/secret-unresolved-error.js';
import { StaleIrError } from '#core/errors/stale-ir-error.js';
import { TargetUnresolvedError } from '#core/errors/target-unresolved-error.js';
import type { AmbercastError } from '#core/errors/types.js';
import { UnexpectedCrashError } from '#core/errors/unexpected-crash-error.js';
import { reportError } from '#report/error-mapping.js';
import type { ExecutedRunResult } from '#report/schema.js';
import { buildRunReport, type RunReportInput } from '#usecases/run-report.js';
import type { RunCaseOutcome, RunOutcome } from '#usecases/run.js';
import { assertDiagnosable, assertZeroAiCalls } from '../../support/report-assertions.js';

const BASE = {
  startedAt: '2026-08-08T00:00:00Z',
  durationMs: 42,
  options: { allowEmpty: false, list: false },
} as const;

describe('run readiness accounting', () => {
  it.each([
    ['passed', undefined, 0],
    ['failed', undefined, 1],
    ['error', new FsIoError('The grounding cache could not be written.'), 3],
    ['error', new MissingPlanError('The plan does not exist.'), 4],
    ['error', new ConfigInvalidError('The target configuration is invalid.'), 2],
  ] as const)('TEST-READY-5 leaves %s summary and exit %i independent of readiness', (status, error, exitCode) => {
    const initial = caseOutcome(status, 'case.test.md', error);
    const row: RunCaseOutcome = status === 'failed' ? { ...initial, result: { ...initial.result, steps: [{ id: 'assert', target: 'web', type: 'assert', status: 'failed', kind: 'assertion', expected: 'Dashboard', actual: 'Sign in' }] } } : initial;
    const baseline = report({ outcome: { noTestsFound: false, results: [row] } });
    const readinessValues: NonNullable<ExecutedRunResult['replayReadiness']>[] = [
      { status: 'ready' },
      { status: 'not-ready', reason: 'grounding-missing' },
      { status: 'not-ready', reason: 'steps-unresolved', steps: [{ id: 'submit', reason: 'no-entry' }] },
      { status: 'not-ready', reason: 'grounding-missing', unsavedReason: 'write-back-not-allowed' },
    ];
    for (const replayReadiness of readinessValues) {
      const output = report({ outcome: { noTestsFound: false, results: [{ ...row, result: { ...row.result, replayReadiness } }] } });
      expect(output.exitCode).toBe(exitCode);
      expect(output.exitCode).toBe(baseline.exitCode);
      expect(output.envelope.summary).toEqual(baseline.envelope.summary);
      assertDiagnosable(output.envelope);
      assertZeroAiCalls(output.envelope);
    }
  });
});

function report(input: {
  readonly outcome?: Omit<RunOutcome, 'listed' | 'skipped' | 'interrupted'> & {
    readonly listed?: RunOutcome['listed'];
    readonly skipped?: RunOutcome['skipped'];
    readonly interrupted?: boolean;
  };
  readonly error?: AmbercastError;
  readonly options?: RunReportInput['options'];
}): ReturnType<typeof buildRunReport> {
  const outcome = 'outcome' in input && input.outcome !== undefined
    ? {
        ...input.outcome,
        listed: input.outcome.listed ?? [],
        skipped: input.outcome.skipped ?? [],
        interrupted: input.outcome.interrupted ?? false,
      }
    : undefined;
  return buildRunReport({ ...BASE, ...input, ...(outcome === undefined ? {} : { outcome }) } as RunReportInput);
}

function caseOutcome(
  status: ExecutedRunResult['status'],
  id: string,
  error?: AmbercastError,
  aiCalls = 0,
): RunCaseOutcome {
  return {
    result: {
      id,
      file: id,
      planFile: `${id}.ambercast.plan.json`,
      status,
      durationMs: 7,
      aiCalls,
      steps: [],
      sessions: {},
      explanation: `The ${id} case ${status}.`,
    },
    ...(error === undefined ? {} : { error }),
  };
}

const REPORTABLE_CASE_ERROR_MAPPINGS = [
  ['config-invalid', new ConfigInvalidError('configuration is invalid'), 'CONFIG_INVALID', 'usage', 2],
  ['secret-unresolved', new SecretUnresolvedError('secret is unavailable'), 'SECRET_UNRESOLVED', 'usage', 2],
  ['target-unresolved', new TargetUnresolvedError('target is unavailable'), 'TARGET_UNRESOLVED', 'usage', 2],
  ['secret-literal-rejected', new SecretLiteralRejectedError('literal secret is forbidden'), 'SECRET_LITERAL_REJECTED', 'usage', 2],
  ['missing-plan', new MissingPlanError('plan is missing'), 'MISSING_PLAN', 'usage', 4],
  ['stale-ir', new StaleIrError('plan is stale'), 'STALE_PLAN', 'usage', 4],
  ['integrity-violation', new IntegrityViolationError('plan integrity failed'), 'INTEGRITY_VIOLATION', 'usage', 4],
  ['browser-launch-failed', new BrowserLaunchFailedError('browser did not launch'), 'BROWSER_LAUNCH_FAILED', 'environment', 3],
  ['ai-executor-unavailable', new AiExecutorUnavailableError('AI executor is unavailable'), 'AI_EXECUTOR_UNAVAILABLE', 'environment', 3],
  ['ai-response-invalid', new AiResponseInvalidError('AI response is invalid'), 'AI_RESPONSE_INVALID', 'environment', 3],
  ['fs-io-error', new FsIoError('filesystem failed'), 'FS_IO_ERROR', 'environment', 3],
  ['unexpected-crash', new UnexpectedCrashError('process crashed'), 'UNEXPECTED_CRASH', 'environment', 3],
] as const;

const PRIORITY_PAIRS = [
  ['usage error over an exit-4 artifact error', [
    caseOutcome('error', 'usage.test.md', new SecretUnresolvedError('secret is unavailable')),
    caseOutcome('error', 'artifact.test.md', new MissingPlanError('plan is missing')),
  ], 2],
  ['usage error over an environment error', [
    caseOutcome('error', 'usage.test.md', new TargetUnresolvedError('target is unavailable')),
    caseOutcome('error', 'environment.test.md', new BrowserLaunchFailedError('browser did not launch')),
  ], 2],
  ['usage error over a case abort', [
    caseOutcome('error', 'usage.test.md', new SecretLiteralRejectedError('literal secret is forbidden')),
    caseOutcome('error', 'aborted.test.md', new CaseAbortedError('case aborted', 'run-value-missing', 'fill-value')),
  ], 2],
  ['usage error over a failed assertion', [
    caseOutcome('error', 'usage.test.md', new ConfigInvalidError('configuration is invalid')),
    caseOutcome('failed', 'assertion.test.md'),
  ], 2],
  ['an environment error over an exit-4 artifact error', [
    caseOutcome('error', 'artifact.test.md', new StaleIrError('plan is stale')),
    caseOutcome('error', 'environment.test.md', new FsIoError('filesystem failed')),
  ], 3],
  ['a case abort over an exit-4 artifact error', [
    caseOutcome('error', 'artifact.test.md', new IntegrityViolationError('plan integrity failed')),
    caseOutcome('error', 'aborted.test.md', new CaseAbortedError('case aborted', 'run-value-missing', 'fill-value')),
  ], 3],
  ['an exit-4 artifact error over a failed assertion', [
    caseOutcome('error', 'artifact.test.md', new MissingPlanError('plan is missing')),
    caseOutcome('failed', 'assertion.test.md'),
  ], 4],
  ['an environment error and a case abort in the same exit-3 bucket', [
    caseOutcome('error', 'environment.test.md', new AiResponseInvalidError('AI response is invalid')),
    caseOutcome('error', 'aborted.test.md', new CaseAbortedError('case aborted', 'run-value-missing', 'fill-value')),
  ], 3],
  ['an environment error over a failed assertion', [
    caseOutcome('error', 'environment.test.md', new AiExecutorUnavailableError('AI executor is unavailable')),
    caseOutcome('failed', 'assertion.test.md'),
  ], 3],
  ['a case abort over a failed assertion', [
    caseOutcome('error', 'aborted.test.md', new CaseAbortedError('case aborted', 'run-value-missing', 'fill-value')),
    caseOutcome('failed', 'assertion.test.md'),
  ], 3],
] as const;

describe('buildRunReport', () => {
  it('issue 754 preserves the entire report of an existing case without saved state', () => {
    const output = report({ outcome: { noTestsFound: false, results: [caseOutcome('passed', 'case.test.md')] } });
    const { schemaVersion, ...unchanged } = output.envelope;
    expect(output.exitCode).toBe(0);
    expect(unchanged).toEqual({ command: 'run', startedAt: '2026-08-08T00:00:00Z', durationMs: 42,
      summary: { total: 1, passed: 1, failed: 0, errored: 0, skipped: 0 }, errors: [],
      reportPersistence: 'not-attempted', results: [{ id: 'case.test.md', file: 'case.test.md',
        planFile: 'case.test.md.ambercast.plan.json', status: 'passed', durationMs: 7, aiCalls: 0,
        steps: [], sessions: {}, explanation: 'The case.test.md case passed.' }] });
    assertDiagnosable(output.envelope);
    assertZeroAiCalls(output.envelope);
    expect(schemaVersion).toBe('3.14');
  });
  it.each(['failed', 'error'] as const)('issue 754 keeps %s accounting unchanged by the warning', status => {
    const error = status === 'error' ? new FsIoError('Case storage failed.') : undefined;
    const base = caseOutcome(status, 'case.test.md', error);
    const row = status === 'failed' ? { ...base, result: { ...base.result, steps: [{ id: 'check',
      type: 'assert' as const, target: 'web', status: 'failed' as const, kind: 'assertion' as const,
      expected: 'Dashboard', actual: 'Sign in' }] } } : base;
    const baseline = report({ outcome: { noTestsFound: false, results: [row] } });
    const warnings = [{ kind: 'storage-state-unverified', target: 'member' }];
    const output = report({ outcome: { noTestsFound: false,
      results: [{ ...row, result: { ...row.result, warnings } } as never] } });
    expect(output.exitCode).toBe(status === 'failed' ? 1 : 3);
    expect(output.exitCode).toBe(baseline.exitCode);
    expect(output.envelope).toEqual({ ...baseline.envelope, results: [{ ...row.result, warnings }] });
    assertDiagnosable(output.envelope);
    assertZeroAiCalls(output.envelope);
  });
  it('rejects a case-only abort at run scope', () => {
    expect(() => reportError(new CaseAbortedError('case aborted', 'run-value-missing', 'fill'), { scope: 'run' })).toThrow();
  });

  it.each(REPORTABLE_CASE_ERROR_MAPPINGS)(
    'serializes a case-scoped %s error',
    (_errorKind, error, code, kind, exitCode) => {
      const outcome = caseOutcome('error', 'login.test.md', error);
      const output = report({ outcome: { noTestsFound: false, results: [outcome], listed: [] } });

      expect(output.exitCode).toBe(exitCode);
      expect(output.envelope.results).toEqual([outcome.result]);
      expect(output.envelope.errors).toEqual([{
        scope: 'case',
        kind,
        code,
        caseId: 'login.test.md',
        message: error.message,
        ...(_errorKind === 'browser-launch-failed' ? { hint: 'Install Chromium by running `npx playwright install chromium`, then retry.' } : {}),
        ...(code === 'AI_RESPONSE_INVALID' ? { hint: "The AI provider returned a response that ambercast could not use. Run the command again. If it keeps failing, check the error details if present, and try another AI provider if you have one." } : {}),
        ...(_errorKind === 'unexpected-crash' ? { details: { cause: { name: 'Error' } } } : {}),
      }]);
      expect(output.envelope.reportPersistence).toBe('not-attempted');
    },
  );

  it('projects a case browser-launch engine into report details', () => {
    const error = new BrowserLaunchFailedError('browser did not launch', {
      reason: 'executable-missing', engine: 'chromium',
    });
    const outcome = caseOutcome('error', 'login.test.md', error);
    const output = report({ outcome: { noTestsFound: false, results: [outcome], listed: [] } });

    expect(output.envelope.errors).toEqual([{
      scope: 'case', kind: 'environment', code: 'BROWSER_LAUNCH_FAILED', caseId: 'login.test.md',
      message: 'browser did not launch', hint: 'Install Chromium by running `npx playwright install chromium`, then retry.',
      details: { reason: 'executable-missing', engine: 'chromium' },
    }]);
  });

  it.each(REPORTABLE_CASE_ERROR_MAPPINGS)(
    'marks a top-level %s error as not attempted for persistence',
    (_errorKind, error) => {
      const output = buildRunReport({ ...BASE, error } as RunReportInput);

      expect(output.envelope.reportPersistence).toBe('not-attempted');
    },
  );

  it('marks a completed outcome as not attempted for persistence', () => {
    const output = report({ outcome: { noTestsFound: false, results: [caseOutcome('passed', 'login.test.md')], listed: [] } });

    expect(output.envelope.reportPersistence).toBe('not-attempted');
  });

  it('preserves each executed row AI dispatch count, including an explicit zero', () => {
    const zeroDispatch = caseOutcome('passed', 'cached.test.md', undefined, 0);
    const threeDispatches = caseOutcome('failed', 'fallback.test.md', undefined, 3);

    const output = report({
      outcome: {
        noTestsFound: false,
        results: [zeroDispatch, threeDispatches],
        listed: [{ file: 'listed.test.md' }],
        skipped: [{ file: 'skipped.test.md' }],
      },
    });

    expect(output.envelope.results).toEqual([
      expect.objectContaining({ id: 'cached.test.md', status: 'passed', aiCalls: 0 }),
      expect.objectContaining({ id: 'fallback.test.md', status: 'failed', aiCalls: 3 }),
      { id: 'listed.test.md', file: 'listed.test.md', status: 'listed' },
      { id: 'skipped.test.md', file: 'skipped.test.md', status: 'skipped' },
    ]);
    expect(output.envelope.results[2]).not.toHaveProperty('aiCalls');
    expect(output.envelope.results[3]).not.toHaveProperty('aiCalls');
  });

  it.each(PRIORITY_PAIRS)(
    'selects the declared priority for %s regardless of result order',
    (description, results, exitCode) => {
      const output = report({ outcome: { noTestsFound: false, results, listed: [] } });
      const reversedOutput = report({ outcome: { noTestsFound: false, results: [...results].reverse(), listed: [] } });

      expect(output.exitCode, description).toBe(exitCode);
      expect(reversedOutput.exitCode, description).toBe(exitCode);
    },
  );

  it('selects exit 3 and reports each classified case abort in a batch', () => {
    const output = report({
      outcome: {
        noTestsFound: false,
        results: [
          caseOutcome('error', 'grounding-miss.test.md', new CaseAbortedError('grounding missed', 'grounding-snapshot-invalid', 'click')),
          caseOutcome('error', 'unsupported-reference.test.md', new CaseAbortedError('reference missing', 'run-value-missing', 'fill')),
          caseOutcome('error', 'browser-session-error.test.md', new UnexpectedCrashError('session failed', undefined, { cause: new Error('detached') })),
        ],
        listed: [],
      },
    });

    expect(output.exitCode).toBe(3);
    expect(output.envelope.errors).toEqual([
      expect.objectContaining({ scope: 'case', code: 'CASE_ABORTED', caseId: 'grounding-miss.test.md', details: { reason: 'grounding-snapshot-invalid', stepId: 'click' } }),
      expect.objectContaining({ scope: 'case', code: 'CASE_ABORTED', caseId: 'unsupported-reference.test.md', details: { reason: 'run-value-missing', stepId: 'fill' } }),
      expect.objectContaining({ scope: 'case', code: 'UNEXPECTED_CRASH', caseId: 'browser-session-error.test.md', details: { cause: { name: 'Error' } } }),
    ]);
    expect(output.envelope.results.map((result) => result.status)).toEqual(['error', 'error', 'error']);
  });

  it('selects exit 3 when a classified case abort and failed assertion coexist', () => {
    const output = report({
      outcome: {
        noTestsFound: false,
        results: [
          caseOutcome('failed', 'assertion.test.md'),
          caseOutcome('error', 'aborted.test.md', new CaseAbortedError('case aborted', 'run-value-missing', 'fill-value')),
        ],
        listed: [],
      },
    });

    expect(output.exitCode).toBe(3);
    expect(output.envelope.errors).toEqual([expect.objectContaining({ code: 'CASE_ABORTED', caseId: 'aborted.test.md' })]);
  });

  it('short-circuits a top-level classified error with its own exit code and a run-scoped error', () => {
    const output = buildRunReport({
      ...BASE,
      error: new ConfigInvalidError('configuration could not load'),
      outcome: {
        noTestsFound: false,
        results: [caseOutcome('error', 'environment.test.md', new BrowserLaunchFailedError('would otherwise select exit 3'))],
        listed: [],
      },
    } as unknown as RunReportInput);

    expect(output.exitCode).toBe(2);
    expect(output.envelope.results).toEqual([]);
    expect(output.envelope.errors).toEqual([{
      scope: 'run',
      kind: 'usage',
      code: 'CONFIG_INVALID',
      message: 'configuration could not load',
    }]);
  });

  it('maps PROMPT_PATH_INVALID into an empty run-scoped report', () => {
    const output = report({ error: new PromptPathInvalidError('invalid prompt path', { path: '/workspace/tests/login.md', reason: 'not-test-md' }) });

    expect(output.envelope.results).toEqual([]);
    expect(output.envelope.summary.total).toBe(0);
    expect(output.envelope.errors).toEqual([expect.objectContaining({ scope: 'run', code: 'PROMPT_PATH_INVALID' })]);
  });

  it('selects exit 0 for an all-pass batch', () => {
    const output = report({
      outcome: {
        noTestsFound: false,
        results: [
          caseOutcome('passed', 'login.test.md'),
          caseOutcome('passed', 'checkout.test.md'),
        ],
        listed: [],
      },
    });

    expect(output.exitCode).toBe(0);
    expect(output.envelope.errors).toEqual([]);
  });

  it('selects exit 5 for a no-tests-found outcome without another condition', () => {
    const output = report({ outcome: { noTestsFound: true, results: [], listed: [] } });

    expect(output.exitCode).toBe(5);
    expect(output.envelope.summary).toEqual({ total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 });
    expect(output.envelope.errors).toEqual([]);
  });

  it.each([
    [false, false, true, 5],
    [false, true, true, 0],
    [true, false, true, 0],
    [true, true, true, 0],
    [false, false, false, 0],
    [false, true, false, 0],
    [true, false, false, 0],
    [true, true, false, 0],
  ] as const)(
    'selects the exit gate for allowEmpty=%s, list=%s, and noTestsFound=%s (exit %s)',
    (allowEmpty, list, noTestsFound, exitCode) => {
      const output = report({
        options: { allowEmpty, list },
        outcome: { noTestsFound, results: [], listed: [] },
      });

      expect(output.exitCode).toBe(exitCode);
    },
  );

  it('maps discovery-only files into listed report rows with report-boundary identities', () => {
    const output = report({
      outcome: {
        noTestsFound: false,
        results: [],
        listed: [{ file: 'tests/login.test.md' }, { file: 'tests/checkout.test.md' }],
      },
    });

    expect(output.exitCode).toBe(0);
    expect(output.envelope.results).toEqual([
      { id: 'tests/login.test.md', file: 'tests/login.test.md', status: 'listed' },
      { id: 'tests/checkout.test.md', file: 'tests/checkout.test.md', status: 'listed' },
    ]);
  });

  it('counts listed rows as skipped without changing execution-backed classifications', () => {
    const output = report({
      outcome: {
        noTestsFound: false,
        results: [
          caseOutcome('passed', 'passed.test.md'),
          caseOutcome('failed', 'failed.test.md'),
          caseOutcome('error', 'errored.test.md'),
        ],
        skipped: [{ file: 'skipped.test.md' }],
        listed: [{ file: 'listed-a.test.md' }, { file: 'listed-b.test.md' }],
      },
    });

    expect(output.envelope.summary).toEqual({ total: 6, passed: 1, failed: 1, errored: 1, skipped: 3 });
  });

  it('does not let allow-empty suppress a classified error from a matched case', () => {
    const error = new MissingPlanError('plan is missing');
    const output = report({
      options: { allowEmpty: true, list: false },
      outcome: {
        noTestsFound: false,
        results: [caseOutcome('error', 'login.test.md', error)],
        listed: [],
      },
    });

    expect(output.exitCode).toBe(4);
    expect(output.envelope.errors).toEqual([expect.objectContaining({ code: 'MISSING_PLAN' })]);
  });

  it('counts every run status in the summary, including non-zero errored cases', () => {
    const output = report({
      outcome: {
        noTestsFound: false,
        results: [
          caseOutcome('passed', 'passed.test.md'),
          caseOutcome('failed', 'failed.test.md'),
          caseOutcome('error', 'errored.test.md', new BrowserLaunchFailedError('browser did not launch')),
        ],
        skipped: [{ file: 'skipped.test.md' }],
        listed: [],
      },
    });

    expect(output.envelope.summary).toEqual({ total: 4, passed: 1, failed: 1, errored: 1, skipped: 1 });
    expect(output.envelope.results.map((result) => result.status)).toEqual(['passed', 'failed', 'error', 'skipped']);
  });
});

describe('buildRunReport v3 interruption accounting', () => {
  it('keeps execution evidence terminal, emits only pending identity-only rows, and lets exit 2 outrank interruption', () => {
    const output = report({ outcome: {
      noTestsFound: false, interrupted: true, skipped: [{ file: 'pending.test.md' }], listed: [],
      results: [caseOutcome('error', 'done.test.md', new ConfigInvalidError('invalid'))],
    } } as unknown as Omit<RunReportInput, keyof typeof BASE>);

    expect(output.exitCode).toBe(2);
    expect(output.envelope.schemaVersion).toBe('3.14');
    expect(output.envelope.summary).toEqual({ total: 2, passed: 0, failed: 0, errored: 1, skipped: 1 });
    expect(output.envelope.results).toContainEqual({ id: 'pending.test.md', file: 'pending.test.md', status: 'skipped' });
    expect(output.envelope.errors).toContainEqual(expect.objectContaining({ scope: 'run', code: 'INTERRUPTED' }));
  });

  it.each([
    ['usage 2', caseOutcome('error', 'usage.test.md', new ConfigInvalidError('usage')), false, 2],
    ['artifact 4', caseOutcome('error', 'artifact.test.md', new MissingPlanError('artifact')), false, 3],
    ['failed assertion 1', caseOutcome('failed', 'failed.test.md'), false, 3],
    ['zero match 5', undefined, true, 3],
    ['success 0', undefined, false, 3],
  ] as const)('emits one run interruption error and pins 2/4/1/5/0 priority against %s', (_name, caseResult, noTestsFound, expectedExitCode) => {
    const output = report({ outcome: {
      noTestsFound,
      interrupted: true,
      skipped: [],
      listed: [],
      results: caseResult === undefined ? [] : [caseResult],
    } } as unknown as Omit<RunReportInput, keyof typeof BASE>);
    const interruptions = (output.envelope.errors as readonly { readonly code: string }[]).filter((entry) => entry.code === 'INTERRUPTED');

    expect(interruptions).toEqual([expect.objectContaining({ scope: 'run', kind: 'environment', code: 'INTERRUPTED' })]);
    expect(interruptions[0]).not.toHaveProperty('caseId');
    expect(output.exitCode).toBe(expectedExitCode);
  });

  it('counts an execution error and its matching case error as one errored public identity', () => {
    const output = report({ outcome: {
      noTestsFound: false, listed: [],
      results: [caseOutcome('error', 'same.test.md', new FsIoError('failed'))],
    } });
    expect(output.envelope.summary).toEqual({ total: 1, passed: 0, failed: 0, errored: 1, skipped: 0 });
  });

  it('keeps a command-error envelope all-zero', () => {
    expect(report({ error: new ConfigInvalidError('invalid command') }).envelope.summary)
      .toEqual({ total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 });
  });
});
