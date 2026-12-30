import { describe, expect, it } from 'vitest';
import { AiExecutorUnavailableError } from '#core/errors/ai-executor-unavailable-error.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { FsIoError } from '#core/errors/fs-io-error.js';
import { MissingPlanError } from '#core/errors/missing-plan-error.js';
import { PromptPathInvalidError } from '#core/errors/prompt-path-invalid-error.js';
import { PromptAmbiguousError } from '#core/errors/prompt-ambiguous-error.js';
import { SecretLiteralRejectedError } from '#core/errors/secret-literal-rejected-error.js';
import { TargetUnresolvedError } from '#core/errors/target-unresolved-error.js';
import type { AmbercastError } from '#core/errors/types.js';
import { buildGenerateReport, type GenerateReportInput } from '#usecases/generate-report.js';
import type { GenerateOutcome } from '#usecases/generate.js';
import { assertDiagnosable } from '../../support/report-assertions.js';

const BASE = {
  startedAt: '2026-08-08T00:00:00Z',
  durationMs: 42,
  options: { dryRun: false, allowEmpty: false, list: false },
} as const;

function report(input: {
  readonly outcome?: Omit<GenerateOutcome, 'interrupted'> & { readonly interrupted?: boolean };
  readonly error?: AmbercastError;
  readonly options?: GenerateReportInput['options'];
}): ReturnType<typeof buildGenerateReport> {
  const outcome = 'outcome' in input && input.outcome !== undefined
    ? { ...input.outcome, interrupted: input.outcome.interrupted ?? false }
    : undefined;
  return buildGenerateReport({ ...BASE, ...input, ...(outcome === undefined ? {} : { outcome }) } as GenerateReportInput);
}

const GENERATION_ERROR_MAPPINGS = [
  [new TargetUnresolvedError('target missing'), 'TARGET_UNRESOLVED', 'usage', 2],
  [new SecretLiteralRejectedError('literal secret'), 'SECRET_LITERAL_REJECTED', 'usage', 2],
  [new AiExecutorUnavailableError('provider unavailable'), 'AI_EXECUTOR_UNAVAILABLE', 'environment', 3],
  [new AiResponseInvalidError('invalid response'), 'AI_RESPONSE_INVALID', 'environment', 3],
  [new FsIoError('storage failed'), 'FS_IO_ERROR', 'environment', 3],
] as const;

describe('buildGenerateReport', () => {
  it('accounts generated, fresh, and would-generate files as passed; listed files as skipped; and failures as failed', () => {
    const output = report({
      outcome: {
        noTestsFound: false,
        interrupted: false,
        results: [
          { file: 'generated.test.md', status: 'generated', planFile: 'generated.ambercast.plan.json', ambiguities: [] },
          { file: 'fresh.test.md', status: 'skipped-fresh', planFile: 'fresh.ambercast.plan.json', ambiguities: [] },
          { file: 'preview.test.md', status: 'would-generate', planFile: 'preview.ambercast.plan.json', ambiguities: [] },
          { file: 'listed.test.md', status: 'listed' },
          { file: 'failed.test.md', status: 'failed', error: new FsIoError('read failed') },
        ],
      },
    });

    expect(output.envelope.summary).toEqual({ total: 5, passed: 3, failed: 0, errored: 1, skipped: 1 });
    expect(output.envelope.results.map((result) => result.status)).toEqual([
      'generated', 'skipped-fresh', 'would-generate', 'listed', 'failed',
    ]);
  });

  it('projects durationMs and aiCalls onto every K6 terminal generate row without adding them to evidence-free rows', () => {
    const output = report({
      outcome: {
        noTestsFound: false,
        results: [
          {
            file: 'generated.test.md',
            status: 'generated',
            planFile: 'generated.ambercast.plan.json',
            ambiguities: [],
            durationMs: 11,
            aiCalls: 1,
          },
          {
            file: 'preview.test.md',
            status: 'would-generate',
            planFile: 'preview.ambercast.plan.json',
            ambiguities: [],
            durationMs: 22,
            aiCalls: 2,
          },
          {
            file: 'fresh.test.md',
            status: 'skipped-fresh',
            planFile: 'fresh.ambercast.plan.json',
            durationMs: 0,
            aiCalls: 0,
          },
          {
            file: 'failed.test.md',
            status: 'failed',
            error: new FsIoError('read failed'),
            durationMs: 44,
            aiCalls: 3,
          },
          { file: 'listed.test.md', status: 'listed' },
          { file: 'interrupted.test.md', status: 'skipped' },
        ],
      },
    });

    expect(output.envelope.results).toEqual([
      expect.objectContaining({ id: 'generated.test.md', durationMs: 11, aiCalls: 1 }),
      expect.objectContaining({ id: 'preview.test.md', durationMs: 22, aiCalls: 2 }),
      expect.objectContaining({ id: 'fresh.test.md', durationMs: 0, aiCalls: 0 }),
      expect.objectContaining({ id: 'failed.test.md', durationMs: 44, aiCalls: 3 }),
      { id: 'listed.test.md', file: 'listed.test.md', status: 'listed', dryRun: false },
      { id: 'interrupted.test.md', file: 'interrupted.test.md', status: 'skipped' },
    ]);
  });

  it.each(['generated', 'would-generate', 'skipped-fresh', 'failed'] as const)(
    'keeps K6 metrics optional when projecting a legacy-compatible %s outcome',
    (status) => {
      const result = status === 'generated' || status === 'would-generate'
        ? { file: 'case.test.md', status, planFile: 'case.plan.json', ambiguities: [] }
        : status === 'skipped-fresh'
          ? { file: 'case.test.md', status, planFile: 'case.plan.json' }
          : { file: 'case.test.md', status, error: new FsIoError('failed') };

      const output = report({ outcome: { noTestsFound: false, results: [result] } });

      expect(output.envelope.results[0]).not.toHaveProperty('durationMs');
      expect(output.envelope.results[0]).not.toHaveProperty('aiCalls');
    },
  );

  it.each(GENERATION_ERROR_MAPPINGS)(
    'maps generation-reachable $0.kind errors to %s',
    (error, code, kind, exitCode) => {
      const output = report({
        outcome: {
          noTestsFound: false,
          results: [{ file: 'login.test.md', status: 'failed', error }],
        },
      });

      expect(output.exitCode).toBe(exitCode);
      expect(output.envelope.errors).toEqual([{
        scope: 'case',
        kind,
        code,
        caseId: 'login.test.md',
        message: error.message,
        ...(code === 'AI_RESPONSE_INVALID' ? { hint: "The AI provider returned a response that ambercast could not use. Run the command again. If it keeps failing, check the error details if present, and try another AI provider if you have one." } : {}),
      }]);
      expect(output.envelope.results[0]).toEqual({
        id: 'login.test.md',
        file: 'login.test.md',
        status: 'failed',
        dryRun: false,
      });
    },
  );

  it('TEST-4 projects a prompt ambiguity count as a diagnosable case error', () => {
    const error = new PromptAmbiguousError('The generated plan has unresolved target ambiguities.', 2);
    const output = report({ outcome: {
      noTestsFound: false,
      results: [{ file: 'ambiguous.test.md', status: 'failed', error }],
    } });

    expect(output.exitCode).toBe(2);
    expect(output.envelope.errors).toEqual([{
      scope: 'case', caseId: 'ambiguous.test.md', kind: 'usage', code: 'PROMPT_AMBIGUOUS',
      message: error.message, details: { ambiguities: 2 },
    }]);
    expect(output.envelope.summary).toEqual({ total: 1, passed: 0, failed: 0, errored: 1, skipped: 0 });
    assertDiagnosable(output.envelope);
  });

  it('serializes a top-level classified error as one run-scoped error with no results', () => {
    const output = report({ error: new TargetUnresolvedError('target missing') });

    expect(output.exitCode).toBe(2);
    expect(output.envelope.results).toEqual([]);
    expect(output.envelope.errors).toEqual([{
      scope: 'run',
      kind: 'usage',
      code: 'TARGET_UNRESOLVED',
      message: 'target missing',
    }]);
  });

  it('maps PROMPT_PATH_INVALID into an empty run-scoped report', () => {
    const output = report({ error: new PromptPathInvalidError('invalid prompt path', { path: '/workspace/tests/login.md', reason: 'not-test-md' }) });

    expect(output.envelope.results).toEqual([]);
    expect(output.envelope.summary.total).toBe(0);
    expect(output.envelope.errors).toEqual([expect.objectContaining({ scope: 'run', code: 'PROMPT_PATH_INVALID' })]);
  });

  it('gives a top-level error precedence over genuinely competing completed-outcome conditions', () => {
    const output = buildGenerateReport({
      ...BASE,
      error: new TargetUnresolvedError('target missing'),
      outcome: {
        noTestsFound: true,
        results: [{
          file: 'failed.test.md',
          status: 'failed',
          error: new AiResponseInvalidError('would otherwise select exit 3'),
        }, {
          file: 'ambiguous.test.md',
          status: 'generated',
          planFile: 'ambiguous.ambercast.plan.json',
          ambiguities: ['legacy ambiguity-shaped data'],
        }],
      },
    } as unknown as GenerateReportInput);

    expect(output.exitCode).toBe(2);
    expect(output.envelope.results).toEqual([]);
    expect(output.envelope.errors).toHaveLength(1);
  });

  it('selects exit 5 with an error-free zero summary for a disallowed zero-match outcome', () => {
    const output = report({ outcome: { noTestsFound: true, results: [] } });

    expect(output.exitCode).toBe(5);
    expect(output.envelope.summary).toEqual({ total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 });
    expect(output.envelope.errors).toEqual([]);
  });

  it.each([
    ['allow-empty', { dryRun: false, allowEmpty: true, list: false }],
    ['list', { dryRun: false, allowEmpty: false, list: true }],
  ] as const)('keeps a zero-match %s outcome successful', (_description, options) => {
    const output = buildGenerateReport({ ...BASE, options, outcome: { noTestsFound: true, results: [], interrupted: false } });

    expect(output.exitCode).toBe(0);
  });

  it('selects the highest-priority exit code across all failed files regardless of order', () => {
    const results = [
      { file: 'first.test.md', status: 'failed' as const, error: new AiResponseInvalidError('first') },
      { file: 'second.test.md', status: 'failed' as const, error: new TargetUnresolvedError('second') },
    ];
    const output = report({
      outcome: {
        noTestsFound: false,
        results,
      },
    });
    const reversedOutput = report({
      outcome: { noTestsFound: false, results: [...results].reverse() },
    });

    expect(output.exitCode).toBe(2);
    expect(reversedOutput.exitCode).toBe(2);
  });

  it('lets a failed file outrank a disallowed zero-match outcome', () => {
    const output = report({
      outcome: {
        noTestsFound: true,
        results: [{ file: 'failed.test.md', status: 'failed', error: new AiResponseInvalidError('invalid response') }],
      },
    });

    expect(output.exitCode).toBe(3);
  });

  it('selects exit 3 over exit 4 across failed files regardless of order', () => {
    const results = [
      { file: 'environment.test.md', status: 'failed' as const, error: new AiResponseInvalidError('invalid response') },
      { file: 'artifact.test.md', status: 'failed' as const, error: new MissingPlanError('plan is missing') },
    ];
    const output = report({ outcome: { noTestsFound: false, results } });
    const reversedOutput = report({
      outcome: { noTestsFound: false, results: [...results].reverse() },
    });

    expect(output.exitCode).toBe(3);
    expect(reversedOutput.exitCode).toBe(3);
  });

  it('uses unexpected-crash when a failed outcome has no classified error', () => {
    const output = report({
      outcome: {
        noTestsFound: false,
        results: [{ file: 'failed.test.md', status: 'failed' }],
      },
    });

    expect(output.exitCode).toBe(3);
  });

  it('emits one ordered case-scoped error for every failed file', () => {
    const output = report({
      outcome: {
        noTestsFound: false,
        results: [
          { file: 'first.test.md', status: 'failed', error: new TargetUnresolvedError('first failure') },
          { file: 'second.test.md', status: 'failed', error: new AiResponseInvalidError('second failure') },
        ],
      },
    });

    expect(output.envelope.errors).toEqual([
      expect.objectContaining({ scope: 'case', caseId: 'first.test.md', code: 'TARGET_UNRESOLVED' }),
      expect.objectContaining({ scope: 'case', caseId: 'second.test.md', code: 'AI_RESPONSE_INVALID' }),
    ]);
  });

  it('lets a failed file take precedence over ambiguity-shaped successful results', () => {
    const output = buildGenerateReport({
      ...BASE,
      outcome: {
        noTestsFound: false,
        interrupted: false,
        results: [
          { file: 'failed.test.md', status: 'failed', error: new AiResponseInvalidError('invalid response') },
          { file: 'ambiguous.test.md', status: 'generated', planFile: 'ambiguous.ambercast.plan.json', ambiguities: ['unclear'] },
        ],
      },
    });

    expect(output.exitCode).toBe(3);
  });

  it.each(['generated', 'would-generate'] as const)('ignores ambiguity-shaped successful %s results after strict removal', (status) => {
    const outcome = {
      noTestsFound: false,
      interrupted: false,
      results: [{ file: 'login.test.md', status, planFile: 'login.ambercast.plan.json', ambiguities: ['unclear'] }],
    };

    expect(buildGenerateReport({ ...BASE, outcome }).exitCode).toBe(0);
    expect(buildGenerateReport({ ...BASE, outcome }).envelope.results[0]).toMatchObject({ status, ambiguities: ['unclear'] });
  });

  it.each(['skipped-fresh', 'listed', 'failed'] as const)('ignores ambiguity-shaped data on a %s result for exit policy', (status) => {
    const result = status === 'failed'
      ? { file: 'login.test.md', status, error: new AiResponseInvalidError('failed'), ambiguities: ['ignored'] }
      : status === 'listed'
        ? { file: 'login.test.md', status, ambiguities: ['ignored'] }
        : { file: 'login.test.md', status, planFile: 'login.ambercast.plan.json', ambiguities: ['ignored'] };
    const output = buildGenerateReport({
      ...BASE,
      outcome: { noTestsFound: false, results: [result], interrupted: false },
    });

    expect(output.exitCode).toBe(status === 'failed' ? 3 : 0);
  });
});

describe('buildGenerateReport secret projection', () => {
  const secrets = [{ name: 'LOGIN_PASSWORD', stepId: 'fill-password', envVar: 'AMBERCAST_SECRET_LOGIN_PASSWORD', allowed: true, selectionSource: 'target-slug' }] as const;
  const warnings = [{ kind: 'secret-name-reused-across-targets', name: 'LOGIN_PASSWORD', stepIds: ['fill-password', 'fill-confirmation'] }] as const;

  it.each(['generated', 'would-generate'] as const)('projects secrets and warnings for %s', (status) => {
    const output = report({ outcome: { noTestsFound: false, results: [{ file: 'login.test.md', status, planFile: 'login.plan.json', ambiguities: [], secrets, warnings }] } as unknown as GenerateOutcome });
    expect(output.envelope.results[0]).toMatchObject({ status, secrets, warnings });
  });

  it('keeps matching secret refs from separate steps as distinct projected rows', () => {
    const repeatedRefSecrets = [
      { name: 'password', stepId: 'fill-password', envVar: 'AMBERCAST_SECRET_PASSWORD', allowed: true, selectionSource: 'target-slug' },
      { name: 'password', stepId: 'verify-account', envVar: 'AMBERCAST_SECRET_PASSWORD', allowed: true, selectionSource: 'target-slug' },
    ] as const;

    const output = report({ outcome: { noTestsFound: false, results: [{
      file: 'login.test.md', status: 'generated', planFile: 'login.plan.json', ambiguities: [], secrets: repeatedRefSecrets, warnings: [],
    }] } as unknown as GenerateOutcome });

    expect(output.envelope.results[0]).toMatchObject({ secrets: repeatedRefSecrets });
  });

  it('projects reconstructed secret evidence only for dry-run skipped-fresh', () => {
    const dryRun = report({ options: { ...BASE.options, dryRun: true }, outcome: { noTestsFound: false, results: [{ file: 'dry.test.md', status: 'skipped-fresh', planFile: 'dry.plan.json', secrets, warnings }] } as unknown as GenerateOutcome });
    const normal = report({ outcome: { noTestsFound: false, results: [{ file: 'normal.test.md', status: 'skipped-fresh', planFile: 'normal.plan.json' }] } as unknown as GenerateOutcome });
    expect(dryRun.envelope.results[0]).toMatchObject({ status: 'skipped-fresh', dryRun: true, secrets, warnings });
    expect(normal.envelope.results[0]).not.toHaveProperty('secrets');
    expect(normal.envelope.results[0]).not.toHaveProperty('warnings');
  });
});

describe('buildGenerateReport v3 interruption accounting', () => {
  it('adds one run-scoped interruption error, identity-only skipped rows, and exit 3 without inflating errored', () => {
    const output = report({ outcome: {
      noTestsFound: false,
      interrupted: true,
      results: [{ file: 'done.test.md', status: 'generated', planFile: 'done.plan.json', ambiguities: [] }, { file: 'pending.test.md', status: 'skipped' }],
    } } as unknown as Omit<GenerateReportInput, keyof typeof BASE>);

    expect(output.exitCode).toBe(3);
    expect(output.envelope.schemaVersion).toBe('3.14');
    expect(output.envelope.summary).toEqual({ total: 2, passed: 1, failed: 0, errored: 0, skipped: 1 });
    expect(output.envelope.errors).toEqual([expect.objectContaining({ scope: 'run', code: 'INTERRUPTED' })]);
    expect(output.envelope.results[1]).toEqual({ id: 'pending.test.md', file: 'pending.test.md', status: 'skipped' });
  });

  it.each([
    ['usage 2', new TargetUnresolvedError('usage'), 2],
    ['artifact 4', new MissingPlanError('artifact'), 3],
    ['environment 3', new AiResponseInvalidError('environment'), 3],
    ['ambiguity-shaped success', undefined, 3],
    ['zero-match 5', undefined, 3],
    ['success 0', undefined, 3],
  ] as const)('emits exactly one run interruption error and applies 2/4/1/5/0 priority against %s', (_name, error, expectedExitCode) => {
    const output = report({
      options: _name === 'zero-match 5' ? { ...BASE.options, allowEmpty: false }
        : BASE.options,
      outcome: {
        noTestsFound: _name === 'zero-match 5',
        interrupted: true,
        results: error === undefined
          ? (_name === 'ambiguity-shaped success'
            ? [{ file: 'ambiguous.test.md', status: 'generated', planFile: 'ambiguous.plan.json', ambiguities: ['ambiguous'] }]
            : [])
          : [{ file: 'error.test.md', status: 'failed', error }],
      },
    } as unknown as Omit<GenerateReportInput, keyof typeof BASE>);

    const interruptions = (output.envelope.errors as readonly { readonly code: string }[]).filter((entry) => entry.code === 'INTERRUPTED');
    expect(interruptions).toEqual([expect.objectContaining({ scope: 'run', kind: 'environment', code: 'INTERRUPTED' })]);
    expect(interruptions[0]).not.toHaveProperty('caseId');
    expect(output.exitCode).toBe(expectedExitCode);
  });

  it('promotes a failed result and its matching case error to one errored identity', () => {
    const output = report({ outcome: {
      noTestsFound: false,
      results: [{ file: 'same.test.md', status: 'failed', error: new FsIoError('read failed') }],
    } });

    expect(output.envelope.summary).toEqual({ total: 1, passed: 0, failed: 0, errored: 1, skipped: 0 });
  });

  it('keeps every command-error envelope all-zero even when interruption-shaped fields are supplied', () => {
    const output = report({ error: new TargetUnresolvedError('invalid command') });
    expect(output.envelope.summary).toEqual({ total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 });
  });
});
