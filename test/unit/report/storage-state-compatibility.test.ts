import { describe, expect, it } from 'vitest';
import { run } from '#usecases/run.js';
import { buildRunReport } from '#usecases/run-report.js';
import { createScenario, writePrompt, seedFreshArtifacts, DEFAULT_OPTIONS } from '../../support/run-scenario.js';
import { assertDiagnosable, assertZeroAiCalls } from '../../support/report-assertions.js';

describe('issue 754 existing replay compatibility', () => {
  it('keeps the complete fixed-clock report unchanged without saved-state configuration', async () => {
    const scenario = createScenario();
    const path = await writePrompt(scenario.recordingStorage.storage);
    await seedFreshArtifacts(scenario.recordingStorage.storage, path, [
      { id: 'assert-dashboard', kind: 'assert', check: 'url-matches', pattern: '/dashboard/.*' },
    ]);
    const outcome = await run(scenario.deps, { ...DEFAULT_OPTIONS, resolve: false });
    const output = buildRunReport({ startedAt: '2026-08-09T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome });
    const { schemaVersion: _schemaVersion, ...report } = output.envelope;
    expect(output.exitCode).toBe(0);
    expect(report).toEqual({ command: 'run', startedAt: '2026-08-09T00:00:00Z', durationMs: 0,
      reportPersistence: 'not-attempted', summary: { total: 1, passed: 1, failed: 0, errored: 0, skipped: 0 },
      errors: [], results: [{ id: '/workspace/tests/login.test.md', file: '/workspace/tests/login.test.md',
        planFile: '/workspace/tests/login.ambercast.plan.json',
        status: 'passed', durationMs: 0, aiCalls: 0,
        sessions: { web: { surface: 'web', executor: { kind: 'playwright', browser: 'chromium' }, state: 'closed' } },
        replayReadiness: { status: 'ready' }, warnings: [],
        explanation: 'Replay completed successfully.',
        steps: [{ id: 'assert-dashboard', type: 'assert', target: 'web', status: 'passed' }] }] });
    assertDiagnosable(output.envelope);
    assertZeroAiCalls(output.envelope);
    expect(scenario.resolveAiExecutor).not.toHaveBeenCalled();
  });
});
