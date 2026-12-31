import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { ResolvedConfig } from '#core/config/schema.js';
import { AiExecutorUnavailableError } from '#core/errors/ai-executor-unavailable-error.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { UnexpectedCrashError } from '#core/errors/unexpected-crash-error.js';
import { REPORT_SCHEMA_VERSION, ReportEnvelope, type ReportError } from '#report/schema.js';
import {
  runGenerateCommand,
  type GenerateCommandInput,
  type GenerateCommandOutput,
} from '#runtime/generate-command.js';
import type { ConsentCapability, ConsentRequest, GenerateOptions } from '#usecases/generate.js';
import type { HealOptions } from '#usecases/heal.js';
import { createRecordingEventSink } from '../../doubles/create-recording-event-sink.js';

// TEST-8: compile-time contracts cover internal generation and healing callers.
expectTypeOf<Extract<keyof GenerateOptions, 'strict'>>().toEqualTypeOf<never>();
expectTypeOf<Extract<keyof HealOptions, 'strict'>>().toEqualTypeOf<never>();
expectTypeOf<Extract<keyof GenerateCommandInput, 'strict'>>().toEqualTypeOf<never>();

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  createAmbercast: vi.fn(),
  generate: vi.fn(),
  buildGenerateReport: vi.fn(),
  claudeFactory: vi.fn(),
  codexFactory: vi.fn(),
  createNoopEventSink: vi.fn(),
  createStderrProgressSink: vi.fn(),
  closeProgressSink: vi.fn(),
  createProcessEnvironmentInfo: vi.fn(),
  createSystemClock: vi.fn(),
  readCommandEnvironment: vi.fn(),
  finalizeReportEnvelope: vi.fn(),
  isEmergencyFinalizedEnvelope: vi.fn(),
  createInteractiveSecretConsent: vi.fn(),
  secretConsentRequest: vi.fn(),
}));

vi.mock('#config/load.js', () => ({ loadConfig: mocks.loadConfig }));
vi.mock('#runtime/create-ambercast.js', () => ({ createAmbercast: mocks.createAmbercast }));
vi.mock('#usecases/generate.js', () => ({ generate: mocks.generate }));
vi.mock('#usecases/generate-report.js', () => ({ buildGenerateReport: mocks.buildGenerateReport }));
vi.mock('#adapters/ai/registry.js', () => ({
  AI_EXECUTOR_FACTORIES: { claude: mocks.claudeFactory, codex: mocks.codexFactory },
}));
vi.mock('#adapters/system/noop-event-sink.js', () => ({ createNoopEventSink: mocks.createNoopEventSink }));
vi.mock('#adapters/system/stderr-progress-sink.js', () => ({ createStderrProgressSink: mocks.createStderrProgressSink }));
vi.mock('#adapters/system/process-environment-info.js', () => ({ createProcessEnvironmentInfo: mocks.createProcessEnvironmentInfo }));
vi.mock('#adapters/system/system-clock.js', () => ({ createSystemClock: mocks.createSystemClock }));
vi.mock('#adapters/system/process-command-environment.js', () => ({
  readCommandEnvironment: mocks.readCommandEnvironment,
}));
vi.mock('#usecases/report-finalization.js', () => ({
  finalizeReportEnvelope: mocks.finalizeReportEnvelope,
  isEmergencyFinalizedEnvelope: mocks.isEmergencyFinalizedEnvelope,
}));
vi.mock('#runtime/secret-consent.js', () => ({
  createInteractiveSecretConsent: mocks.createInteractiveSecretConsent,
}));

const rawEnvelopeForFinalizedBoundary = {} as ReportEnvelope;
// @ts-expect-error A real command output cannot expose an unfinalized envelope.
const rawGenerateCommandOutput: GenerateCommandOutput = { exitCode: 0, envelope: rawEnvelopeForFinalizedBoundary };
void rawGenerateCommandOutput;

const CONFIG: ResolvedConfig = {
  testDir: '/workspace/tests',
  runsDir: '/workspace/tests/.runs',
  projectRoot: '/workspace',
  testMatch: ['**/*.test.md'],
  testIgnore: [],
  targets: { web: { baseUrl: 'https://example.test', executor: { kind: 'playwright', browser: 'chromium' }, healReplayIsolation: 'stateful', resolveTimeoutMs: 5000 } },
  defaultTarget: 'web',
  secrets: { allow: [] },
  ai: { provider: 'auto', timeoutMs: 120_000, maxGenerateAttempts: 4 },
  viewer: { port: 4600 },
  ci: { heal: false, updateGroundingCache: false },
  grounding: { repositoryPolicy: 'committed', localWriteBack: 'auto' },
  heal: { caseTimeoutMs: 300_000 },
};

const TEST_STDERR = { write: vi.fn() } as unknown as NodeJS.WritableStream;

function reportOutput(
  exitCode: GenerateCommandOutput['exitCode'],
  errors: ReportError[] = [],
): GenerateCommandOutput {
  const output = {
    exitCode,
    envelope: {
      schemaVersion: REPORT_SCHEMA_VERSION,
      command: 'generate',
      startedAt: '2026-08-08T00:00:00Z',
      durationMs: 1,
      summary: { total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 },
      errors,
      results: [],
    },
  } as unknown as GenerateCommandOutput;

  expect(ReportEnvelope.safeParse(output.envelope).success).toBe(true);
  return output;
}

function input(overrides: Partial<GenerateCommandInput> = {}): GenerateCommandInput {
  return {
    files: [], force: false, dryRun: false, allowEmpty: false, list: false, cwd: '/workspace', stderr: TEST_STDERR, ...overrides,
  };
}

function executor(provider: 'claude' | 'codex', available: boolean) {
  return {
    name: provider === 'claude' ? 'claude-code-cli' as const : 'codex-cli' as const,
    isAvailable: vi.fn(async () => available),
  };
}

function arrangeSuccessfulCommand(
  configuredProvider: ResolvedConfig['ai']['provider'],
  selectedProvider: 'claude' | 'codex',
) {
  const selected = executor(selectedProvider, true);
  const events = createRecordingEventSink();
  mocks.loadConfig.mockResolvedValue({ resolved: { ...CONFIG, ai: { ...CONFIG.ai, provider: configuredProvider } }, source: { path: null } });
  if (selectedProvider === 'claude') {
    mocks.claudeFactory.mockReturnValue(selected);
  } else {
    mocks.codexFactory.mockReturnValue(selected);
  }
  mocks.createNoopEventSink.mockReturnValue(events.sink);
  mocks.createStderrProgressSink.mockReturnValue(Object.assign(events.sink, { close: mocks.closeProgressSink }));
  mocks.createAmbercast.mockReturnValue({
    clock: { now: () => new Date('2026-08-08T00:00:00Z'), monotonicMs: () => 10 },
  });
  mocks.generate.mockResolvedValue({ results: [], noTestsFound: false });
  const output = reportOutput(0);
  mocks.buildGenerateReport.mockReturnValue(output);
  return { selected, events, output };
}

function arrangeGenerateToResolveExecutorOnce(): void {
  mocks.generate.mockImplementation(async (deps: {
    readonly resolveAiExecutor: (signal?: AbortSignal) => Promise<unknown>;
    readonly signal?: AbortSignal;
  }) => {
    await deps.resolveAiExecutor(deps.signal);
    return { results: [], noTestsFound: false };
  });
}

function generateDeps(): Record<string, unknown> {
  const deps = mocks.generate.mock.calls[0]?.[0];
  if (deps === undefined || typeof deps !== 'object' || deps === null) {
    throw new Error('Expected generate to receive its dependency object.');
  }
  return deps as Record<string, unknown>;
}

function capturedStream(): { readonly stream: PassThrough; readonly text: () => string } {
  const stream = new PassThrough();
  let value = '';
  stream.on('data', (chunk) => { value += chunk.toString(); });
  return { stream, text: () => value };
}

const NON_INTERACTIVE_CONSENT_REQUEST = {
  configPath: '/workspace/config\nname.json',
  items: [
    {
      file: 'z\nfirst.test.md',
      uses: [
        { name: 'second\\name', stepId: 'step\rsecond', envVar: 'AMBERCAST_SECRET_SECOND\u001B' },
        { name: 'first', stepId: 'step-first', envVar: 'AMBERCAST_SECRET_FIRST' },
      ],
    },
    {
      file: 'a.test.md',
      uses: [
        { name: 'third', stepId: 'step-third', envVar: 'AMBERCAST_SECRET_THIRD' },
      ],
    },
  ],
  validateRenames: () => ({ ok: true }),
} as unknown as ConsentRequest;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

beforeEach(async () => {
  const actual = await vi.importActual<typeof import('#usecases/report-finalization.js')>(
    '#usecases/report-finalization.js',
  );
  mocks.finalizeReportEnvelope.mockImplementation(actual.finalizeReportEnvelope);
  mocks.isEmergencyFinalizedEnvelope.mockImplementation(actual.isEmergencyFinalizedEnvelope);
  mocks.createSystemClock.mockReturnValue({
    now: () => new Date('2026-08-08T00:00:00Z'),
    monotonicMs: () => 10,
  });
  mocks.createProcessEnvironmentInfo.mockReturnValue({ isCI: () => false });
  mocks.createStderrProgressSink.mockImplementation(() => ({ emit: vi.fn(), close: mocks.closeProgressSink }));
  mocks.secretConsentRequest.mockResolvedValue({ kind: 'not-interactive' });
  mocks.createInteractiveSecretConsent.mockReturnValue(mocks.secretConsentRequest);
});

describe('runGenerateCommand', () => {
  it('writes one plain escaped unmet-consent diagnostic in preserved use order for non-interactive callers', async () => {
    const captured = capturedStream();
    const { output } = arrangeSuccessfulCommand('codex', 'codex');
    mocks.generate.mockImplementation(async (deps: { readonly consent: ConsentCapability }) => {
      await deps.consent.request(NON_INTERACTIVE_CONSENT_REQUEST);
      return { results: [], noTestsFound: false };
    });

    await expect(runGenerateCommand(input({ stderr: captured.stream }))).resolves.toEqual(output);

    const text = captured.text();
    expect(text).not.toBe('');
    const lines = text.trimEnd().split('\n');
    const useRows = [
      ['z\\x0Afirst.test.md', 'second\\\\name', 'step\\x0Dsecond', 'AMBERCAST_SECRET_SECOND\\x1B'],
      ['z\\x0Afirst.test.md', 'first', 'step-first', 'AMBERCAST_SECRET_FIRST'],
      ['a.test.md', 'third', 'step-third', 'AMBERCAST_SECRET_THIRD'],
    ];
    const rowIndexes = useRows.map((fields) => lines.findIndex((line) => fields.every((field) => line.includes(field))));
    expect(rowIndexes.every((index) => index >= 0)).toBe(true);
    expect(rowIndexes).toEqual([...rowIndexes].sort((left, right) => left - right));
    expect(new Set(rowIndexes).size).toBe(useRows.length);
    expect(lines.filter((line) => line.includes('secrets.allow'))).toEqual([
      expect.stringContaining('/workspace/config\\x0Aname.json'),
    ]);
    expect(text).not.toContain('z\nfirst.test.md');
    expect(text).not.toContain('step\rsecond');
    expect(text).not.toContain('\u001B');
    expect(() => JSON.parse(text)).toThrow();
    expect(mocks.secretConsentRequest).toHaveBeenCalledExactlyOnceWith(NON_INTERACTIVE_CONSENT_REQUEST);
  });

  it('never emits the non-interactive unmet-consent diagnostic during dry-run', async () => {
    const captured = capturedStream();
    const { output } = arrangeSuccessfulCommand('codex', 'codex');
    mocks.generate.mockImplementation(async (
      deps: { readonly consent: ConsentCapability },
      options: { readonly dryRun: boolean },
    ) => {
      expect(options.dryRun).toBe(true);
      await deps.consent.request(NON_INTERACTIVE_CONSENT_REQUEST);
      return { results: [], noTestsFound: false };
    });

    await expect(runGenerateCommand(input({ dryRun: true, stderr: captured.stream }))).resolves.toEqual(output);

    expect(captured.text()).toBe('');
  });

  it('returns identities relative to the config-resolved root rather than cwd', async () => {
    const { output } = arrangeSuccessfulCommand('codex', 'codex');
    const projectRoot = '/workspace/config-parent';
    const cwd = `${projectRoot}/nested-cwd`;
    const rawEnvelope = {
      ...output.envelope,
      schemaVersion: REPORT_SCHEMA_VERSION,
      results: [{ id: `${cwd}/tests/login.test.md`, file: `${cwd}/tests/login.test.md`, planFile: `${cwd}/tests/login.ambercast.plan.json`, status: 'generated', dryRun: false, secrets: [], ambiguities: [] }],
      summary: { total: 1, passed: 1, failed: 0, errored: 0, skipped: 0 },
    } as unknown as GenerateCommandOutput['envelope'];
    mocks.loadConfig.mockResolvedValue({ resolved: { ...CONFIG, projectRoot, testDir: `${projectRoot}/tests`, runsDir: `${projectRoot}/tests/.runs` }, source: { path: null } });
    mocks.buildGenerateReport.mockReturnValue({ ...output, envelope: rawEnvelope });

    const returned = await runGenerateCommand(input({ cwd }));

    expect(returned.envelope.results).toMatchObject([{
      id: 'nested-cwd/tests/login.test.md',
      file: 'nested-cwd/tests/login.test.md',
      planFile: 'nested-cwd/tests/login.ambercast.plan.json',
    }]);
    expect(returned.envelope.results[0]).not.toMatchObject({ id: `${cwd}/tests/login.test.md` });
    expect(returned.envelope.results[0]).not.toMatchObject({ id: 'tests/login.test.md' });
  });

  it('finalizes the completed report against the resolved project root', async () => {
    const { output } = arrangeSuccessfulCommand('codex', 'codex');
    mocks.finalizeReportEnvelope.mockImplementation((raw) => raw);
    mocks.isEmergencyFinalizedEnvelope.mockReturnValue(false);

    await runGenerateCommand(input());

    expect(mocks.finalizeReportEnvelope).toHaveBeenCalledExactlyOnceWith(output.envelope, '/workspace');
  });

  it('finalizes an error report with cwd when configuration never resolves', async () => {
    const built = reportOutput(2);
    mocks.loadConfig.mockRejectedValue(new UnexpectedCrashError('config unavailable'));
    mocks.buildGenerateReport.mockReturnValue(built);
    mocks.finalizeReportEnvelope.mockImplementation((raw) => raw);
    mocks.isEmergencyFinalizedEnvelope.mockReturnValue(false);

    await runGenerateCommand(input({ cwd: '/workspace/fallback' }));

    expect(mocks.finalizeReportEnvelope).toHaveBeenCalledExactlyOnceWith(built.envelope, '/workspace/fallback');
  });

  it('uses cwd as the resolved project root for a successful no-config invocation', async () => {
    const { output } = arrangeSuccessfulCommand('codex', 'codex');
    const cwd = '/workspace/no-config-project';
    const config = { ...CONFIG, projectRoot: cwd, testDir: `${cwd}/tests`, runsDir: `${cwd}/tests/.runs` };
    const rawEnvelope = { ...output.envelope, schemaVersion: REPORT_SCHEMA_VERSION, results: [{ id: `${cwd}/tests/login.test.md`, file: `${cwd}/tests/login.test.md`, planFile: `${cwd}/tests/login.ambercast.plan.json`, status: 'generated', dryRun: false, secrets: [], ambiguities: [] }], summary: { total: 1, passed: 1, failed: 0, errored: 0, skipped: 0 } } as unknown as GenerateCommandOutput['envelope'];
    mocks.loadConfig.mockResolvedValue({ resolved: config, source: { path: null } });
    mocks.buildGenerateReport.mockReturnValue({ ...output, envelope: rawEnvelope });

    const returned = await runGenerateCommand(input({ cwd }));

    expect(config.projectRoot).toBe(cwd);
    expect(mocks.loadConfig).toHaveBeenCalledWith(expect.objectContaining({ cwd }));
    expect(mocks.loadConfig.mock.calls[0]?.[0]).not.toHaveProperty('configPathOverride');
    expect(returned.envelope.results).toMatchObject([{
      id: 'tests/login.test.md',
      file: 'tests/login.test.md',
      planFile: 'tests/login.ambercast.plan.json',
    }]);
  });

  it('loads config, lets an explicit provider override win, composes, and generates', async () => {
    const { events, selected, output } = arrangeSuccessfulCommand('auto', 'codex');
    arrangeGenerateToResolveExecutorOnce();

    await expect(runGenerateCommand(input({ aiProviderOverride: 'codex' }))).resolves.toEqual(output);
    expect(mocks.loadConfig).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/workspace' }));
    expect(mocks.createAmbercast).toHaveBeenCalledWith(expect.objectContaining({ events: events.sink }));
    expect(mocks.createAmbercast.mock.calls[0]?.[0]).not.toHaveProperty('aiProvider');
    expect(mocks.generate).toHaveBeenCalledWith(expect.objectContaining({ events: events.sink }), expect.objectContaining({
      files: [],
      maxAttempts: 4,
    }));
    expect(mocks.codexFactory).toHaveBeenCalledExactlyOnceWith({ run: expect.any(Function) });
    expect(selected.isAvailable).not.toHaveBeenCalled();
    expect(mocks.claudeFactory).not.toHaveBeenCalled();
  });

  it('passes captured configuration environment values into config loading', async () => {
    arrangeSuccessfulCommand('codex', 'codex');
    vi.stubEnv('AMBERCAST_CONFIG', 'from-environment.json');
    vi.stubEnv('AMBERCAST_AI_PROVIDER', 'claude');

    await runGenerateCommand(input());

    expect(mocks.loadConfig).toHaveBeenCalledWith(expect.objectContaining({
      configEnv: {
        configPathOverride: 'from-environment.json',
        aiProviderRaw: 'claude',
      },
    }));
  });

  it('anchors a relative literal prompt path to cwd before generation', async () => {
    arrangeSuccessfulCommand('codex', 'codex');

    await runGenerateCommand(input({ cwd: '/workspace/tests', files: ['login.test.md'] }));

    expect(mocks.generate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      files: ['/workspace/tests/login.test.md'],
    }));
  });

  it.each(['claude', 'codex'] as const)('passes configured %s through without auto probing', async (provider) => {
    const { selected } = arrangeSuccessfulCommand(provider, provider);
    arrangeGenerateToResolveExecutorOnce();

    await runGenerateCommand(input());

    expect(mocks.createAmbercast.mock.calls[0]?.[0]).not.toHaveProperty('aiProvider');
    expect(provider === 'claude' ? mocks.claudeFactory : mocks.codexFactory).toHaveBeenCalledExactlyOnceWith({ run: expect.any(Function) });
    expect(selected.isAvailable).not.toHaveBeenCalled();
    expect(provider === 'claude' ? mocks.codexFactory : mocks.claudeFactory).not.toHaveBeenCalled();
  });

  it('probes Claude first and never constructs Codex when Claude is available', async () => {
    const calls: string[] = [];
    const claude = executor('claude', true);
    claude.isAvailable.mockImplementation(async () => {
      calls.push('claude available');
      return true;
    });
    arrangeSuccessfulCommand('auto', 'claude');
    arrangeGenerateToResolveExecutorOnce();
    mocks.claudeFactory.mockImplementation(() => {
      calls.push('claude factory');
      return claude;
    });
    mocks.createAmbercast.mockReturnValue({ clock: { now: () => new Date(), monotonicMs: () => 0 } });

    await runGenerateCommand(input());

    expect(calls).toEqual(['claude factory', 'claude available', 'claude factory']);
    expect(mocks.claudeFactory).toHaveBeenCalledTimes(2);
    expect(mocks.codexFactory).not.toHaveBeenCalled();
  });

  it('probes Codex only after Claude reports unavailable', async () => {
    const calls: string[] = [];
    const claude = executor('claude', false);
    const codex = executor('codex', true);
    claude.isAvailable.mockImplementation(async () => {
      calls.push('claude available');
      return false;
    });
    codex.isAvailable.mockImplementation(async () => {
      calls.push('codex available');
      return true;
    });
    arrangeSuccessfulCommand('auto', 'codex');
    arrangeGenerateToResolveExecutorOnce();
    mocks.claudeFactory.mockImplementation(() => {
      calls.push('claude factory');
      return claude;
    });
    mocks.codexFactory.mockImplementation(() => {
      calls.push('codex factory');
      return codex;
    });
    mocks.createAmbercast.mockReturnValue({ clock: { now: () => new Date(), monotonicMs: () => 0 } });

    await runGenerateCommand(input());

    expect(calls).toEqual(['claude factory', 'claude available', 'codex factory', 'codex available', 'codex factory']);
  });

  it('returns an exit-3 run-scoped unavailable-provider report when auto probing finds no provider', async () => {
    mocks.loadConfig.mockResolvedValue({ resolved: CONFIG, source: { path: null } });
    mocks.claudeFactory.mockReturnValue(executor('claude', false));
    mocks.codexFactory.mockReturnValue(executor('codex', false));
    mocks.createAmbercast.mockReturnValue({ clock: { now: () => new Date(), monotonicMs: () => 0 } });
    const output = reportOutput(3, [{
      scope: 'run', kind: 'environment', code: 'AI_EXECUTOR_UNAVAILABLE', message: 'No AI provider is available.',
    }]);
    mocks.buildGenerateReport.mockReturnValue(output);
    arrangeGenerateToResolveExecutorOnce();

    await expect(runGenerateCommand(input())).resolves.toEqual(output);
    expect(mocks.buildGenerateReport).toHaveBeenCalledWith(expect.objectContaining({
      error: expect.any(AiExecutorUnavailableError),
    }));
    expect(output.envelope.errors).toEqual([expect.objectContaining({ scope: 'run', code: 'AI_EXECUTOR_UNAVAILABLE' })]);
  });

  it('passes cancellation into auto probing and classifies an unexpected probe rejection', async () => {
    const controller = new AbortController();
    const timeoutController = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutController.signal);
    const reason = new Error('stop probing');
    let observedSignal: AbortSignal | undefined;
    const isAvailable = vi.fn(async (signal?: AbortSignal) => {
      observedSignal = signal;
      controller.abort(reason);
      return false;
    });
    mocks.loadConfig.mockResolvedValue({ resolved: CONFIG, source: { path: null } });
    mocks.claudeFactory.mockReturnValue({ name: 'claude-code-cli', isAvailable });
    mocks.createAmbercast.mockReturnValue({ clock: { now: () => new Date(), monotonicMs: () => 0 } });
    const output = reportOutput(3, [{
      scope: 'run', kind: 'environment', code: 'UNEXPECTED_CRASH', message: 'The generate command crashed unexpectedly.',
    }]);
    mocks.buildGenerateReport.mockReturnValue(output);
    arrangeGenerateToResolveExecutorOnce();

    try {
      await expect(runGenerateCommand(input({ signal: controller.signal }))).resolves.toEqual(output);
      expect(observedSignal).not.toBe(controller.signal);
      expect(observedSignal?.aborted).toBe(true);
      expect(observedSignal?.reason).toBe(reason);
      expect(mocks.codexFactory).not.toHaveBeenCalled();
      expect(mocks.buildGenerateReport).toHaveBeenCalledWith(expect.objectContaining({
        error: expect.any(UnexpectedCrashError),
      }));
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('keeps list composition AI-free while exposing only a resolver dependency', async () => {
    const { output } = arrangeSuccessfulCommand('auto', 'claude');

    await expect(runGenerateCommand(input({ list: true }))).resolves.toEqual(output);

    expect(generateDeps()).toHaveProperty('resolveAiExecutor', expect.any(Function));
    expect(generateDeps()).not.toHaveProperty('aiExecutor');
    expect(mocks.claudeFactory).not.toHaveBeenCalled();
    expect(mocks.codexFactory).not.toHaveBeenCalled();
    expect(mocks.readCommandEnvironment).not.toHaveBeenCalled();
  });

  it('keeps --list with an explicit codex override composition AI-free and exits zero', async () => {
    const { output } = arrangeSuccessfulCommand('auto', 'claude');

    await expect(runGenerateCommand(input({ list: true, aiProviderOverride: 'codex' }))).resolves.toEqual(output);

    expect(generateDeps()).toHaveProperty('resolveAiExecutor', expect.any(Function));
    expect(generateDeps()).not.toHaveProperty('aiExecutor');
    expect(mocks.claudeFactory).not.toHaveBeenCalled();
    expect(mocks.codexFactory).not.toHaveBeenCalled();
    expect(mocks.readCommandEnvironment).not.toHaveBeenCalled();
  });

  it('keeps no-tests composition AI-free while exposing only a resolver dependency', async () => {
    const { output } = arrangeSuccessfulCommand('auto', 'claude');
    mocks.generate.mockResolvedValue({ results: [], noTestsFound: true });

    await expect(runGenerateCommand(input())).resolves.toEqual(output);

    expect(generateDeps()).toHaveProperty('resolveAiExecutor', expect.any(Function));
    expect(generateDeps()).not.toHaveProperty('aiExecutor');
    expect(mocks.claudeFactory).not.toHaveBeenCalled();
    expect(mocks.codexFactory).not.toHaveBeenCalled();
    expect(mocks.readCommandEnvironment).not.toHaveBeenCalled();
  });

  it('keeps all-fresh composition AI-free while exposing only a resolver dependency', async () => {
    const { output } = arrangeSuccessfulCommand('auto', 'claude');
    mocks.generate.mockResolvedValue({
      results: [{ file: '/workspace/tests/login.test.md', status: 'skipped-fresh' }],
      noTestsFound: false,
    });

    await expect(runGenerateCommand(input())).resolves.toEqual(output);

    expect(generateDeps()).toHaveProperty('resolveAiExecutor', expect.any(Function));
    expect(generateDeps()).not.toHaveProperty('aiExecutor');
    expect(mocks.claudeFactory).not.toHaveBeenCalled();
    expect(mocks.codexFactory).not.toHaveBeenCalled();
    expect(mocks.readCommandEnvironment).not.toHaveBeenCalled();
  });

  it('starts provider construction and probing only when generate invokes the resolver once', async () => {
    const { selected, output } = arrangeSuccessfulCommand('auto', 'claude');
    mocks.generate.mockImplementation(async (deps: {
      readonly resolveAiExecutor: (signal?: AbortSignal) => Promise<unknown>;
      readonly signal?: AbortSignal;
    }) => {
      expect(mocks.claudeFactory).not.toHaveBeenCalled();
      expect(mocks.codexFactory).not.toHaveBeenCalled();
      expect(mocks.readCommandEnvironment).not.toHaveBeenCalled();
      await deps.resolveAiExecutor(deps.signal);
      return { results: [], noTestsFound: false };
    });

    await expect(runGenerateCommand(input())).resolves.toEqual(output);

    expect(mocks.claudeFactory).toHaveBeenCalledTimes(2);
    expect(selected.isAvailable).toHaveBeenCalledOnce();
    expect(mocks.codexFactory).not.toHaveBeenCalled();
    expect(mocks.readCommandEnvironment).toHaveBeenCalledTimes(2);
  });

  it('measures a successful command from before configuration loading through report construction', async () => {
    const { output } = arrangeSuccessfulCommand('codex', 'codex');
    let monotonicCall = 0;
    mocks.createSystemClock.mockReturnValue({
      now: () => new Date('2026-08-08T00:00:00Z'),
      monotonicMs: () => {
        monotonicCall += 1;
        return monotonicCall === 1 ? 10 : 260;
      },
    });

    await expect(runGenerateCommand(input())).resolves.toEqual(output);

    expect(mocks.buildGenerateReport).toHaveBeenCalledWith(expect.objectContaining({
      startedAt: '2026-08-08T00:00:00Z',
      durationMs: 250,
    }));
  });

  it.each([0, 1, 2, 3, 4, 5] as const)('forwards report construction output for exit %i', async (exitCode) => {
    arrangeSuccessfulCommand('codex', 'codex');
    const output = reportOutput(exitCode);
    mocks.buildGenerateReport.mockReturnValue(output);

    await expect(runGenerateCommand(input())).resolves.toEqual(output);
  });

  it('constructs progress reporting only after config resolves, threads the injected stderr, and closes it on success', async () => {
    const stderr = { write: vi.fn() } as unknown as NodeJS.WritableStream;
    arrangeSuccessfulCommand('codex', 'codex');

    await runGenerateCommand(input({ stderr }));

    expect(mocks.loadConfig.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createStderrProgressSink.mock.invocationCallOrder[0]!,
    );
    expect(mocks.createStderrProgressSink).toHaveBeenCalledExactlyOnceWith({
      command: 'generate',
      stderr,
      projectRoot: CONFIG.projectRoot,
      isCI: false,
      clock: mocks.createSystemClock.mock.results[0]?.value,
    });
    expect(mocks.closeProgressSink).toHaveBeenCalledOnce();
  });

  it('closes progress reporting when composition throws after the sink exists', async () => {
    const failure = new Error('composition failed');
    const built = reportOutput(3, [{
      scope: 'run', kind: 'environment', code: 'UNEXPECTED_CRASH', message: 'The generate command crashed unexpectedly.',
    }]);
    mocks.loadConfig.mockResolvedValue({ resolved: CONFIG, source: { path: null } });
    mocks.createAmbercast.mockImplementation(() => { throw failure; });
    mocks.buildGenerateReport.mockReturnValue(built);

    await expect(runGenerateCommand(input())).resolves.toEqual(built);

    expect(mocks.createStderrProgressSink).toHaveBeenCalledOnce();
    expect(mocks.closeProgressSink).toHaveBeenCalledOnce();
    expect(mocks.buildGenerateReport).toHaveBeenCalledWith(expect.objectContaining({
      error: expect.objectContaining({ cause: failure }),
    }));
  });

  it('passes a classified AI response failure into run-scoped report construction', async () => {
    const error = new AiResponseInvalidError('invalid AI response');
    mocks.loadConfig.mockRejectedValue(error);
    const output = reportOutput(3, [{
      scope: 'run', kind: 'environment', code: 'AI_RESPONSE_INVALID', message: 'invalid AI response',
    }]);
    mocks.buildGenerateReport.mockReturnValue(output);

    await expect(runGenerateCommand(input())).resolves.toEqual(output);
    expect(mocks.buildGenerateReport).toHaveBeenCalledWith(expect.objectContaining({ error }));
  });

  it.each(['completed', 'error'] as const)('forces exit 3 when %s finalization returns the emergency singleton', async (branch) => {
    const built = reportOutput(0);
    arrangeSuccessfulCommand('codex', 'codex');
    mocks.buildGenerateReport.mockReturnValue(built);
    if (branch === 'error') {
      mocks.loadConfig.mockRejectedValue(new UnexpectedCrashError('configuration failed'));
    }
    mocks.finalizeReportEnvelope.mockReturnValue(built.envelope);
    mocks.isEmergencyFinalizedEnvelope.mockReturnValue(true);

    await expect(runGenerateCommand(input())).resolves.toEqual({
      exitCode: 3,
      envelope: built.envelope,
    });
  });
});

describe('runGenerateCommand event subscribers (TEST-A1)', () => {
  it('keeps stderr bytes unchanged when no event subscriber is supplied', async () => {
    const { createStderrProgressSink } = await vi.importActual<typeof import('#adapters/system/stderr-progress-sink.js')>(
      '#adapters/system/stderr-progress-sink.js',
    );
    const captured = capturedStream();
    arrangeSuccessfulCommand('codex', 'codex');
    mocks.createStderrProgressSink.mockImplementation(createStderrProgressSink);
    mocks.generate.mockImplementation(async (deps: { readonly events: { emit(event: { readonly type: 'ai-call'; readonly callId: string; readonly file: string; readonly attempt: number; readonly attemptLimit: number }): void } }) => {
      deps.events.emit({
        type: 'ai-call', callId: 'ai-1', file: '/workspace/tests/login.test.md',
        attempt: 1, attemptLimit: 1,
      });
      return { results: [], noTestsFound: false };
    });

    await runGenerateCommand(input({ stderr: captured.stream }));

    expect(captured.text()).toBe('generate tests/login.test.md: ai call 1/1\n');
    expect(mocks.createStderrProgressSink).toHaveBeenCalledOnce();
  });

  it('delivers every event to stderr first and then to the caller sink without closing it', async () => {
    arrangeSuccessfulCommand('codex', 'codex');
    const stderrEmit = vi.fn();
    const emit = vi.fn();
    const close = vi.fn();
    const subscriber = { emit, close };
    const events = [
      { type: 'ai-call' as const, callId: 'ai-1', file: '/workspace/tests/login.test.md', attempt: 1, attemptLimit: 2 },
      { type: 'ai-call' as const, callId: 'ai-2', file: '/workspace/tests/login.test.md', attempt: 2, attemptLimit: 2 },
    ];
    mocks.createStderrProgressSink.mockReturnValue({ emit: stderrEmit, close: mocks.closeProgressSink });
    mocks.generate.mockImplementation(async (deps: { readonly events: { emit(event: typeof events[number]): void } }) => {
      for (const event of events) deps.events.emit(event);
      return { results: [], noTestsFound: false };
    });

    await runGenerateCommand(input({ events: subscriber }));

    expect(stderrEmit.mock.calls.map(([event]) => event)).toEqual(events);
    expect(emit.mock.calls.map(([event]) => event)).toEqual(events);
    for (let index = 0; index < events.length; index += 1) {
      expect(stderrEmit.mock.invocationCallOrder[index]).toBeLessThan(emit.mock.invocationCallOrder[index]!);
    }
    expect(mocks.closeProgressSink).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it('preserves the use-case result and envelope when the caller sink throws', async () => {
    const { output } = arrangeSuccessfulCommand('codex', 'codex');
    const stderrEmit = vi.fn();
    const close = vi.fn();
    const events = [
      { type: 'ai-call' as const, callId: 'ai-1', file: '/workspace/tests/login.test.md', attempt: 1, attemptLimit: 2 },
      { type: 'ai-call' as const, callId: 'ai-2', file: '/workspace/tests/login.test.md', attempt: 2, attemptLimit: 2 },
    ];
    const emit = vi.fn().mockImplementationOnce(() => { throw new Error('subscriber failed'); });
    const subscriber = { emit, close };
    mocks.createStderrProgressSink.mockReturnValue({ emit: stderrEmit, close: mocks.closeProgressSink });
    mocks.generate.mockImplementation(async (deps: { readonly events: { emit(value: typeof events[number]): void } }) => {
      for (const event of events) deps.events.emit(event);
      return { results: [], noTestsFound: false };
    });

    const actual = await runGenerateCommand(input({ events: subscriber }));

    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(actual).toEqual(output);
    expect(stderrEmit.mock.calls.map(([event]) => event)).toEqual(events);
    expect(emit.mock.calls.map(([event]) => event)).toEqual(events);
    expect(mocks.closeProgressSink).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });
});
