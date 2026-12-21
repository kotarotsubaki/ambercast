import { afterEach, describe, expect, it, vi } from 'vitest';
import { heal } from '#usecases/heal.js';
import { buildHealReport } from '#usecases/heal-report.js';
import { StorageStateInvalidError } from '#core/errors/storage-state-invalid-error.js';
import { Step } from '#core/ir/schema.js';
import { createFakeAiExecutor } from '../../doubles/fake-ai-executor.js';
import { createFakeUiExecutor } from '../../doubles/fake-ui-executor.js';
import { createFakeBrowserSession } from '../../support/run-scenario.js';
import { createScenario, OPTIONS } from '../../support/heal-scenario.js';
import { assertDiagnosable, assertNoSecretDisclosure, collectStorageArtifacts } from '../../support/report-assertions.js';
import { savedState, STATE_PATH, STATE_FAULTS, stateStorage, type StateLaunch } from '../../support/storage-state-scenario.js';

const regeneration = vi.hoisted(() => ({ calls: 0 }));
vi.mock('#usecases/generate.js', async importOriginal => {
  const actual = await importOriginal<typeof import('#usecases/generate.js')>();
  return { ...actual, generate: async (...args: Parameters<typeof actual.generate>) => {
    regeneration.calls += 1;
    return actual.generate(...args);
  } };
});
afterEach(() => { regeneration.calls = 0; });

function report(result: Awaited<ReturnType<typeof heal>>) {
  return buildHealReport({ startedAt: '2026-08-25T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false },
    outcome: { ...result.outcome, results: result.outcome.results.map(row => ({ ...row, application: 'no-artifact-change' as const })) },
  });
}

async function scenario(fault?: typeof STATE_FAULTS[number], steps = [Step.parse({ id: 'open', kind: 'action', target: 'web', action: 'navigate', url: '/' })]) {
  const provider = createFakeAiExecutor({ execute: async () => ({ data: { steps: [], ambiguities: [] }, raw: '{"steps":[],"ambiguities":[]}' }) });
  const f = await createScenario({ aiExecutor: provider, steps, grounding: {} });
  const state = stateStorage(f.storage, fault);
  await state.storage.writeText(STATE_PATH, JSON.stringify(savedState()));
  const launch = vi.fn<StateLaunch>(async () => createFakeBrowserSession(new Map()));
  const driver = { ...createFakeUiExecutor(f.sessionFactory), launch };
  const resolveAiExecutor = vi.fn(f.deps.resolveAiExecutor);
  const targets = { web: { ...f.deps.config.targets.web!, storageState: STATE_PATH } };
  const deps = { ...f.deps, ...state, resolveAiExecutor, config: { ...f.deps.config, targets }, uiExecutor: () => driver };
  return { ...f, ...state, provider, resolveAiExecutor, launch, deps };
}

describe('heal saved-state preflight', () => {
  for (const oracle of ['launcher', 'provider', 'AI construction', 'read', 'stage3', 'envelope', 'exit', 'warnings', 'disclosure'] as const) {
    it.each(STATE_FAULTS)(`$label independently verifies ${oracle}`, async fault => {
      // A broken navigation would otherwise reach regeneration. Zero calls
      // therefore proves preflight ordering rather than a naturally AI-free case.
      const f = await scenario(fault, [Step.parse({ id: 'broken', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })]);
      const result = await heal(f.deps, OPTIONS);
      const built = report(result);
      switch (oracle) {
        case 'launcher': expect(f.launch).not.toHaveBeenCalled(); break;
        case 'provider': expect(f.provider.structuredRequests).toEqual([]); expect(f.provider.agenticRequests).toEqual([]); break;
        case 'AI construction': expect(f.resolveAiExecutor).not.toHaveBeenCalled(); break;
        case 'read': expect(f.readText.mock.calls.filter(([path]) => path === STATE_PATH)).toHaveLength(1); break;
        case 'stage3': expect(regeneration.calls).toBe(0); expect(result.outcome.results.flatMap(row => row.repairTrace)).not.toContainEqual(expect.objectContaining({ stage: 'stage3' })); break;
        case 'envelope':
          expect(built.envelope.errors).toEqual([expect.objectContaining({ code: 'STORAGE_STATE_INVALID', kind: 'usage', scope: 'case', caseId: OPTIONS.files[0], details: { target: 'web', reason: fault.reason } })]);
          assertDiagnosable(built.envelope);
          break;
        case 'exit': expect(built.exitCode).toBe(2); break;
        case 'warnings': for (const row of built.envelope.results) expect(row).not.toHaveProperty('warnings'); break;
        case 'disclosure': {
          const artifacts = await collectStorageArtifacts(f.storage, [f.deps.layout.planPathFor(OPTIONS.files[0]!), f.deps.layout.groundingPathFor(OPTIONS.files[0]!)]);
          assertNoSecretDisclosure({ secrets: { cookieName: 'marker-cookie-name-xyz', cookieValue: 'marker-cookie-value-xyz', localKey: 'marker-local-key-xyz', localValue: 'marker-local-value-xyz', sourcePath: STATE_PATH }, report: built.envelope, artifacts });
          break;
        }
      }
    });
  }

  it('treats apply-failed as terminal without constructing AI or entering Stage 3', async () => {
    const f = await scenario();
    const launch = vi.fn<StateLaunch>(async () => { throw new StorageStateInvalidError('web', 'apply-failed'); });
    const driver = { ...createFakeUiExecutor(f.sessionFactory), launch };
    const result = await heal({ ...f.deps, uiExecutor: () => driver }, OPTIONS);
    const built = report(result);
    expect.soft(built.exitCode).toBe(2);
    expect.soft(built.envelope.errors[0]).toMatchObject({ code: 'STORAGE_STATE_INVALID', details: { target: 'web', reason: 'apply-failed' } });
    expect.soft(f.resolveAiExecutor).not.toHaveBeenCalled();
    expect.soft(f.provider.structuredRequests).toEqual([]);
    expect.soft(regeneration.calls).toBe(0);
    expect.soft(result.outcome.results.flatMap(row => row.repairTrace)).not.toContainEqual(expect.objectContaining({ stage: 'stage3' }));
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('ends the case when applying state fails on the Stage 3 replay', async () => {
    const provider = createFakeAiExecutor({ execute: async () => ({
      data: { steps: [{ id: 'regenerated', kind: 'action', target: 'web', action: 'navigate', url: '/dashboard' }], ambiguities: [] },
      raw: '{}',
    }) });
    const f = await scenario(undefined, [Step.parse({ id: 'broken', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })]);
    const failure = new StorageStateInvalidError('web', 'apply-failed');
    const launch = vi.fn<StateLaunch>(async (_target, options) => {
      expect(options?.storageState).toEqual(savedState());
      if (regeneration.calls > 0) throw failure;
      return createFakeBrowserSession(new Map());
    });
    const driver = { ...createFakeUiExecutor(f.sessionFactory), launch };
    const result = await heal({ ...f.deps, resolveAiExecutor: async () => provider, uiExecutor: () => driver }, OPTIONS);
    expect(regeneration.calls).toBe(1);
    expect(launch).toHaveBeenCalled();
    expect(result.outcome.results).toEqual([]);
    expect(report(result).envelope.errors).toEqual([expect.objectContaining({
      scope: 'case', code: 'STORAGE_STATE_INVALID', details: { target: 'web', reason: 'apply-failed' },
    })]);
    expect(report(result).exitCode).toBe(2);
  });

  it.each([false, true])('shares one immutable baseline across heal replays (replace file: %s)', async replace => {
    const f = await scenario(undefined, [Step.parse({ id: 'check', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard' })]);
    const starts: unknown[] = [];
    const objects: unknown[] = [];
    const sourceAfterClose: Uint8Array[] = [];
    const original = await f.storage.readBinary(STATE_PATH);
    const launch = vi.fn<StateLaunch>(async (_target, options) => {
      starts.push(structuredClone(options?.storageState));
      objects.push(options?.storageState);
      if (options !== undefined) {
        const mutable = options.storageState as ReturnType<typeof savedState>;
        mutable.cookies[0]!.value = 'changed-by-first-context';
        mutable.origins[0]!.localStorage[0]!.value = 'changed-by-first-context';
      }
      const session = createFakeBrowserSession(new Map(), { assertOutcome: starts.length === 1 ? { passed: false, message: 'Expected dashboard, observed sign-in.' } : { passed: true } });
      const close = session.close.bind(session);
      session.close = async () => {
        await close();
        sourceAfterClose.push(await f.storage.readBinary(STATE_PATH));
        if (replace) await f.storage.writeText(STATE_PATH, JSON.stringify({ cookies: [], origins: [] }));
      };
      return session;
    });
    const driver = { ...createFakeUiExecutor(f.sessionFactory), launch };
    const result = await heal({ ...f.deps, uiExecutor: () => driver }, OPTIONS);
    expect.soft(starts.length).toBeGreaterThanOrEqual(2);
    for (const start of starts) expect.soft(start).toEqual(savedState());
    expect.soft(new Set(objects).size).toBe(objects.length);
    expect.soft(sourceAfterClose[0]).toEqual(original);
    if (!replace) expect.soft(await f.storage.readBinary(STATE_PATH)).toEqual(original);
    expect.soft(f.readText.mock.calls.filter(([path]) => path === STATE_PATH)).toHaveLength(1);
    for (const row of report(result).envelope.results) expect(row).not.toHaveProperty('warnings');
  });
});
