import { afterEach, describe, expect, it, vi } from 'vitest';
import { Step } from '#core/ir/schema.js';
import { computeAccessibilityFingerprint } from '#core/ir/fingerprint.js';
import { runRunCommand } from '#runtime/run-command.js';
import { runHealCommand } from '#runtime/heal-command.js';
import { createScenario, FINGERPRINT, SUBMIT, groundingEntry, healAccessibilityTree } from '../../support/heal-scenario.js';
import { elementRefKey } from '../../doubles/fake-browser-session.js';
import { createFakeUiExecutor } from '../../doubles/fake-ui-executor.js';
import { createFakeAiExecutor } from '../../doubles/fake-ai-executor.js';
import { savedState, STATE_PATH, type StateLaunch } from '../../support/storage-state-scenario.js';

const mocks = vi.hoisted(() => ({
  storage: vi.fn(), config: vi.fn(), ambercast: vi.fn(), ui: vi.fn(), secrets: vi.fn(),
  provider: vi.fn(), factory: vi.fn(),
}));
vi.mock('#adapters/storage/fs-storage.js', () => ({ createFsStorage: mocks.storage }));
vi.mock('#config/load.js', () => ({ loadConfig: mocks.config }));
vi.mock('#runtime/create-ambercast.js', () => ({ createAmbercast: mocks.ambercast }));
vi.mock('#adapters/browser/registry.js', () => ({ createUiExecutorResolver: mocks.ui }));
vi.mock('#adapters/system/env-secrets-provider.js', () => ({ createEnvSecretsProvider: mocks.secrets }));
vi.mock('#runtime/resolve-ai-provider.js', () => ({ resolveAiProvider: mocks.provider }));
vi.mock('#adapters/ai/registry.js', () => ({ AI_EXECUTOR_FACTORIES: { codex: mocks.factory, claude: mocks.factory } }));
vi.mock('#adapters/system/process-environment-info.js', () => ({ createProcessEnvironmentInfo: () => ({ isCI: () => false }) }));

afterEach(() => { vi.resetAllMocks(); });

type Command = 'run' | 'heal';
const FILES = ['/workspace/tests/login.test.md', '/workspace/tests/second.test.md'];
const REPLACEMENT = { cookies: [], origins: [] };

function execute(command: Command, list = false) {
  const common = { files: FILES, list, allowEmpty: false, cwd: '/workspace', stderr: { write: () => true } as unknown as NodeJS.WritableStream };
  return command === 'run'
    ? runRunCommand({ ...common, headed: false, resolve: false, updateCache: false, stale: 'fail' })
    : runHealCommand({ ...common, dryRun: true, yes: false });
}

async function fixture(command: Command, missing = false) {
  const entries = new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]);
  const fresh = computeAccessibilityFingerprint(healAccessibilityTree(entries), SUBMIT, []);
  if (fresh.kind !== 'ok') throw new Error('Expected a unique synthetic button.');
  entries.set(elementRefKey(SUBMIT), { exists: true, currentFingerprint: fresh.fingerprint });
  const f = await createScenario(command === 'heal' ? {
    grounding: { 'click-submit': groundingEntry(SUBMIT, { ...FINGERPRINT, hash: 'b'.repeat(64) }) },
    sessionEntries: entries,
  } : { steps: [Step.parse({ id: 'check', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard' })], grounding: {} });
  for (const path of [FILES[1]!]) {
    for (const artifact of [(file: string) => file, f.deps.layout.planPathFor, f.deps.layout.groundingPathFor]) {
      await f.storage.writeText(artifact(path), await f.storage.readText(artifact(FILES[0]!)));
    }
  }
  if (!missing) await f.storage.writeText(STATE_PATH, JSON.stringify(savedState()));
  const readText = vi.spyOn(f.storage, 'readText');
  const starts: unknown[] = [];
  const objects: unknown[] = [];
  const launch = vi.fn<StateLaunch>(async (_target, options) => {
    starts.push(structuredClone(options?.storageState));
    objects.push(options?.storageState);
    if (options) {
      const content = options.storageState as ReturnType<typeof savedState>;
      if (content.cookies[0]) content.cookies[0].value = 'changed-in-context';
      if (content.origins[0]) content.origins[0].localStorage[0]!.value = 'changed-in-context';
    }
    await f.storage.writeText(STATE_PATH, JSON.stringify(REPLACEMENT));
    return f.sessionFactory();
  });
  const driver = { ...createFakeUiExecutor(f.sessionFactory), launch };
  const config = { ...f.deps.config, projectRoot: '/workspace', runsDir: '/workspace/tests/.runs', targets: { web: { ...f.deps.config.targets.web!, storageState: STATE_PATH } } };
  mocks.storage.mockReturnValue(f.storage);
  mocks.config.mockResolvedValue({ resolved: config, source: { path: null } });
  mocks.ui.mockReturnValue(() => driver);
  mocks.secrets.mockReturnValue(f.deps.secrets);
  mocks.provider.mockResolvedValue('codex');
  mocks.factory.mockReturnValue(createFakeAiExecutor({ execute: async () => ({
    data: { proposal: { outcome: 'found', role: 'button', name: 'Submit' } },
    raw: '{"proposal":{"outcome":"found","role":"button","name":"Submit"}}',
  }) }));
  // Only host composition is replaced: the real command must create and pass
  // its own state store into the real run/heal use cases and session pools.
  mocks.ambercast.mockReturnValue({ storage: f.storage, layout: f.deps.layout, clock: f.deps.clock, discoverTestFiles: async () => FILES });
  return { ...f, readText, launch, starts, objects };
}

describe('command-owned saved-state lifetime', () => {
  it.each(['run', 'heal'] as const)('%s shares the first observation across cases and replays, then reloads on the next command', async command => {
    const f = await fixture(command);
    const first = await execute(command);
    expect.soft(first.exitCode, JSON.stringify(first.envelope)).toBe(0);
    expect.soft(first.envelope.results).toHaveLength(2);
    const count = f.starts.length;
    expect.soft(count).toBeGreaterThanOrEqual(command === 'heal' ? 3 : 2);
    for (const state of f.starts) expect.soft(state).toEqual(savedState());
    expect.soft(new Set(f.objects).size).toBe(count);
    expect.soft(f.readText.mock.calls.filter(([path]) => path === STATE_PATH)).toHaveLength(1);
    expect.soft(JSON.parse(await f.storage.readText(STATE_PATH))).toEqual(REPLACEMENT);

    f.readText.mockClear();
    const second = await execute(command);
    expect.soft(second.exitCode, JSON.stringify(second.envelope)).toBe(0);
    expect.soft(second.envelope.results).toHaveLength(2);
    expect.soft(f.starts.length - count).toBeGreaterThanOrEqual(command === 'heal' ? 3 : 2);
    for (const state of f.starts.slice(count)) expect.soft(state).toEqual(REPLACEMENT);
    expect(f.readText.mock.calls.filter(([path]) => path === STATE_PATH)).toHaveLength(1);
  });

  it.each(['run', 'heal'] as const)('%s --list does not open missing configured state, browser, or provider', async command => {
    const f = await fixture(command, true);
    const result = await execute(command, true);
    expect(result.exitCode).toBe(0);
    expect(result.envelope.results).toEqual(FILES.map(file => expect.objectContaining({ file: file.replace('/workspace/', ''), status: 'listed' })));
    expect(f.readText.mock.calls.filter(([path]) => path === STATE_PATH)).toHaveLength(0);
    expect(f.launch).not.toHaveBeenCalled();
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(mocks.factory).not.toHaveBeenCalled();
  });
});
