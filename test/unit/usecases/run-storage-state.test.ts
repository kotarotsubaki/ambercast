import { afterEach, describe, expect, it, vi } from 'vitest';
import { run } from '#usecases/run.js';
import { buildRunReport } from '#usecases/run-report.js';
import { StorageStateInvalidError } from '#core/errors/storage-state-invalid-error.js';
import { createFakeUiExecutor } from '../../doubles/fake-ui-executor.js';
import { createFakeSecretsProvider } from '../../doubles/fake-secrets-provider.js';
import { createScenario, createFakeBrowserSession, seedFreshArtifacts, writePrompt, DEFAULT_OPTIONS, RESOLVED_TARGETS, TARGETS, EMAIL, PASSWORD, PROMPT, elementGrounding, intentDigestsFor, liveEntries, aiStep, type TestStep } from '../../support/run-scenario.js';
import { elementRefKey } from '../../doubles/fake-browser-session.js';
import { assertDiagnosable, assertZeroAiCalls, assertNoSecretDisclosure, collectStorageArtifacts } from '../../support/report-assertions.js';
import { savedState, STATE_PATH, STATE_FAULTS, stateStorage, type StateLaunch } from '../../support/storage-state-scenario.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const NAVIGATE: TestStep = { id: 'open', kind: 'action', target: 'web', action: 'navigate', url: '/' };
function report(outcome: Awaited<ReturnType<typeof run>>) {
  return buildRunReport({ startedAt: '2026-08-09T00:00:00Z', durationMs: 0, options: DEFAULT_OPTIONS, outcome });
}

async function scenario(fault?: typeof STATE_FAULTS[number], steps: readonly TestStep[] = [NAVIGATE]) {
  const f = createScenario();
  const state = stateStorage(f.deps.storage, fault);
  await state.storage.writeText(STATE_PATH, JSON.stringify(savedState()));
  const path = await writePrompt(state.storage);
  await seedFreshArtifacts(state.storage, path, steps);
  const targets = { web: { ...RESOLVED_TARGETS.web, storageState: STATE_PATH } };
  const launch = vi.fn<StateLaunch>(async () => f.sessionFactory());
  const driver = { ...createFakeUiExecutor(f.sessionFactory), launch };
  const deps = { ...f.deps, ...state, config: { ...f.deps.config, targets }, uiExecutor: vi.fn(() => driver) };
  return { ...f, ...state, launch, deps, path };
}

describe('run saved-state preflight', () => {
  const oracles = ['launch', 'AI construction', 'read', 'code', 'kind', 'scope', 'details', 'exit', 'diagnosability', 'disclosure'] as const;
  for (const oracle of oracles) {
    it.each(STATE_FAULTS)(`$label independently verifies ${oracle}`, async fault => {
      const f = await scenario(fault, [NAVIGATE, aiStep()]);
      vi.stubEnv('AMBERCAST_DEBUG', '1');
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      const built = report(outcome);
      const error = built.envelope.errors[0];
      switch (oracle) {
        case 'launch': expect(f.launch).not.toHaveBeenCalled(); break;
        case 'AI construction': expect(f.resolveAiExecutor).not.toHaveBeenCalled(); break;
        case 'read': expect(f.readText.mock.calls.filter(([path]) => path === STATE_PATH)).toHaveLength(1); break;
        case 'code': expect(error?.code).toBe('STORAGE_STATE_INVALID'); break;
        case 'kind': expect(error?.kind).toBe('usage'); break;
        case 'scope': expect(error).toMatchObject({ scope: 'case', caseId: outcome.results[0]?.result.id }); break;
        case 'details': expect(error).toHaveProperty('details', { target: 'web', reason: fault.reason }); break;
        case 'exit': expect(built.exitCode).toBe(2); break;
        case 'diagnosability': assertDiagnosable(built.envelope); assertZeroAiCalls(built.envelope); break;
        case 'disclosure': {
          await f.storage.writeText(f.deps.layout.runReportPathFor(f.deps.runId), JSON.stringify(built.envelope));
          const artifacts = await collectStorageArtifacts(f.storage, [f.deps.layout.planPathFor(f.path), f.deps.layout.groundingPathFor(f.path), '/workspace/tests/.runs']);
          assertNoSecretDisclosure({ secrets: { cookieName: 'marker-cookie-name-xyz', cookieValue: 'marker-cookie-value-xyz', localKey: 'marker-local-key-xyz', localValue: 'marker-local-value-xyz', sourcePath: STATE_PATH }, report: built.envelope, artifacts });
          break;
        }
      }
    });
  }

  it('never reads state belonging to an unreferenced target', async () => {
    const f = await scenario();
    const targets = { ...f.deps.config.targets, unused: { ...RESOLVED_TARGETS.web, storageState: '/workspace/private/missing.json' } };
    const built = report(await run({ ...f.deps, config: { ...f.deps.config, targets } }, DEFAULT_OPTIONS));
    expect(built.exitCode).toBe(0);
    expect(f.readText.mock.calls.map(([path]) => path)).not.toContain('/workspace/private/missing.json');
    expect(f.readText.mock.calls.filter(([path]) => path === STATE_PATH)).toHaveLength(1);
  });

  it('checks a later target before opening even the first target session', async () => {
    const f = await scenario(STATE_FAULTS[0]);
    const goodPath = '/workspace/private/marker-valid-admin.json';
    await f.storage.writeText(goodPath, JSON.stringify(savedState()));
    const targets = { admin: { ...RESOLVED_TARGETS.web, storageState: goodPath }, member: { ...RESOLVED_TARGETS.web, storageState: STATE_PATH } };
    await seedFreshArtifacts(f.storage, f.path, [{ ...NAVIGATE, id: 'admin', target: 'admin' }, { ...NAVIGATE, id: 'member', target: 'member' }], {}, { admin: TARGETS.web, member: TARGETS.web });
    const built = report(await run({ ...f.deps, config: { ...f.deps.config, targets } }, DEFAULT_OPTIONS));
    expect.soft(f.launch).not.toHaveBeenCalled();
    expect.soft(f.resolveAiExecutor).not.toHaveBeenCalled();
    expect.soft(built.exitCode).toBe(2);
    expect(built.envelope.errors[0]).toHaveProperty('details', { target: 'member', reason: 'missing' });
  });

  it('memoizes a failed state read across cases within the command', async () => {
    const f = await scenario(STATE_FAULTS[0]);
    const second = await writePrompt(f.storage, 'second.test.md');
    await seedFreshArtifacts(f.storage, second, [NAVIGATE]);
    const built = report(await run({ ...f.deps, discoverTestFiles: async () => ['login.test.md', 'second.test.md'] }, DEFAULT_OPTIONS));
    expect.soft(f.readText.mock.calls.filter(([path]) => path === STATE_PATH)).toHaveLength(1);
    expect.soft(built.envelope.errors).toHaveLength(2);
    for (const error of built.envelope.errors) expect(error).toMatchObject({ code: 'STORAGE_STATE_INVALID', details: { target: 'web', reason: 'missing' } });
    expect(f.launch).not.toHaveBeenCalled();
  });

  it('preserves the full report and launch shape for an existing case without state', async () => {
    const f = createScenario();
    const path = await writePrompt(f.deps.storage);
    await seedFreshArtifacts(f.deps.storage, path, [NAVIGATE]);
    const baseline = report(await run(f.deps, DEFAULT_OPTIONS));
    const load = vi.fn(async () => savedState());
    const launch = vi.fn<StateLaunch>(async () => createFakeBrowserSession(new Map()));
    const driver = { ...createFakeUiExecutor(f.sessionFactory), launch };
    const actual = report(await run({ ...f.deps, storageStates: { load }, uiExecutor: () => driver }, DEFAULT_OPTIONS));
    expect(actual).toEqual(baseline);
    expect(load).not.toHaveBeenCalled();
    expect(launch.mock.calls).toEqual([[{ surface: 'web', baseUrl: TARGETS.web.baseUrl }]]);
  });
});

describe('run saved-state application failures', () => {
  it('keeps the classified error, cleans up acquired sessions, and identifies equal-URL targets by name', async () => {
    const f = await scenario();
    const targets = { admin: { ...RESOLVED_TARGETS.web, storageState: STATE_PATH }, member: { ...RESOLVED_TARGETS.web, storageState: STATE_PATH } };
    await seedFreshArtifacts(f.storage, f.path, [
      { ...NAVIGATE, id: 'admin', target: 'admin' }, { ...NAVIGATE, id: 'member', target: 'member' },
    ], {}, { admin: TARGETS.web, member: TARGETS.web });
    const session = createFakeBrowserSession(new Map());
    const close = vi.spyOn(session, 'close');
    const launch = vi.fn<StateLaunch>(async (_definition, options) => {
      if (options?.targetName === 'member') throw new StorageStateInvalidError('member', 'apply-failed');
      return session;
    });
    const driver = { ...createFakeUiExecutor(() => session), launch };
    const built = report(await run({ ...f.deps, config: { ...f.deps.config, targets }, uiExecutor: () => driver }, DEFAULT_OPTIONS));
    expect.soft(built.envelope.errors[0]).toMatchObject({ code: 'STORAGE_STATE_INVALID', kind: 'usage', scope: 'case', details: { target: 'member', reason: 'apply-failed' } });
    expect.soft(built.envelope.errors.map(error => error.code)).not.toContain('BROWSER_LAUNCH_FAILED');
    expect.soft(built.exitCode).toBe(2);
    expect.soft(close).toHaveBeenCalledTimes(1);
    expect.soft(f.resolveAiExecutor).not.toHaveBeenCalled();
    expect.soft((built.envelope.results[0] as { warnings?: unknown[] }).warnings).toEqual([{ kind: 'storage-state-unverified', target: 'admin' }]);
    assertDiagnosable(built.envelope);
  });

  for (const source of ['capture', 'secret'] as const) {
    it.each(['target', 'reason', 'apply-failed'])(`preserves details when a materialized ${source} equals %s`, async collision => {
      const f = await scenario();
      const intent = { description: 'A synthetic control', roleHint: 'textbox', sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: PROMPT.split('\n')[2]!.length + 1 } };
      const first: TestStep = source === 'capture'
        ? { id: 'materialize', target: 'web', kind: 'capture', intent, variable: 'collision' }
        : { id: 'materialize', target: 'web', kind: 'action', action: 'fill-secret', intent, secretRef: '{{secrets.collision}}' };
      const ref = source === 'capture' ? EMAIL : PASSWORD;
      const steps = [first, { ...NAVIGATE, id: 'reject', target: 'member' }];
      await seedFreshArtifacts(f.storage, f.path, steps, elementGrounding(['materialize'], { materialize: ref }, undefined, intentDigestsFor(steps)), { web: TARGETS.web, member: TARGETS.web });
      const targets = { web: RESOLVED_TARGETS.web, member: { ...RESOLVED_TARGETS.web, storageState: STATE_PATH } };
      const session = createFakeBrowserSession(liveEntries([ref]), { captureValues: new Map([[elementRefKey(ref), { text: collision, value: collision }]]) });
      const materialize = source === 'capture' ? vi.spyOn(session, 'captureValue') : vi.spyOn(session, 'fillSecret');
      const launch = vi.fn<StateLaunch>(async (_definition, options) => {
        if (options?.targetName === 'member') throw new StorageStateInvalidError('member', 'apply-failed');
        return session;
      });
      const driver = { ...createFakeUiExecutor(() => session), launch };
      const built = report(await run({ ...f.deps, config: { ...f.deps.config, targets }, secrets: createFakeSecretsProvider(new Map([['{{secrets.collision}}', collision]])), uiExecutor: () => driver }, DEFAULT_OPTIONS));
      expect.soft(materialize).toHaveBeenCalledTimes(1);
      expect(built.envelope.errors[0]).toHaveProperty('details', { target: 'member', reason: 'apply-failed' });
    });
  }
});

describe('run context isolation', () => {
  it('keeps a saved localStorage preference usable as ordinary fill and assertion data', async () => {
    const intent = { description: 'Enter the language preference', roleHint: 'textbox', sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: PROMPT.split('\n')[2]!.length + 1 } };
    const steps: TestStep[] = [
      { id: 'language', kind: 'action', target: 'web', action: 'fill', intent, value: 'ja' },
      { id: 'check-language', kind: 'assert', target: 'web', check: 'text-visible', text: 'ja' },
    ];
    const f = await scenario(undefined, steps);
    const state = { ...savedState(), origins: [{ origin: 'https://example.test', localStorage: [{ name: 'language', value: 'ja' }] }] };
    await f.storage.writeText(STATE_PATH, JSON.stringify(state));
    await seedFreshArtifacts(f.storage, f.path, steps, elementGrounding(['language'], { language: EMAIL }, undefined, intentDigestsFor(steps)));
    const session = createFakeBrowserSession(liveEntries([EMAIL]));
    const perform = vi.spyOn(session, 'perform');
    const evaluate = vi.spyOn(session, 'evaluateAssert');
    const fillSecret = vi.spyOn(session, 'fillSecret');
    const launch = vi.fn<StateLaunch>(async () => session);
    const built = report(await run({ ...f.deps, uiExecutor: () => ({ ...createFakeUiExecutor(() => session), launch }) }, DEFAULT_OPTIONS));
    expect.soft(launch).toHaveBeenCalledWith(expect.anything(), { targetName: 'web', storageState: state });
    expect.soft(perform).toHaveBeenCalledWith(expect.objectContaining({ type: 'fill', value: 'ja' }));
    expect.soft(evaluate).toHaveBeenCalledWith({ check: 'text-visible', text: 'ja' });
    expect.soft(fillSecret).not.toHaveBeenCalled();
    expect.soft(built.envelope.results[0]).toMatchObject({ status: 'passed', steps: [
      { id: 'language', status: 'passed' }, { id: 'check-language', status: 'passed' },
    ] });
    expect.soft(built.envelope.errors).toEqual([]);
    expect.soft(built.exitCode).toBe(0);
    expect.soft(JSON.stringify(built.envelope)).not.toContain('{{secrets.');
    expect(f.resolveAiExecutor).not.toHaveBeenCalled();
    assertDiagnosable(built.envelope);
    assertZeroAiCalls(built.envelope);
  });

  it.each([false, true])('starts both cases from detached original content (replace file: %s)', async replace => {
    const f = await scenario();
    const second = await writePrompt(f.storage, 'second.test.md');
    await seedFreshArtifacts(f.storage, second, [NAVIGATE]);
    const before = await f.storage.readBinary(STATE_PATH);
    const starts: unknown[] = [];
    const objects: unknown[] = [];
    const launch = vi.fn<StateLaunch>(async (_target, options) => {
      starts.push(structuredClone(options?.storageState));
      objects.push(options?.storageState);
      if (options !== undefined) {
        const mutable = options.storageState as ReturnType<typeof savedState>;
        mutable.cookies[0]!.value = 'changed-in-context';
        mutable.origins[0]!.localStorage[0]!.value = 'changed-in-context';
      }
      if (replace) await f.storage.writeText(STATE_PATH, JSON.stringify({ cookies: [], origins: [] }));
      return createFakeBrowserSession(new Map());
    });
    const driver = { ...createFakeUiExecutor(f.sessionFactory), launch };
    const built = report(await run({ ...f.deps, discoverTestFiles: async () => ['login.test.md', 'second.test.md'], uiExecutor: () => driver }, DEFAULT_OPTIONS));
    expect.soft(built.exitCode).toBe(0);
    expect.soft(starts).toEqual([savedState(), savedState()]);
    expect.soft(objects[0]).not.toBe(objects[1]);
    if (!replace) expect.soft(await f.storage.readBinary(STATE_PATH)).toEqual(before);
    expect(f.readText.mock.calls.filter(([path]) => path === STATE_PATH)).toHaveLength(1);
  });
});

describe('run saved-state advisory warnings', () => {
  it('does not infer a sign-in failure from an expired cookie on a passing case', async () => {
    const f = await scenario();
    expect(savedState().cookies[0]!.expires).toBeLessThan(Date.parse('2026-08-09') / 1000);
    const built = report(await run(f.deps, DEFAULT_OPTIONS));
    expect.soft(built.exitCode).toBe(0);
    expect((built.envelope.results[0] as { warnings?: unknown[] }).warnings ?? []).toEqual([]);
  });
  it.each(['passed', 'failed', 'error'] as const)('warns only for non-passed acquired state: %s', async status => {
    const steps: TestStep[] = [{ id: 'check', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard' }];
    const f = await scenario(undefined, steps);
    const driver = () => createFakeUiExecutor(() => {
      const session = createFakeBrowserSession(new Map(), { assertOutcome: status === 'failed' ? { passed: false, message: 'Expected dashboard, observed sign-in.' } : { passed: true } });
      if (status === 'error') vi.spyOn(session, 'evaluateAssert').mockRejectedValue(new Error('Synthetic evaluation failure.'));
      return session;
    });
    const built = report(await run({ ...f.deps, uiExecutor: driver }, DEFAULT_OPTIONS));
    const baseline = report(await run({ ...f.deps, config: { ...f.deps.config, targets: RESOLVED_TARGETS }, uiExecutor: driver }, DEFAULT_OPTIONS));
    expect.soft(built.envelope.results[0]?.status).toBe(status);
    expect.soft((built.envelope.results[0] as { warnings?: unknown[] }).warnings ?? []).toEqual(status === 'passed' ? [] : [{ kind: 'storage-state-unverified', target: 'web' }]);
    expect.soft(built.envelope.results[0]?.status).toBe(baseline.envelope.results[0]?.status);
    expect.soft(built.envelope.summary).toEqual(baseline.envelope.summary);
    expect.soft(built.exitCode).toBe(baseline.exitCode);
    assertDiagnosable(built.envelope);
    assertZeroAiCalls(built.envelope);
  });

  it('does not warn for a configured target whose session was never acquired', async () => {
    const f = await scenario(STATE_FAULTS[0]);
    const built = report(await run(f.deps, DEFAULT_OPTIONS));
    expect((built.envelope.results[0] as { warnings?: unknown[] }).warnings ?? []).toEqual([]);
  });

  it('does not warn on a failed acquired target without saved state', async () => {
    const f = await scenario(undefined, [{ id: 'check', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard' }]);
    const driver = createFakeUiExecutor(() => createFakeBrowserSession(new Map(), { assertOutcome: { passed: false, message: 'Expected dashboard, observed sign-in.' } }));
    const built = report(await run({ ...f.deps, config: { ...f.deps.config, targets: RESOLVED_TARGETS }, uiExecutor: () => driver }, DEFAULT_OPTIONS));
    expect.soft(built.envelope.results[0]?.status).toBe('failed');
    expect((built.envelope.results[0] as { warnings?: unknown[] }).warnings ?? []).toEqual([]);
  });

  it('sorts acquired state targets by name, omits untouched targets, and leaves summary and exit unchanged', async () => {
    const f = await scenario();
    const targets = Object.fromEntries(['zebra', 'alpha', 'untouched'].map(name => [name, { ...RESOLVED_TARGETS.web, storageState: STATE_PATH }]));
    await seedFreshArtifacts(f.storage, f.path, [{ ...NAVIGATE, id: 'z', target: 'zebra' }, { id: 'a', kind: 'assert', target: 'alpha', check: 'url-matches', pattern: '/dashboard' }], {}, Object.fromEntries(['zebra', 'alpha'].map(name => [name, TARGETS.web])));
    const factory = () => createFakeBrowserSession(new Map(), { assertOutcome: { passed: false, message: 'Expected dashboard, observed sign-in.' } });
    const driver = createFakeUiExecutor(factory);
    const withState = report(await run({ ...f.deps, config: { ...f.deps.config, targets }, uiExecutor: () => driver }, DEFAULT_OPTIONS));
    const without = Object.fromEntries(Object.keys(targets).map(name => [name, RESOLVED_TARGETS.web]));
    const baseline = report(await run({ ...f.deps, config: { ...f.deps.config, targets: without }, uiExecutor: () => createFakeUiExecutor(factory) }, DEFAULT_OPTIONS));
    expect.soft((withState.envelope.results[0] as { warnings?: unknown[] }).warnings).toEqual([{ kind: 'storage-state-unverified', target: 'alpha' }, { kind: 'storage-state-unverified', target: 'zebra' }]);
    expect.soft(withState.envelope.results[0]?.status).toBe(baseline.envelope.results[0]?.status);
    expect.soft(withState.envelope.summary).toEqual(baseline.envelope.summary);
    expect(withState.exitCode).toBe(baseline.exitCode);
  });
});
