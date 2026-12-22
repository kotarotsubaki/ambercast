import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPlaywrightUiExecutor } from '#adapters/browser/chromium.js';
import { main } from '../../../src/cli/main.js';
import type { StorageStateInvalidReason } from '#core/errors/storage-state-invalid-error.js';
import { toCanonicalArtifactText } from '#core/ir/canonical-json.js';
import type { JsonValueT } from '#core/ir/schema.js';
import type { RunDeps } from '#usecases/run.js';
import type { UiExecutor } from '#ports/browser.js';
import { createFakeAiExecutor } from '../../doubles/fake-ai-executor.js';
import { createFakeUiExecutor } from '../../doubles/fake-ui-executor.js';
import { assertDiagnosable, assertNoSecretDisclosure, assertZeroAiCalls, collectStorageArtifacts } from '../../support/report-assertions.js';
import { aiStep, createScenario, RESOLVED_TARGETS, seedFreshArtifacts, writePrompt } from '../../support/run-scenario.js';

const composition = vi.hoisted(() => ({
  deps: undefined as RunDeps | undefined,
  driver: undefined as UiExecutor | undefined,
  provider: undefined as ReturnType<typeof createFakeAiExecutor> | undefined,
  healEnvelope: undefined as unknown,
}));
// Preserve the CLI and command composition, including report persistence and debug
// diagnostics; replace only host boundaries so this test can never start real AI.
vi.mock('#config/load.js', () => ({ loadConfig: async () => ({
  resolved: { ...composition.deps!.config, projectRoot: '/workspace' }, source: { kind: 'defaults' },
}) }));
vi.mock('#adapters/browser/registry.js', () => ({ createUiExecutorResolver: () => () => composition.driver! }));
vi.mock('#runtime/resolve-ai-provider.js', () => ({ resolveAiProvider: async () => 'codex' }));
vi.mock('#adapters/ai/registry.js', () => ({ AI_EXECUTOR_FACTORIES: { codex: () => composition.provider! } }));
vi.mock('#runtime/create-ambercast.js', () => ({ createAmbercast: () => ({
  storage: composition.deps!.storage,
  layout: composition.deps!.layout,
  clock: composition.deps!.clock,
  discoverTestFiles: composition.deps!.discoverTestFiles,
}) }));
vi.mock('#runtime/heal-command.js', async importOriginal => {
  const actual = await importOriginal<typeof import('#runtime/heal-command.js')>();
  return { ...actual, runHealCommand: async (...args: Parameters<typeof actual.runHealCommand>) => {
    const result = await actual.runHealCommand(...args);
    composition.healEnvelope = result.envelope;
    return result;
  } };
});

const markers = {
  cookieName: 'marker-cookie-name-xyz',
  cookieValue: 'marker-cookie-value-xyz',
  localStorageKey: 'marker-local-storage-key-xyz',
  localStorageValue: 'marker-local-storage-value-xyz',
  configuredPath: '/synthetic-private-state/marker-configured-path-xyz.json',
};
const state = {
  cookies: [{ name: markers.cookieName, value: markers.cookieValue, domain: 'example.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
  origins: [{ origin: 'https://example.test', localStorage: [{ name: markers.localStorageKey, value: markers.localStorageValue }] }],
};
const poisonedMessage = Object.values(markers).join(' ');
const cases: readonly ('success' | StorageStateInvalidReason)[] = ['success', 'missing', 'unreadable', 'invalid-json', 'invalid-shape', 'unsupported-content', 'apply-failed'];

function captureStream() {
  const chunks: Buffer[] = [];
  const stream = new Writable({ write(chunk: Buffer, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
  return { stream, text: () => Buffer.concat(chunks).toString('utf8') };
}

describe('saved-state disclosure boundary (#754)', () => {
  const initialExitCode = process.exitCode;
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    composition.deps = undefined;
    composition.driver = undefined;
    composition.provider = undefined;
    composition.healEnvelope = undefined;
    process.exitCode = initialExitCode;
  });

  // Both renderers and debug modes exercise the same persisted and provider-input
  // boundaries. The four independent markers distinguish names from their values.
  const modes = (['run', 'heal'] as const).flatMap(command => ['0', '1'].flatMap(debug => [false, true].map(json => ({ command, debug, json }))));
  for (const { command, debug, json } of modes) {
      it.each(cases)('does not disclose %s through artifacts, provider input or CLI output (command=' + command + ', debug=' + debug + ', json=' + json + ')', async reason => {
        vi.stubEnv('AMBERCAST_DEBUG', debug);
        vi.stubEnv('DEBUG', '');
        const stdout = captureStream();
        const stderr = captureStream();
        const malformedJson = `{"cookies": ${markers.cookieName}, "value": ${JSON.stringify(poisonedMessage)}}`;
        if (reason === 'invalid-json') {
          const parse = JSON.parse;
          // Engine versions truncate parse diagnostics differently. Poison the
          // exception itself so omission of every marker is tested deterministically.
          vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
            if (text === malformedJson) throw new SyntaxError(poisonedMessage);
            return parse(text, reviver);
          });
        }
        const fake = createFakeAiExecutor({ executeAgentic: async request => {
          await request.controller.evaluateAssert({ type: 'assert', check: 'text-visible', text: 'Dashboard' }, 'dashboard-reached');
          return { outcome: 'success' };
        } });
        const f = createScenario({ resolveAiExecutor: async () => fake });
        const readState = vi.fn();
        const storage = { ...f.deps.storage, async readText(path: string) {
          if (path !== markers.configuredPath) return f.deps.storage.readText(path);
          readState(path);
          if (reason === 'missing' || reason === 'unreadable') throw Object.assign(new Error(poisonedMessage), { code: reason === 'missing' ? 'ENOENT' : 'EACCES' });
          if (reason === 'invalid-json') return malformedJson;
          if (reason === 'invalid-shape') return JSON.stringify({ ...state, cookies: [{ ...state.cookies[0], expires: markers.cookieValue }] });
          if (reason === 'unsupported-content') return JSON.stringify({ ...state, indexedDB: [{ name: markers.localStorageValue }] });
          return JSON.stringify(state);
        } };
        const fakeDriver = createFakeUiExecutor(() => f.sessionFactory());
        const apply = vi.fn(async () => { throw new Error(poisonedMessage); });
        const rejectingDriver = createPlaywrightUiExecutor({ kind: 'playwright', browser: 'chromium' }, { launcher: {
          launch: async () => ({ newContext: apply, close: async () => undefined }),
        } });
        const launch = vi.fn((...args: Parameters<typeof fakeDriver.launch>) => (reason === 'apply-failed' ? rejectingDriver : fakeDriver).launch(...args));
        const driver = { ...fakeDriver, launch };
        const deps = { ...f.deps, storage, uiExecutor: () => driver, config: {
          ...f.deps.config, ci: { ...f.deps.config.ci, heal: true }, heal: { caseTimeoutMs: 300_000 }, targets: { web: { ...RESOLVED_TARGETS.web, healReplayIsolation: 'idempotent' as const, storageState: markers.configuredPath } },
        } };
        const testPath = await writePrompt(storage);
        await seedFreshArtifacts(storage, testPath, [aiStep()]);
        const planPath = deps.layout.planPathFor(testPath);
        const groundingPath = deps.layout.groundingPathFor(testPath);
        const originalPlan = await storage.readText(planPath);
        composition.deps = deps;
        composition.driver = driver;
        composition.provider = fake;
        await main([command, ...(command === 'run' ? ['--resolve', '--update-cache'] : ['--yes']), '--no-color', ...(json ? ['--json'] : [])], stdout.stream, stderr.stream);

        // Scan the parent so a preflight failure's legitimately absent .runs
        // directory is covered without weakening the collector's empty-root guard.
        const storedArtifacts = await collectStorageArtifacts(storage, ['/workspace/tests']);
        const reportArtifacts = storedArtifacts.filter(artifact => artifact.path.includes('/.runs/'));
        const reports = reportArtifacts.filter(artifact => artifact.path.endsWith('/report.json'));
        if (command === 'run') expect(reports).toHaveLength(1);
        // Heal persists replay evidence, while its public report is returned by
        // the CLI. Capture that report even when testing the text renderer.
        const envelope: unknown = command === 'run'
          ? JSON.parse(Buffer.from(reports[0]!.bytes).toString('utf8'))
          : composition.healEnvelope;
        expect(envelope).toBeDefined();

        // This oracle precedes status assertions so a diagnostic leak cannot be
        // hidden by the expected classification also being broken.
        const artifacts = [...await collectStorageArtifacts(storage, [planPath, groundingPath]), ...storedArtifacts];
        assertNoSecretDisclosure({ secrets: markers, report: {
          envelope, stdout: stdout.text(), stderr: stderr.text(),
          structuredInputs: fake.structuredRequests,
          // Controller methods are capabilities rather than provider prompt data.
          agenticInputs: fake.agenticRequests.map(({ controller: _controller, ...request }) => request),
        }, artifacts });
        assertDiagnosable(envelope);
        expect(await storage.readText(planPath)).toBe(originalPlan);
        if (reason === 'success') {
          if (command === 'run') expect(envelope).toMatchObject({ results: [{ status: 'passed' }] });
          else expect(envelope).toMatchObject({ results: [{ repairOutcome: 'healed' }] });
          expect(process.exitCode).toBe(0);
          expect(fake.agenticRequests).toHaveLength(1);
          expect(launch).toHaveBeenCalledTimes(1);
          if (command === 'run') expect(artifacts.some(artifact => artifact.path.includes('/.runs/'))).toBe(true);
          expect(JSON.parse(await storage.readText(groundingPath))).toHaveProperty('entries.recorded-ai');
        } else {
          expect(envelope).toMatchObject({ errors: [{ code: 'STORAGE_STATE_INVALID', kind: 'usage', scope: 'case', details: { target: 'web', reason } }] });
          expect(process.exitCode).toBe(2);
          expect(fake.agenticRequests).toHaveLength(0);
          expect(fake.structuredRequests).toHaveLength(0);
          expect(launch).toHaveBeenCalledTimes(reason === 'apply-failed' ? 1 : 0);
          if (reason === 'apply-failed') expect(apply).toHaveBeenCalledTimes(1);
          if (command === 'run') assertZeroAiCalls(envelope);
        }
        if (json) expect(JSON.parse(stdout.text())).toEqual(envelope);
        expect(readState).toHaveBeenCalledTimes(1);
        expect(await storage.readText(groundingPath)).not.toBe('');
      });
  }

  it.each(['run', 'heal'] as const)('validates the scripted provider and artifact collection on a state-less %s control', async command => {
    const fake = createFakeAiExecutor({ executeAgentic: async request => {
      await request.controller.evaluateAssert({ type: 'assert', check: 'text-visible', text: 'Dashboard' }, 'dashboard-reached');
      return { outcome: 'success' };
    } });
    const f = createScenario({ resolveAiExecutor: async () => fake });
    const path = await writePrompt(f.deps.storage);
    await seedFreshArtifacts(f.deps.storage, path, [aiStep()]);
    const config = { ...f.deps.config, ci: { ...f.deps.config.ci, heal: true }, heal: { caseTimeoutMs: 300_000 }, targets: { web: { ...RESOLVED_TARGETS.web, healReplayIsolation: 'idempotent' as const } } };
    composition.deps = { ...f.deps, config };
    composition.driver = createFakeUiExecutor(() => f.sessionFactory());
    composition.provider = fake;
    const stdout = captureStream();
    const stderr = captureStream();
    await main([command, ...(command === 'run' ? ['--resolve', '--update-cache'] : ['--yes']), '--json'], stdout.stream, stderr.stream);
    const envelope: unknown = JSON.parse(stdout.text());
    expect(envelope).toMatchObject({ results: [command === 'run' ? { status: 'passed' } : { repairOutcome: 'healed' }] });
    expect(fake.agenticRequests).toHaveLength(1);
    expect(JSON.parse(await f.deps.storage.readText(f.deps.layout.groundingPathFor(path)))).toHaveProperty('entries.recorded-ai');
    assertDiagnosable(envelope);
    const artifacts = await collectStorageArtifacts(f.deps.storage, command === 'run'
      ? [f.deps.layout.planPathFor(path), f.deps.layout.groundingPathFor(path), '/workspace/tests/.runs']
      : ['/workspace/tests']);
    assertNoSecretDisclosure({ secrets: markers, report: envelope, artifacts });
  });

  it('demonstrates that each marker is independently detectable in every scanned channel', async () => {
    for (const [label, value] of Object.entries(markers)) {
      expect(() => assertNoSecretDisclosure({ secrets: { [label]: value }, report: value })).toThrow('assertNoSecretDisclosure');
      expect(() => assertNoSecretDisclosure({ secrets: { [label]: value }, artifacts: [{ path: 'synthetic-artifact.json', bytes: Buffer.from(toCanonicalArtifactText({ value } as JsonValueT)) }] })).toThrow('assertNoSecretDisclosure');
    }
  });
});
