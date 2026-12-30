import { describe, expect, it } from 'vitest';
import { AiExecutorUnavailableError } from '#core/errors/ai-executor-unavailable-error.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { AgenticStepFailedError } from '#core/errors/agentic-step-failed-error.js';
import { CaseAbortedError } from '#core/errors/case-aborted-error.js';
import { FsIoError } from '#core/errors/fs-io-error.js';
import { GroundingUnresolvedError } from '#core/errors/grounding-unresolved-error.js';
import { InterruptedError } from '#core/errors/interrupted-error.js';
import { MissingPlanError } from '#core/errors/missing-plan-error.js';
import { PromptPathInvalidError } from '#core/errors/prompt-path-invalid-error.js';
import { UnexpectedCrashError } from '#core/errors/unexpected-crash-error.js';
import type { AmbercastError } from '#core/errors/types.js';
import {
  buildHealReport,
  type HealReportInput,
  type SettledHealCaseOutcome,
  type SettledHealOutcome,
} from '#usecases/heal-report.js';
import type { HealCaseOutcome } from '#usecases/heal.js';
import { assertDiagnosable, assertNoSecretDisclosure } from '../../support/report-assertions.js';
import { loginReplacement, noAcceptedRepair } from '../../support/repair-proposal-fixtures.js';

const BASE = {
  startedAt: '2026-08-25T00:00:00Z',
  durationMs: 4,
  options: { allowEmpty: false, list: false },
} as const;

function healed(
  repairOutcome: HealCaseOutcome['repairOutcome'] = 'healed',
  error?: AmbercastError,
): SettledHealCaseOutcome {
  return {
    id: 'login.test.md', file: 'login.test.md', planFile: 'login.ambercast.plan.json', repairOutcome,
    application: repairOutcome === 'unresolved' ? 'no-artifact-change' : repairOutcome === 'no-changes-needed' ? 'no-artifact-change' : 'applied', stopReason: 'settled',
    steps: [], sessions: {}, explanation: `The case is ${repairOutcome}.`, durationMs: 4, aiCalls: 3,
    baselineFirstFailureIndex: 0, finalFirstFailureIndex: repairOutcome === 'healed' ? 1 : 0,
    stage3Error: error, finalReplayError: undefined, repairTrace: [],
  };
}

function outcome(overrides: Partial<SettledHealOutcome> = {}): SettledHealOutcome {
  return { results: [healed()], errors: [], noTestsFound: false, listed: [], skipped: [], interrupted: false, ...overrides };
}

function report(input: { readonly outcome?: SettledHealOutcome; readonly error?: AmbercastError; readonly options?: HealReportInput['options'] }) {
  return buildHealReport({ ...BASE, ...input } as HealReportInput);
}

describe('buildHealReport', () => {
  it.each(['healed', 'partially-healed', 'unresolved', 'no-changes-needed'] as const)(
    'TEST-380-A/E7 projects the settled %s proposal without internal state', repairOutcome => {
      const sentinel = 'private-artifact-proposal-sentinel';
      const original = healed(repairOutcome);
      const repairProposal = repairOutcome === 'healed' || repairOutcome === 'partially-healed'
        ? { application: 'applied', changes: [loginReplacement], explanationCode: 'changes-available' }
        : noAcceptedRepair;
      const settled = { ...original, repairProposal, proposalChanges: () => sentinel, artifactTexts: { plan: sentinel, grounding: sentinel } };
      const output = report({ outcome: outcome({ results: [settled] }) });
      const row = output.envelope.results[0];
      assertDiagnosable(output.envelope);
      assertNoSecretDisclosure({ secrets: { privateArtifact: sentinel }, report: output.envelope });
      expect(row).toMatchObject({ status: 'completed', repairOutcome, application: original.application,
        stopReason: original.stopReason, repairProposal });
      expect(row).not.toHaveProperty('proposalChanges');
      expect(row).not.toHaveProperty('artifactTexts');
    },
  );
  it('emits the shared 3.16 schema version', () => {
    expect(report({ outcome: outcome() }).envelope.schemaVersion).toBe('3.16');
  });

  it.each([
    ['applied', 0], ['preview-only', 0], ['declined', 1], ['apply-failed', 3], ['partially-applied', 3],
  ] as const)('TEST-7 preserves ordered healed warnings and %s application with exit %i', (application, exitCode) => {
    const warnings = [
      { kind: 'generator-assumption' as const, message: 'A' },
      { kind: 'generator-assumption' as const, message: ' B ' },
      { kind: 'generator-assumption' as const, message: 'A' },
    ];
    const row = { ...healed(), repairOutcome: 'healed' as const, application, warnings,
      repairTrace: [{ stage: 'stage3' as const, outcome: 'accepted' as const }] };
    const errors = application === 'apply-failed' || application === 'partially-applied'
      ? [{ file: row.file, error: new FsIoError('write failed', { partiallyWritten: application === 'partially-applied' ? ['plan'] : [] }) }]
      : [];
    const output = report({ outcome: outcome({ results: [row], errors }) });
    expect(output.envelope.results[0]).toMatchObject({ status: 'completed', repairOutcome: 'healed', application, warnings, repairTrace: row.repairTrace });
    expect(output.exitCode).toBe(exitCode);
    assertDiagnosable(output.envelope);
  });

  it('serializes a completed healed candidate without exposing internal progress indices, for a case with no Stage 3 activity', () => {
    const output = report({ outcome: outcome() });

    expect(output.exitCode).toBe(0);
    expect(output.envelope.results).toEqual([expect.objectContaining({ status: 'completed', repairOutcome: 'healed', application: 'applied', aiCalls: 3 })]);
    expect(JSON.stringify(output.envelope)).not.toContain('ReachedIndex');
    expect(JSON.stringify(output.envelope)).not.toContain('stage3');
  });

  it('passes repairTrace through unchanged when a completed case records Stage 2 and Stage 3 activity', () => {
    const repairTrace = [
      { stage: 'stage2' as const, stepId: 'click-submit', outcome: 'rejected' as const, reason: 'no-advance' as const },
      { stage: 'stage3' as const, outcome: 'not-passing' as const, firstFailureIndex: -1 },
    ];
    const output = report({ outcome: outcome({ results: [{ ...healed('unresolved'), repairTrace }] }) });

    expect(output.envelope.results).toEqual([
      expect.objectContaining({ repairTrace }),
    ]);
  });

  it('passes through an empty no-changes-needed repairTrace unchanged', () => {
    const output = report({ outcome: outcome({ results: [{ ...healed('no-changes-needed'), repairTrace: [] }] }) });

    expect(output.envelope.results).toEqual([
      expect.objectContaining({ repairOutcome: 'no-changes-needed', repairTrace: [] }),
    ]);
  });

  it.each([0, 1, 7])('passes through the case-scoped admitted provider count %i without deriving it from nested rows', (aiCalls) => {
    const output = report({ outcome: outcome({ results: [{ ...healed(), aiCalls }] }) });

    expect(output.envelope.results).toEqual([
      expect.objectContaining({ status: 'completed', aiCalls }),
    ]);
  });

  it.each(['partially-healed', 'unresolved'] as const)('classifies %s as an unconditional exit-1 healing failure', (repairOutcome) => {
    expect(report({ outcome: outcome({ results: [healed(repairOutcome)] }) }).exitCode).toBe(1);
  });

  it('uses stage3Error and finalReplayError in normal exit-code priority selection', () => {
    const output = report({ outcome: outcome({ results: [{ ...healed('unresolved'), stage3Error: new AiExecutorUnavailableError('offline'), finalReplayError: new FsIoError('evidence failed') }] }) });

    expect(output.exitCode).toBe(3);
    expect(output.envelope.errors).toEqual([
      expect.objectContaining({ scope: 'case', caseId: 'login.test.md', code: 'AI_EXECUTOR_UNAVAILABLE' }),
      expect.objectContaining({ scope: 'case', caseId: 'login.test.md', code: 'FS_IO_ERROR' }),
    ]);
    assertDiagnosable(output.envelope);
  });

  it('appends Stage 3 then final-replay errors per row after preflight errors and before run interruption', () => {
    const first = { ...healed('unresolved'), stage3Error: new AiResponseInvalidError('invalid generation', { issues: [{ code: 'invalid-json', path: [] }] }), finalReplayError: new GroundingUnresolvedError('missing grounding', { stepId: 'submit', reason: 'missing' }) };
    const second = { ...healed('unresolved'), id: 'second.test.md', file: 'second.test.md', stage3Error: new FsIoError('write failed'), finalReplayError: new FsIoError('read failed') };
    const output = report({ outcome: outcome({
      results: [first, second],
      errors: [{ file: 'preflight.test.md', error: new MissingPlanError('missing plan') }],
      interrupted: true,
    }) });

    expect(output.envelope.errors.map(({ scope, code }) => ({ scope, code }))).toEqual([
      { scope: 'case', code: 'MISSING_PLAN' },
      { scope: 'case', code: 'AI_RESPONSE_INVALID' },
      { scope: 'case', code: 'GROUNDING_UNRESOLVED' },
      { scope: 'case', code: 'FS_IO_ERROR' },
      { scope: 'case', code: 'FS_IO_ERROR' },
      { scope: 'run', code: 'INTERRUPTED' },
    ]);
    expect(output.envelope.errors.slice(1, 3)).toEqual([
      expect.objectContaining({ caseId: first.id, code: 'AI_RESPONSE_INVALID', details: { issues: [{ code: 'invalid-json', path: [] }] } }),
      expect.objectContaining({ caseId: first.id, code: 'GROUNDING_UNRESOLVED', details: { stepId: 'submit', reason: 'missing' } }),
    ]);
    expect(output.envelope.errors.slice(3, 5)).toEqual([
      expect.objectContaining({ caseId: second.id }),
      expect.objectContaining({ caseId: second.id }),
    ]);
    assertDiagnosable(output.envelope);
  });

  it('keeps a final replay grounding failure and selects exit four over unresolved exit one', () => {
    const output = report({ outcome: outcome({ results: [{
      ...healed('unresolved'),
      finalReplayError: new GroundingUnresolvedError('missing grounding', { stepId: 'submit', reason: 'missing' }),
    }] }) });

    expect(output.exitCode).toBe(4);
    expect(output.envelope.errors).toEqual([expect.objectContaining({
      scope: 'case', caseId: 'login.test.md', code: 'GROUNDING_UNRESOLVED',
      details: { stepId: 'submit', reason: 'missing' },
    })]);
    assertDiagnosable(output.envelope);
  });

  it('reports a suggested fix and the mapped hint for a heal replay failure', () => {
    const details = { stepId: 'submit', reason: 'proposal-rejected', rejection: 'not-unique',
      proposalMatchCount: 0, suggestedFix: 'check-page-state' } as const;
    const output = report({ outcome: outcome({ results: [{
      ...healed('unresolved'),
      finalReplayError: new GroundingUnresolvedError('The proposed element was not uniquely present in the selected snapshot.', details),
    }] }) });
    assertDiagnosable(output.envelope);
    expect(output.exitCode).toBe(4);
    expect(output.envelope.errors).toEqual([expect.objectContaining({
      code: 'GROUNDING_UNRESOLVED', details,
      hint: "The AI's answer did not match the page. Running `ambercast run --resolve` again may succeed; it restarts the case from its first step. If it keeps failing, check that the page is what this test expects, then quote the text in the prompt and run `ambercast generate <file>`.",
    })]);
  });

  it.each([
    ['agentic failure', new AgenticStepFailedError('agent failed', { stepId: 'submit', actions: 0, assertions: 0, passedAssertions: 0, failedAssertions: 0, targetRejections: 0 }), 'AGENTIC_STEP_FAILED', { stepId: 'submit', actions: 0, assertions: 0, passedAssertions: 0, failedAssertions: 0, targetRejections: 0 }],
    ['case abort', new CaseAbortedError('case aborted', 'run-value-missing', 'submit'), 'CASE_ABORTED', { reason: 'run-value-missing', stepId: 'submit' }],
    ['unexpected crash', new UnexpectedCrashError('case crashed', undefined, { cause: new TypeError('bad value') }), 'UNEXPECTED_CRASH', { cause: { name: 'TypeError' } }],
  ] as const)('reports final replay %s without promoting its exit three above unresolved exit one', (_name, finalReplayError, code, details) => {
    const output = report({ outcome: outcome({ results: [{ ...healed('unresolved'), finalReplayError }] }) });

    expect(output.exitCode).toBe(1);
    expect(output.envelope.errors).toEqual([expect.objectContaining({ scope: 'case', caseId: 'login.test.md', code, details })]);
    assertDiagnosable(output.envelope);
  });

  it('throws when a Stage 3 interruption reaches the case report builder', () => {
    expect(() => report({ outcome: outcome({ results: [healed('unresolved', new InterruptedError())] }) })).toThrow();
  });

  it('omits a final replay prompt-path-invalid error from case errors', () => {
    const output = report({ outcome: outcome({ results: [{
      ...healed('unresolved'),
      finalReplayError: new PromptPathInvalidError('invalid prompt', { path: 'login.test.md', reason: 'not-test-md' }),
    }] }) });

    expect(output.envelope.errors).toEqual([]);
    assertDiagnosable(output.envelope);
  });

  it('maps preflight failures into case-scoped report errors rather than repair results', () => {
    const output = report({ outcome: outcome({ results: [], errors: [{ file: 'broken.test.md', error: new MissingPlanError('missing plan') }] }) });

    expect(output.envelope.results).toEqual([]);
    expect(output.envelope.errors).toEqual([expect.objectContaining({ scope: 'case', caseId: 'broken.test.md', code: 'MISSING_PLAN' })]);
    expect(output.exitCode).toBe(4);
  });

  it('renders listed and interruption-skipped identities as non-executed rows', () => {
    const output = report({ outcome: outcome({ results: [], listed: [{ file: 'listed.test.md' }], skipped: [{ file: 'later.test.md' }] }) });

    expect(output.envelope.results).toEqual([
      { id: 'listed.test.md', file: 'listed.test.md', status: 'listed' },
      { id: 'later.test.md', file: 'later.test.md', status: 'skipped' },
    ]);
  });

  it('adds one run-scoped interruption error without inventing a case identity', () => {
    const output = report({ outcome: outcome({ interrupted: true }) });

    expect(output.envelope.errors).toEqual([expect.objectContaining({ scope: 'run', code: 'INTERRUPTED' })]);
    expect(output.exitCode).toBe(3);
  });

  it('uses empty-selection policy and list mode in the shared exit-code table', () => {
    expect(report({ outcome: outcome({ results: [], noTestsFound: true }) }).exitCode).toBe(5);
    expect(report({ options: { allowEmpty: true, list: false }, outcome: outcome({ results: [], noTestsFound: true }) }).exitCode).toBe(0);
    expect(report({ options: { allowEmpty: false, list: true }, outcome: outcome({ results: [], noTestsFound: true }) }).exitCode).toBe(0);
  });

  it('passes through the command-normalized integer duration unchanged', () => {
    const output = buildHealReport({ ...BASE, durationMs: 4, outcome: outcome() });

    expect(output.envelope.durationMs).toBe(4);
  });

  it('serializes a preview-only dry-run settlement without exposing raw dryRun state', () => {
    const output = report({ outcome: outcome({ results: [{ ...healed(), application: 'preview-only' }] }) });

    expect(output.envelope.results[0]).toMatchObject({ status: 'completed', repairOutcome: 'healed', application: 'preview-only' });
  });

  it('preserves a Stage 3 secret-set rejection on its completed unresolved row', () => {
    const output = report({ outcome: outcome({ results: [{
      ...healed('unresolved'),
      application: 'no-artifact-change',
      stage3Rejection: { reason: 'secret-set-changed', added: ['Z', 'a'], removed: ['OLD'] },
    }] }) });

    expect(output.envelope.results[0]).toMatchObject({
      repairOutcome: 'unresolved',
      application: 'no-artifact-change',
      stage3Rejection: { reason: 'secret-set-changed', added: ['Z', 'a'], removed: ['OLD'] },
    });
  });

  it.each([
    ['healed', 'declined', 1],
    ['partially-healed', 'declined', 1],
    ['partially-healed', 'applied', 1],
  ] as const)('selects additive exit one for %s × %s', (repairOutcome, application, exitCode) => {
    expect(report({ outcome: outcome({ results: [{ ...healed(repairOutcome), application }] }) }).exitCode).toBe(exitCode);
  });

  it.each(['apply-failed', 'partially-applied'] as const)('selects exit three from a matching %s FS_IO_ERROR', (application) => {
    const row = { ...healed(), application };
    const output = report({ outcome: outcome({ results: [row], errors: [{ file: row.file, error: new FsIoError('write failed', { partiallyWritten: application === 'partially-applied' ? ['plan'] : [] }) }] }) });
    expect(output.exitCode).toBe(3);
  });

  it('turns a command-scoped classified error into an all-zero run error report', () => {
    const output = report({ error: new FsIoError('cannot discover tests') });

    expect(output.exitCode).toBe(3);
    expect(output.envelope.results).toEqual([]);
    expect(output.envelope.errors).toEqual([expect.objectContaining({ scope: 'run', code: 'FS_IO_ERROR' })]);
  });

  it('maps PROMPT_PATH_INVALID into an empty run-scoped report', () => {
    const output = report({ error: new PromptPathInvalidError('invalid prompt path', { path: '/workspace/tests/login.md', reason: 'not-test-md' }) });

    expect(output.envelope.results).toEqual([]);
    expect(output.envelope.summary.total).toBe(0);
    expect(output.envelope.errors).toEqual([expect.objectContaining({ scope: 'run', code: 'PROMPT_PATH_INVALID' })]);
  });
});
