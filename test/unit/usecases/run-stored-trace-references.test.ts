import { describe, expect, it } from 'vitest';
import type { GroundingDocument, TraceRecord } from '#core/ir/schema.js';
import { assessReplayReadiness } from '#usecases/replay-readiness.js';
import { run } from '#usecases/run.js';
import { buildRunReport } from '#usecases/run-report.js';
import { elementRefKey } from '../../doubles/fake-browser-session.js';
import { createFakeAiExecutor } from '../../doubles/fake-ai-executor.js';
import { assertDiagnosable, assertZeroAiCalls } from '../../support/report-assertions.js';
import {
  aiStep, createFakeBrowserSession, createScenario, DEFAULT_OPTIONS, EMAIL,
  elementGrounding, intentDigestsFor, liveEntries, seedFreshArtifacts, writePrompt, type TestStep,
} from '../../support/run-scenario.js';

const STEP = 'recorded-ai';
const CRITERION = 'dashboard-reached';
const BAD_URL = '/users/{{destination}}';
const MISS = 'AI trace replay missed because AI resolution is not permitted. Pass --resolve to permit resolution.';
const UNCOVERED = 'AI-directed replay has no covered trace because AI resolution is not permitted. Pass --resolve to permit resolution.';
const REPLAY = { ...DEFAULT_OPTIONS, resolve: false };
const READY = { type: 'assert', check: 'text-visible', text: 'Dashboard' } as const;
const BEFORE = { id: 'visit-first', kind: 'action', action: 'navigate', url: '/before' } as const;
const CAPTURE: TestStep = {
  id: 'capture-destination', kind: 'capture', target: EMAIL, variable: 'destination',
  intent: { description: 'Email', roleHint: 'textbox', sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 5 } },
};
const BAD_EVENTS = [
  { type: 'navigate', url: '/stored-first' },
  { type: 'navigate', url: BAD_URL },
] as const;

function trace(covered: boolean, events: TraceRecord['events'] = [...BAD_EVENTS], verification: TraceRecord['verification'] = [READY]): TraceRecord {
  return { events, verification, ...(covered ? { verificationCoverage: { [CRITERION]: 0 } } : {}) };
}

async function setup(entries: GroundingDocument['entries'], steps: readonly TestStep[] = [aiStep()], passed = true, captured = 'dashboard-slug') {
  const scenario = createScenario();
  const makeSession = () => createFakeBrowserSession(liveEntries([EMAIL]), {
    captureValues: new Map([[elementRefKey(EMAIL), { text: captured, value: captured }]]),
    assertOutcome: passed ? { passed: true } : { passed: false, message: 'Dashboard is absent.' },
  });
  const session = makeSession();
  scenario.sessionFactory.mockReturnValue(session);
  const storage = scenario.recordingStorage.storage;
  const testPath = await writePrompt(storage);
  const plan = await seedFreshArtifacts(storage, testPath, steps, entries);
  const path = scenario.deps.layout.groundingPathFor(testPath);
  return { ...scenario, plan, session, makeSession, read: () => storage.readText(path) };
}

function entry(record: TraceRecord, id = STEP): GroundingDocument['entries'] {
  return { [id]: { kind: 'ai', trace: record } };
}

function report(outcome: Awaited<ReturnType<typeof run>>) {
  const result = buildRunReport({
    startedAt: '2026-08-09T00:00:00Z', durationMs: 0,
    options: { allowEmpty: false, list: false }, outcome,
  });
  assertDiagnosable(result.envelope);
  return result;
}

function expectMiss(outcome: Awaited<ReturnType<typeof run>>, message = MISS, stepId = STEP, reason = 'recoverable-miss') {
  const result = report(outcome);
  assertZeroAiCalls(result.envelope);
  expect(result.exitCode).toBe(4);
  expect(result.envelope.errors).toEqual([expect.objectContaining({
    code: 'GROUNDING_UNRESOLVED', message, details: { stepId, reason },
  })]);
  expect(outcome.results[0]?.error).toHaveProperty('details', { stepId, reason });
}

function readiness(reason: 'trace-uncovered' | 'no-entry') {
  return { status: 'not-ready', reason: 'steps-unresolved', steps: [{ id: STEP, reason }] };
}

describe.each([['covered', true], ['legacy', false]] as const)('TEST-9 %s stored trace', (_shape, covered) => {
  it('misses without replaying either stored event when resolution is off', async () => {
    const scenario = await setup(entry(trace(covered)), [BEFORE, aiStep()]);
    const outcome = await run(scenario.deps, REPLAY);
    expect.soft(scenario.session.operations()).toEqual([
      { type: 'perform', action: { type: 'navigate', url: '/before' } },
    ]);
    expect.soft(scenario.resolveAiExecutor).not.toHaveBeenCalled();
    expectMiss(outcome);
  });

  it.each(['replace', 'provider failure', 'caller interruption', 'snapshot', 'failed assertion', 'later failure', 'write-back disabled'] as const)(
    'handles %s after discarding the stored trace',
    async (mode) => {
      const later: TestStep = { id: 'later-check', kind: 'assert', check: 'text-visible', text: 'Later evidence', timeoutMs: 0 };
      const scenario = await setup(entry(trace(covered)), mode === 'later failure' ? [aiStep(), later] : undefined, mode !== 'failed assertion');
      const before = await scenario.read();
      const abort = new AbortController();
      const firstSession = mode === 'later failure'
        ? createFakeBrowserSession(new Map(), { assertOutcomes: [{ passed: true }, { passed: false, message: 'Later evidence is absent.' }] })
        : scenario.session;
      scenario.sessionFactory.mockReturnValue(firstSession);
      const terminalResults: boolean[] = [];
      const observed: { priorTrace: boolean; operations: unknown[] }[] = [];
      const executor = createFakeAiExecutor({
        async executeAgentic(request) {
          observed.push({ priorTrace: Object.hasOwn(request, 'priorTrace'), operations: [...firstSession.operations()] });
          if (mode === 'provider failure' || mode === 'caller interruption') {
            await request.controller.perform({ type: 'navigate', url: '/partial' });
            await request.controller.evaluateAssert(READY, CRITERION);
            if (mode === 'provider failure') return { outcome: 'failure' };
            abort.abort();
          }
          else if (mode === 'snapshot') await request.controller.snapshotForResolution();
          else {
            await request.controller.perform({ type: 'navigate', url: '/replacement' });
            const result = await request.controller.evaluateAssert(READY, CRITERION);
            terminalResults.push(result.passed);
          }
          return { outcome: 'success' };
        },
      });
      scenario.resolveAiExecutor.mockResolvedValue(executor);
      const deps = mode === 'write-back disabled'
        ? { ...scenario.deps, config: { ...scenario.deps.config, grounding: { repositoryPolicy: 'committed', localWriteBack: 'explicit' } as const } }
        : scenario.deps;
      const outcome = await run(deps, { ...DEFAULT_OPTIONS, updateCache: mode !== 'write-back disabled', signal: abort.signal });
      expect.soft(observed).toEqual([{ priorTrace: false, operations: [] }]);
      expect.soft(scenario.resolveAiExecutor).toHaveBeenCalledTimes(1);
      if (mode === 'failed assertion') expect.soft(terminalResults).toEqual([false]);
      if (mode === 'snapshot') {
        expect.soft(firstSession.operations()).toEqual([{ type: 'snapshot-for-resolution' }]);
      }
      const after = await scenario.read();
      const stored = (JSON.parse(after) as GroundingDocument).entries;
      if (mode === 'replace' || mode === 'later failure') {
        expect.soft(after).not.toBe(before);
        expect.soft(stored[STEP]).toEqual(entry(trace(true, [{ type: 'navigate', url: '/replacement' }]))[STEP]);
      } else if (mode === 'snapshot' || mode === 'failed assertion') {
        expect.soft(after).not.toBe(before);
        expect.soft(stored).not.toHaveProperty(STEP);
      } else {
        expect.soft(after).toBe(before);
      }

      if (mode === 'caller interruption') {
        expect.soft(report(outcome).envelope.errors).toContainEqual(expect.objectContaining({ code: 'INTERRUPTED' }));
      } else {
        expect.soft(outcome.results[0]?.result.status).toBe(
          mode === 'provider failure' ? 'error' : mode === 'later failure' ? 'failed' : 'passed',
        );
      }

      if (mode === 'provider failure') {
        expect.soft(report(outcome).envelope.errors).toContainEqual(expect.objectContaining({ code: 'AGENTIC_STEP_FAILED' }));
      }
      if (mode === 'later failure') {
        expect.soft(outcome.results[0]?.result.steps).toEqual([
          expect.objectContaining({ id: STEP, status: 'passed' }),
          expect.objectContaining({ id: 'later-check', status: 'failed' }),
        ]);
      }

      const nextSession = mode === 'later failure'
        ? createFakeBrowserSession(new Map(), { assertOutcomes: [{ passed: true }, { passed: false, message: 'Later evidence is absent.' }] })
        : scenario.makeSession();
      scenario.sessionFactory.mockReturnValue(nextSession);
      scenario.resolveAiExecutor.mockClear();
      const next = await run(deps, REPLAY);
      expect.soft(scenario.resolveAiExecutor).not.toHaveBeenCalled();
      assertZeroAiCalls(report(next).envelope);
      expect.soft(await scenario.read()).toBe(after);
      if (mode === 'replace' || mode === 'later failure') {
        expect.soft(next.results[0]?.result.status).toBe(mode === 'replace' ? 'passed' : 'failed');
        expect.soft(next.results[0]?.result.replayReadiness).toEqual({ status: 'ready' });
        expect.soft(nextSession.operations()).toContainEqual({ type: 'perform', action: { type: 'navigate', url: '/replacement' } });
      } else if (mode === 'snapshot' || mode === 'failed assertion') {
        expect.soft(next.results[0]?.result.replayReadiness).toEqual(readiness('no-entry'));
        expectMiss(next, UNCOVERED, STEP, 'missing');
      } else {
        expect.soft(next.results[0]?.result.replayReadiness).toEqual(readiness('trace-uncovered'));
        expect.soft(nextSession.operations()).toEqual([]);
        expectMiss(next);
      }
    },
  );
});

describe('stored reference controls', () => {
  it.each([
    ['fill text', [{ type: 'fill', element: EMAIL, value: '{{destination}}' }], [READY]],
    ['assertion text', [], [{ ...READY, text: '{{destination}}' }]],
    ['encoded braces', [{ type: 'navigate', url: '/users/%7B%7Bdestination%7D%7D' }], [READY]],
  ] as const)('replays %s', async (_name, events, verification) => {
    const scenario = await setup({
      ...elementGrounding([CAPTURE.id], {}, undefined, intentDigestsFor([CAPTURE])),
      ...entry(trace(true, [...events], [...verification])),
    }, [CAPTURE, aiStep()]);
    const outcome = await run(scenario.deps, REPLAY);
    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(scenario.session.operations()).toContainEqual(expect.objectContaining({ type: 'capture-value' }));
    assertZeroAiCalls(report(outcome).envelope);
    expect(scenario.session.operations()).toContainEqual({ type: 'evaluate-assert', check: { check: verification[0].check, text: verification[0].text } });
    for (const action of events) {
      const input = action.type === 'fill' ? { type: 'fill', value: action.value } : action;
      expect(scenario.session.operations()).toContainEqual({ type: 'perform', action: expect.objectContaining(input) });
    }
  });

  it.each([
    ['malformed', '/users/{{run.destination }}'],
    ['not-captured', '/users/{{run.destination}}'],
  ])('keeps a %s stored navigate an integrity violation', async (_name, url) => {
    const scenario = await setup(entry(trace(true, [BAD_EVENTS[0], { type: 'navigate', url }])));
    expectIntegrity(await run(scenario.deps, DEFAULT_OPTIONS));
    expect(scenario.sessionFactory).not.toHaveBeenCalled();
    expect(scenario.resolveAiExecutor).not.toHaveBeenCalled();
  });
});

it('TEST-11 marks the stored trace uncovered and reports its integrity violation on replay', async () => {
  const scenario = await setup(entry(trace(true, [{ type: 'navigate', url: '/{{captured}}/{{run.none}}' }])));
  expect.soft(assessReplayReadiness(scenario.plan, { kind: 'text', text: await scenario.read() }))
    .toEqual(readiness('trace-uncovered'));
  expectIntegrity(await run(scenario.deps, REPLAY));
  expect(scenario.sessionFactory).not.toHaveBeenCalled();
  expect(scenario.resolveAiExecutor).not.toHaveBeenCalled();
});

function expectIntegrity(outcome: Awaited<ReturnType<typeof run>>) {
  const result = report(outcome);
  expect(result.exitCode).toBe(4);
  expect(result.envelope.errors).toEqual([expect.objectContaining({ code: 'INTEGRITY_VIOLATION' })]);
  assertZeroAiCalls(result.envelope);
}

describe('TEST-10 stored trace preflight', () => {
  it.each([
    ['covered bad navigate', entry(trace(true)), MISS, 'recoverable-miss'],
    ['legacy bad navigate', entry(trace(false)), MISS, 'recoverable-miss'],
    ['clean legacy trace', entry(trace(false, [BAD_EVENTS[0]])), UNCOVERED, 'recoverable-miss'],
    ['missing entry', {}, UNCOVERED, 'missing'],
  ] as const)('does not launch for a leading %s', async (_name, entries, message, reason) => {
    const scenario = await setup(entries);
    const outcome = await run(scenario.deps, REPLAY);
    expect.soft(scenario.sessionFactory).not.toHaveBeenCalled();
    expectMiss(outcome, message, STEP, reason);
  });

  const crossOrigin = trace(true, [...BAD_EVENTS, { type: 'navigate', url: 'https://other.test/path' }]);
  const invalidCoverage = { ...trace(true), verificationCoverage: { [CRITERION]: 1 } };
  it.each([
    ['cross-origin navigate in the same trace', entry(crossOrigin), [aiStep()]],
    ['invalid coverage in the same trace', entry(invalidCoverage), [aiStep()]],
    ['an unsafe later trace', { ...entry(trace(true)), ...entry(crossOrigin, 'later-ai') }, [aiStep(), aiStep('later-ai')]],
  ] as const)('prioritizes integrity for %s', async (_name, entries, steps) => {
    const scenario = await setup(entries, steps);
    expectIntegrity(await run(scenario.deps, REPLAY));
    expect(scenario.sessionFactory).not.toHaveBeenCalled();
    expect(scenario.resolveAiExecutor).not.toHaveBeenCalled();
  });

  it.each([false, true])('prioritizes integrity that only the captured value reveals at the step (resolve %s)', async (resolve) => {
    const scenario = await setup({
      ...elementGrounding([CAPTURE.id], {}, undefined, intentDigestsFor([CAPTURE])),
      ...entry(trace(true, [...BAD_EVENTS, { type: 'navigate', url: '{{run.destination}}' }])),
    }, [CAPTURE, aiStep()], true, 'https://other.test/path');
    const before = await scenario.read();
    const outcome = await run(scenario.deps, { ...DEFAULT_OPTIONS, resolve });
    expectIntegrity(outcome);
    expect(outcome.results[0]?.result.steps?.[0]).toMatchObject({ id: CAPTURE.id, status: 'passed' });
    expect(scenario.session.operations().filter(({ type }) => type === 'perform')).toEqual([]);
    expect(scenario.resolveAiExecutor).not.toHaveBeenCalled();
    expect(await scenario.read()).toBe(before);
  });

  it('reports the first step ID and message when two traces miss', async () => {
    const scenario = await setup({
      ...entry(trace(true)), ...entry(trace(false, [BAD_EVENTS[0]]), 'later-ai'),
    }, [aiStep(), aiStep('later-ai')]);
    const outcome = await run(scenario.deps, REPLAY);
    expect.soft(scenario.sessionFactory).not.toHaveBeenCalled();
    expectMiss(outcome);
  });
});
