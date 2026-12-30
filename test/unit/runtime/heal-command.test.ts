import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../../src/cli/main.js';
import type { ResolvedConfig } from '#core/config/schema.js';
import { BrowserLaunchFailedError } from '#core/errors/browser-launch-failed-error.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { ConfigInvalidError } from '#core/errors/config-invalid-error.js';
import { FsIoError } from '#core/errors/fs-io-error.js';
import { IntegrityViolationError } from '#core/errors/integrity-violation-error.js';
import { MissingPlanError } from '#core/errors/missing-plan-error.js';
import { UnexpectedCrashError } from '#core/errors/unexpected-crash-error.js';
import type { EventSink, RunEvent } from '#ports/system.js';
import { REPORT_SCHEMA_VERSION, ReportEnvelope } from '#report/schema.js';
import { prepareHeal, runHealCommand, type HealCommandInput, type HealCommandOutput } from '#runtime/heal-command.js';
import type { HealBatchResult, HealCaseCommit, HealCaseOutcome, HealCommitOutcome, HealDeps, HealOutcome } from '#usecases/heal.js';
import { createFixedClock } from '../../doubles/create-fixed-clock.js';
import { createInMemoryStorage } from '../../doubles/create-in-memory-storage.js';
import { assertDiagnosable } from '../../support/report-assertions.js';
import { loginGroundingChange, loginReplacement, noAcceptedRepair } from '../../support/repair-proposal-fixtures.js';

const mocks = vi.hoisted(() => ({
  createFsStorage: vi.fn(), createSystemClock: vi.fn(), createProcessEnvironmentInfo: vi.fn(),
  createTtyInteractivityCheck: vi.fn(), createConfirmationAnswerReader: vi.fn(), loadConfig: vi.fn(), createAmbercast: vi.fn(),
  heal: vi.fn(), buildHealReport: vi.fn(), finalizeReportEnvelope: vi.fn(), isEmergencyFinalizedEnvelope: vi.fn(),
  createRunsDirContainedStorage: vi.fn(),
  createUiExecutorResolver: vi.fn(),
  createStderrProgressSink: vi.fn(), closeProgressSink: vi.fn(),
}));

vi.mock('#adapters/storage/fs-storage.js', () => ({ createFsStorage: mocks.createFsStorage }));
vi.mock('#adapters/storage/runs-dir-contained-storage.js', () => ({ createRunsDirContainedStorage: mocks.createRunsDirContainedStorage }));
vi.mock('#adapters/system/process-environment-info.js', () => ({ createProcessEnvironmentInfo: mocks.createProcessEnvironmentInfo }));
vi.mock('#adapters/system/stderr-progress-sink.js', () => ({ createStderrProgressSink: mocks.createStderrProgressSink }));
vi.mock('#adapters/system/system-clock.js', () => ({ createSystemClock: mocks.createSystemClock }));
vi.mock('#adapters/system/tty-interactivity.js', () => ({ createTtyInteractivityCheck: mocks.createTtyInteractivityCheck }));
vi.mock('#adapters/system/confirmation-answer-reader.js', () => ({ createConfirmationAnswerReader: mocks.createConfirmationAnswerReader }));
vi.mock('#config/load.js', () => ({ loadConfig: mocks.loadConfig }));
vi.mock('#adapters/browser/registry.js', () => ({ createUiExecutorResolver: mocks.createUiExecutorResolver }));
vi.mock('#runtime/create-ambercast.js', () => ({ createAmbercast: mocks.createAmbercast }));
vi.mock('#usecases/heal.js', async (importOriginal) => ({ ...await importOriginal<typeof import('#usecases/heal.js')>(), heal: mocks.heal }));
vi.mock('#usecases/heal-report.js', async (importOriginal) => ({ ...await importOriginal<typeof import('#usecases/heal-report.js')>(), buildHealReport: mocks.buildHealReport }));
vi.mock('#usecases/report-finalization.js', () => ({
  finalizeReportEnvelope: mocks.finalizeReportEnvelope,
  isEmergencyFinalizedEnvelope: mocks.isEmergencyFinalizedEnvelope,
}));

const CONFIG: ResolvedConfig = {
  testDir: '/workspace/tests', runsDir: '/workspace/tests/.runs', projectRoot: '/workspace',
  testMatch: ['**/*.test.md'], testIgnore: ['**/.runs/**'],
  targets: { web: { baseUrl: 'https://example.test', executor: { kind: 'playwright', browser: 'chromium' }, healReplayIsolation: 'idempotent', resolveTimeoutMs: 5000 } }, defaultTarget: 'web',
  secrets: { allow: [] },
  ai: { provider: 'auto', timeoutMs: 120_000, maxGenerateAttempts: 2 }, viewer: { port: 4600 },
  ci: { heal: true, updateGroundingCache: false }, grounding: { repositoryPolicy: 'committed', localWriteBack: 'auto' },
  heal: { caseTimeoutMs: 300_000 },
};

const rawEnvelopeForFinalizedBoundary = {} as ReportEnvelope;
// @ts-expect-error A real command output cannot expose an unfinalized envelope.
const rawHealCommandOutput: HealCommandOutput = { exitCode: 0, envelope: rawEnvelopeForFinalizedBoundary };
void rawHealCommandOutput;

const TEST_STDERR = { write: vi.fn() } as unknown as NodeJS.WritableStream;

function input(overrides: Partial<HealCommandInput> = {}): HealCommandInput {
  return { files: [], dryRun: false, yes: false, allowEmpty: false, list: false, cwd: '/workspace', stderr: TEST_STDERR, ...overrides };
}
function report(exitCode: HealCommandOutput['exitCode']): HealCommandOutput {
  return { exitCode, envelope: { schemaVersion: REPORT_SCHEMA_VERSION, command: 'heal', startedAt: '2026-08-25T00:00:00Z', durationMs: 1, summary: { total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 }, errors: [], results: [] } } as unknown as HealCommandOutput;
}
function reportWithExecutionEvidence(root: string): HealCommandOutput {
  return {
    exitCode: 1,
    envelope: {
      schemaVersion: REPORT_SCHEMA_VERSION, command: 'heal', startedAt: '2026-08-25T00:00:00Z', durationMs: 1,
      summary: { total: 1, passed: 0, failed: 1, errored: 0, skipped: 0 },
      errors: [{
        scope: 'case', kind: 'environment', code: 'FS_IO_ERROR',
        caseId: `${root}/tests/login.test.md`,
        message: 'The grounding artifact could not be read.',
      }],
      results: [{
        id: `${root}/tests/login.test.md`,
        file: `${root}/tests/login.test.md`,
        planFile: `${root}/tests/login.ambercast.plan.json`,
        status: 'completed', repairOutcome: 'unresolved', application: 'no-artifact-change', stopReason: 'settled',
        repairProposal: noAcceptedRepair,
        steps: [{
          id: 'capture', type: 'capture', status: 'passed', target: 'web',
          screenshot: `${root}/tests/.runs/evidence.png`,
        }],
        explanation: 'The candidate did not repair the case.',
        durationMs: 1.6, sessions: { web: { surface: 'web', executor: { kind: 'playwright', browser: 'chromium' }, state: 'closed' } },
      }],
    },
  } as unknown as HealCommandOutput;
}
function caseResult(id: string, overrides: Partial<HealCaseOutcome> = {}): HealCaseOutcome {
  const file = `/workspace/tests/${id}`;
  return { id: file, file, planFile: `/workspace/tests/${id}.ambercast.plan.json`, repairOutcome: 'healed', steps: [], sessions: {}, explanation: 'The candidate repaired the case.', durationMs: 1.6, aiCalls: 0, baselineFirstFailureIndex: 0, finalFirstFailureIndex: 1, stopReason: 'settled', stage3Error: undefined, finalReplayError: undefined, repairTrace: [], ...overrides };
}
function outcome(overrides: Partial<HealOutcome> = {}): HealOutcome {
  return { results: [caseResult('login.test.md')], errors: [], noTestsFound: false, listed: [], skipped: [], interrupted: false, ...overrides };
}
function capability(id: string, result: HealCommitOutcome = { outcome: 'committed' }): HealCaseCommit {
  const candidate = { file: '/workspace/tests/' + id, planFile: '/workspace/tests/' + id + '.ambercast.plan.json',
    healingSummary: 'Repair ' + id, commit: vi.fn(async () => result), proposalChanges: () => [] };
  return candidate;
}
function commits(...candidates: readonly HealCaseCommit[]): Map<string, HealCaseCommit> {
  return new Map(candidates.map((candidate) => [candidate.file, candidate]));
}
function batch(overrides: Partial<HealBatchResult> = {}): HealBatchResult {
  const base = outcome();
  return { outcome: base, commits: commits(capability('login.test.md')), ...overrides };
}
function configure({ result = batch(), isCI = false, interactive = false, readConfirmationAnswer = vi.fn(async () => 'declined' as const), config = CONFIG, built = report(0), monotonic = [10, 12.6] }: {
  result?: HealBatchResult; isCI?: boolean; interactive?: boolean; readConfirmationAnswer?: (commits: ReadonlyMap<string, HealCaseCommit>, signal?: AbortSignal) => Promise<'authorized' | 'declined' | 'interrupted'>; config?: ResolvedConfig; built?: HealCommandOutput; monotonic?: readonly number[];
} = {}): ReturnType<typeof createInMemoryStorage> {
  const storage = createInMemoryStorage();
  mocks.createFsStorage.mockReturnValue(storage);
  mocks.createRunsDirContainedStorage.mockReturnValue(() => ({
    writeText: storage.writeText,
    writeBinary: storage.writeBinary,
    ensureDir: storage.ensureDir,
  }));
  mocks.createSystemClock.mockReturnValue({ now: () => new Date('2026-08-25T00:00:00.000Z'), monotonicMs: vi.fn().mockReturnValueOnce(monotonic[0] ?? 10).mockReturnValue(monotonic[1] ?? 12.6) });
  mocks.createProcessEnvironmentInfo.mockReturnValue({ isCI: vi.fn(() => isCI) });
  mocks.createStderrProgressSink.mockReturnValue({ emit: vi.fn(), close: mocks.closeProgressSink });
  mocks.createTtyInteractivityCheck.mockReturnValue(vi.fn(() => interactive));
  mocks.createConfirmationAnswerReader.mockReturnValue(readConfirmationAnswer);
  mocks.loadConfig.mockResolvedValue({ resolved: config, source: { path: null } });
  mocks.createAmbercast.mockReturnValue({ storage, layout: {}, clock: createFixedClock(new Date('2026-08-25T00:00:00.000Z'), 1), discoverTestFiles: vi.fn(async () => []) });
  mocks.heal.mockResolvedValue(result);
  mocks.buildHealReport.mockReturnValue(built);
  return storage;
}

async function useActualBuildHealReport(): Promise<void> {
  const { buildHealReport } = await vi.importActual<typeof import('#usecases/heal-report.js')>('#usecases/heal-report.js');
  mocks.buildHealReport.mockImplementation(buildHealReport);
}
afterEach(() => vi.resetAllMocks());
beforeEach(async () => {
  configure();
  const actual = await vi.importActual<typeof import('#usecases/report-finalization.js')>(
    '#usecases/report-finalization.js',
  );
  mocks.finalizeReportEnvelope.mockImplementation(actual.finalizeReportEnvelope);
  mocks.isEmergencyFinalizedEnvelope.mockImplementation(actual.isEmergencyFinalizedEnvelope);
});

describe('runHealCommand', () => {
  it.each(['valid-plan-change', 'grounding-only', 'validation-failure', 'derivation-failure'] as const)(
    'TEST-380-E4 preserves the partial write when proposal evidence is %s', async scenario => {
      const id = 'login.test.md';
      const planFile = '/workspace/tests/login.ambercast.plan.json';
      const file = '/workspace/tests/login.test.md';
      const fsError = new FsIoError('The grounding write failed.', { partiallyWritten: ['plan'] });
      const candidate = {
        ...capability(id), planFile,
        proposalChanges: vi.fn(() => {
          if (scenario === 'derivation-failure') throw new TypeError('proposal-only-sentinel');
          const grounding = { ...loginGroundingChange, targetArtifact: '/workspace/tests/login.ambercast.grounding.json' };
          const replacement = { ...loginReplacement, targetArtifact: planFile };
          if (scenario === 'grounding-only') return [grounding];
          if (scenario === 'validation-failure') return [{ ...replacement, reasonCode: 'trace-mismatch' }];
          return [replacement, grounding];
        }),
        commit: vi.fn(async (): Promise<HealCommitOutcome> => {
          await storage.writeText(planFile, 'new plan bytes');
          return { outcome: 'failed', error: fsError, partiallyWritten: ['plan'] };
        }),
      };
      const storage = configure({ result: batch({
        commits: commits(candidate as unknown as HealCaseCommit),
        outcome: outcome({ results: [caseResult(id, { planFile, file })] }),
      }) });
      await useActualBuildHealReport();
      const result = await runHealCommand(input({ yes: true }));
      expect(result.exitCode).toBe(3);
      expect(await storage.readText(planFile)).toBe('new plan bytes');
      expect(candidate.commit).toHaveBeenCalledOnce();
      assertDiagnosable(result.envelope);
      expect(result.envelope.errors).toMatchObject([{ code: 'FS_IO_ERROR', details: { partiallyWritten: ['plan'] } }]);
      expect(JSON.stringify(result.envelope)).not.toContain('proposal-only-sentinel');
      expect(result.envelope.results[0]).toMatchObject({
        application: 'partially-applied', repairProposal: {
          application: 'partially-applied', explanationCode: 'partial-apply-failed',
          changes: scenario === 'valid-plan-change' ? [loginReplacement] : [],
        },
      });
    },
  );

  it('TEST-380-E4/E9 asks about both candidates and commits both when one summary throws', async () => {
    const providerRaw = '{"providerText":"provider-raw-sentinel"}';
    const candidates = ['broken', 'login'].map(name => {
      const id = name + '.test.md';
      const file = '/workspace/tests/' + id;
      const planFile = '/workspace/tests/' + name + '.ambercast.plan.json';
      return {
        ...capability(id), file, planFile, raw: providerRaw,
        proposalChanges: vi.fn(() => {
          if (name === 'broken') throw new Error('proposal-only-sentinel');
          return [{ ...loginReplacement, targetArtifact: planFile }];
        }),
        commit: vi.fn(async (): Promise<HealCommitOutcome> => {
          await storage.writeText(planFile, 'written ' + name);
          return { outcome: 'committed' };
        }),
      };
    });
    const { createConfirmationAnswerReader } = await vi.importActual<typeof import('#adapters/system/confirmation-answer-reader.js')>(
      '#adapters/system/confirmation-answer-reader.js',
    );
    const { PassThrough, Writable } = await import('node:stream');
    const stdin = new PassThrough();
    const output: string[] = [];
    const adapter = createConfirmationAnswerReader({
      stdin, stderr: new Writable({ write(chunk: Buffer, _encoding, done) { output.push(chunk.toString()); done(); } }),
    });
    const readConfirmationAnswer = vi.fn((...args: Parameters<typeof adapter>) => adapter(...args));
    const storage = configure({ interactive: true, readConfirmationAnswer, result: batch({
      outcome: outcome({ results: candidates.map(candidate => caseResult(candidate.file.split('/').at(-1)!, { planFile: candidate.planFile })) }),
      commits: commits(...candidates as unknown as HealCaseCommit[]),
    }) });
    await useActualBuildHealReport();
    const json: string[] = [];
    const stdout = new Writable({ write(chunk: Buffer, _encoding, done) { json.push(chunk.toString()); done(); } });
    const previousExitCode = process.exitCode;
    const pending = main(['heal', '--json'], stdout, TEST_STDERR);
    const result = await (async () => {
      try {
        await vi.waitFor(() => expect(readConfirmationAnswer).toHaveBeenCalledOnce());
        expect(candidates.every(candidate => candidate.commit.mock.calls.length === 0)).toBe(true);
        stdin.end('yes\n');
        await pending;
        return { exitCode: process.exitCode, envelope: ReportEnvelope.parse(JSON.parse(json.join(''))) };
      } finally {
        stdin.end();
        await pending;
        process.exitCode = previousExitCode;
      }
    })();
    expect(result.exitCode).toBe(0);
    expect(result.envelope.errors).toEqual([]);
    assertDiagnosable(result.envelope);
    expect(await Promise.all(candidates.map(candidate => storage.readText(candidate.planFile)))).toEqual(['written broken', 'written login']);
    expect.soft(output.join('')).toMatch(/Repair broken\.test\.md\n[^]*Repair login\.test\.md\n +(?:- )?step-replacement start \(plan\): [^\n]+\nApply these healing changes\?/);
    for (const sentinel of ['proposal-only-sentinel', 'provider-raw-sentinel']) {
      expect(output.join('')).not.toContain(sentinel);
      expect(json.join('')).not.toContain(sentinel);
    }
    expect(result.envelope.results).toMatchObject([
      { application: 'applied', repairProposal: { application: 'applied', changes: [], explanationCode: 'proposal-unavailable' } },
      { application: 'applied', repairProposal: { application: 'applied', changes: [loginReplacement], explanationCode: 'changes-available' } },
    ]);
    for (const candidate of candidates) expect(candidate.proposalChanges).toHaveBeenCalledOnce();
  });

  it('TEST-380-E7 projects no accepted change on an unresolved deadline', async () => {
    configure({ result: batch({ commits: commits(), outcome: outcome({
      results: [caseResult('login.test.md', { repairOutcome: 'unresolved', stopReason: 'deadline' })],
      skipped: [{ file: '/workspace/tests/skipped.test.md' }],
    }) }) });
    await useActualBuildHealReport();
    const { envelope } = await runHealCommand(input());
    expect(envelope.results[0]).toMatchObject({ application: 'not-eligible', repairProposal: noAcceptedRepair });
    expect(envelope.results[1]).toEqual({ id: 'tests/skipped.test.md', file: 'tests/skipped.test.md', status: 'skipped' });
  });
  it('threads the loaded configuration source path into heal dependencies', async () => {
    const configSource = { path: '/workspace/ambercast.config.json' };
    mocks.loadConfig.mockResolvedValue({ resolved: CONFIG, source: configSource });

    await runHealCommand(input());

    expect(mocks.createUiExecutorResolver).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.heal).toHaveBeenCalledWith(expect.objectContaining({ configSource }), expect.any(Object));
  });

  // SPEC-21 places isolation preflight in the heal use case; command composition forwards it.
  it.each([false, true])('forwards a stateful target to heal for --dry-run=%s', async (dryRun) => {
    configure({ config: { ...CONFIG, targets: { web: { ...CONFIG.targets.web!, healReplayIsolation: 'stateful', resolveTimeoutMs: 5000 } } }, built: report(2) });

    await expect(runHealCommand(input({ dryRun, files: ['tests/ineligible.md'] }))).resolves.toMatchObject({ exitCode: 2 });
    expect(mocks.heal).toHaveBeenCalledWith(expect.objectContaining({
      config: expect.objectContaining({ targets: expect.objectContaining({ web: expect.objectContaining({ healReplayIsolation: 'stateful' }) }) }),
    }), expect.objectContaining({ dryRun: true }));
  });

  it('permits an idempotent target and leaves --list outside the isolation gate', async () => {
    await expect(runHealCommand(input())).resolves.toMatchObject({ exitCode: 0 });
    expect(mocks.heal).toHaveBeenCalledOnce();

    vi.resetAllMocks();
    configure({ config: { ...CONFIG, targets: { web: { ...CONFIG.targets.web!, healReplayIsolation: 'stateful', resolveTimeoutMs: 5000 } } } });
    await expect(runHealCommand(input({ list: true }))).resolves.toMatchObject({ exitCode: 0 });
    expect(mocks.heal).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ list: true }));
  });

  it('wires contained writes to heal using the command storage', async () => {
    const storage = configure();

    await runHealCommand(input());

    expect(mocks.createRunsDirContainedStorage).toHaveBeenCalledWith(storage);
    expect(mocks.heal).toHaveBeenCalledWith(expect.objectContaining({
      containWrites: mocks.createRunsDirContainedStorage.mock.results[0]?.value,
    }), expect.any(Object));
  });

  it('forwards all target definitions to heal without selecting one', async () => {
    configure({
      config: {
        ...CONFIG,
        targets: {
          web: CONFIG.targets.web!,
          admin: { baseUrl: 'https://admin.example.test', executor: { kind: 'playwright', browser: 'chromium' }, healReplayIsolation: 'stateful', resolveTimeoutMs: 5000 },
        },
      },
    });

    await expect(runHealCommand(input())).resolves.toMatchObject({ exitCode: 0 });
    expect(mocks.heal).toHaveBeenCalledOnce();

    vi.resetAllMocks();
    configure({
      config: {
        ...CONFIG,
        targets: {
          web: CONFIG.targets.web!,
          admin: { baseUrl: 'https://admin.example.test', executor: { kind: 'playwright', browser: 'chromium' }, healReplayIsolation: 'stateful', resolveTimeoutMs: 5000 },
        },
      },
      built: report(2),
    });
    await expect(runHealCommand(input())).resolves.toMatchObject({ exitCode: 2 });
    expect(mocks.heal).toHaveBeenCalledWith(expect.objectContaining({ config: expect.objectContaining({ targets: expect.objectContaining({ admin: expect.any(Object), web: expect.any(Object) }) }) }), expect.any(Object));
  });

  it.each([
    ['no-changes-needed', 'settled', false, 'no-artifact-change'],
    ['healed', 'settled', true, 'preview-only'],
    ['partially-healed', 'attempt-limit', true, 'preview-only'],
    ['partially-healed', 'deadline', true, 'preview-only'],
    ['unresolved', 'attempt-limit', false, 'no-artifact-change'],
    ['unresolved', 'deadline', false, 'not-eligible'],
  ] as const)('preserves %s/%s through settlement as %s', async (repairOutcome, stopReason, dryRun, application) => {
    const healedOutcome = outcome({ results: [caseResult('state.test.md', { repairOutcome, stopReason })] });
    configure({ result: batch({ outcome: healedOutcome, commits: repairOutcome === 'healed' || repairOutcome === 'partially-healed' ? commits(capability('state.test.md')) : new Map() }) });

    await runHealCommand(input({ dryRun }));
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({ results: [expect.objectContaining({ repairOutcome, stopReason, application })] }),
    }));
  });

  it('settles a Stage 3 secret-set rejection as no-artifact-change without confirmation or commit', async () => {
    const rejected = caseResult('set-change.test.md', {
      repairOutcome: 'unresolved',
      stopReason: 'settled',
      stage3Rejection: { reason: 'secret-set-changed', added: ['NEW'], removed: ['OLD'] },
    });
    const commit = capability('set-change.test.md');
    const readConfirmationAnswer = vi.fn(async () => 'authorized' as const);
    configure({ result: batch({ outcome: outcome({ results: [rejected] }), commits: new Map() }), readConfirmationAnswer });

    await runHealCommand(input({ yes: true }));

    expect(mocks.createConfirmationAnswerReader).not.toHaveBeenCalled();
    expect(readConfirmationAnswer).not.toHaveBeenCalled();
    expect(commit.commit).not.toHaveBeenCalled();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({ results: [expect.objectContaining({ application: 'no-artifact-change', stage3Rejection: rejected.stage3Rejection })] }),
    }));
  });

  it('forwards an absent replay-isolation setting to the heal use case', async () => {
    const config = {
      ...CONFIG,
      targets: { web: { baseUrl: 'https://example.test', executor: { kind: 'playwright', browser: 'chromium' } } },
    } as unknown as ResolvedConfig;
    configure({ config, built: report(2) });

    await expect(runHealCommand(input({ dryRun: true }))).resolves.toMatchObject({ exitCode: 2 });
    expect(mocks.heal).toHaveBeenCalledWith(expect.objectContaining({ config }), expect.objectContaining({ dryRun: true }));
  });
  it.each([['non-interactive', false], ['interactive but undeclined', true]] as const)('lets --list exit zero before disabled ci.heal in a %s environment', async (_name, interactive) => {
    const listed = batch({ outcome: outcome({ results: [], listed: [{ file: '/workspace/tests/login.test.md' }] }), commits: new Map() });
    const readConfirmationAnswer = vi.fn(async (_commits: ReadonlyMap<string, HealCaseCommit>) => 'authorized' as const);
    configure({ result: listed, isCI: true, interactive, readConfirmationAnswer, config: { ...CONFIG, ci: { ...CONFIG.ci, heal: false } } });
    await expect(runHealCommand(input({ list: true }))).resolves.toMatchObject({ exitCode: 0 });
    expect(mocks.heal).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ list: true }));
    expect(mocks.createTtyInteractivityCheck).not.toHaveBeenCalled();
    expect(readConfirmationAnswer).not.toHaveBeenCalled();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({ outcome: listed.outcome }));
  });

  it('refuses a non-list CI invocation when ci.heal is disabled before an ineligible prompt can call heal', async () => {
    const readConfirmationAnswer = vi.fn(async () => 'authorized' as const);
    configure({ isCI: true, readConfirmationAnswer, config: { ...CONFIG, ci: { ...CONFIG.ci, heal: false } }, built: report(2) });
    await expect(runHealCommand(input({ files: ['tests/ineligible.md'] }))).resolves.toMatchObject({ exitCode: 2 });
    expect(mocks.heal).not.toHaveBeenCalled();
    expect(mocks.createTtyInteractivityCheck).not.toHaveBeenCalled();
    expect(readConfirmationAnswer).not.toHaveBeenCalled();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      error: expect.objectContaining({
        kind: 'config-invalid',
        message: 'Healing is disabled in CI; set ci.heal to true to enable it.',
      }),
    }));
  });

  it('TEST-380-E7 finalizes a preflight refusal without a repair proposal', async () => {
    configure({ isCI: true, config: { ...CONFIG, ci: { ...CONFIG.ci, heal: false } } });
    await useActualBuildHealReport();

    const { exitCode, envelope } = await runHealCommand(input({ files: ['tests/ineligible.md'] }));

    expect(mocks.heal).not.toHaveBeenCalled();
    expect(exitCode).toBe(2);
    const serialized = JSON.stringify(envelope);
    const published = ReportEnvelope.parse(JSON.parse(serialized));
    expect(published.results).toEqual([]);
    expect(published.errors).toEqual([expect.objectContaining({
      scope: 'run', kind: 'usage', code: 'CONFIG_INVALID',
      message: 'Healing is disabled in CI; set ci.heal to true to enable it.',
    })]);
    expect(serialized).not.toContain('"repairProposal"');
  });

  it.each([
    [0, 'healed outcome', outcome(), commits(capability('login.test.md'))],
    [1, 'unresolved outcome', outcome({ results: [caseResult('unresolved.test.md', { repairOutcome: 'unresolved' })] }), new Map()],
    [2, 'configuration error', outcome({ results: [], errors: [{ file: '/workspace/tests/config.test.md', error: new ConfigInvalidError('invalid') }] }), new Map()],
    [3, 'stage 3 browser error', outcome({ results: [caseResult('stage3.test.md', { repairOutcome: 'unresolved', stage3Error: new BrowserLaunchFailedError('browser unavailable') })] }), new Map()],
    [4, 'final replay integrity error', outcome({ results: [caseResult('replay.test.md', { repairOutcome: 'unresolved', finalReplayError: new MissingPlanError('plan missing') })] }), new Map()],
    [5, 'disallowed empty selection', outcome({ results: [], noTestsFound: true }), new Map()],
  ] as const)('forwards buildHealReport\'s preselected exit %i for %s without reimplementing selection', async (exitCode, _name, healingOutcome, pendingCommits) => {
    configure({ result: batch({ outcome: healingOutcome, commits: pendingCommits }), built: report(exitCode) });
    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({ exitCode });
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({
        errors: healingOutcome.errors,
        noTestsFound: healingOutcome.noTestsFound,
      }),
    }));
  });

  it('forwards a stage3Error value to buildHealReport unchanged', async () => {
    const stage3Error = new BrowserLaunchFailedError('browser unavailable');
    const healingOutcome = outcome({ results: [caseResult('stage3.test.md', { repairOutcome: 'unresolved', stage3Error })] });
    configure({ result: batch({ outcome: healingOutcome, commits: new Map() }), built: report(3) });
    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({ exitCode: 3 });
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({
        results: [expect.objectContaining({ stage3Error, application: 'no-artifact-change', stopReason: 'settled' })],
      }),
    }));
  });

  it('publishes Stage 3 and final replay failures as case errors from the settled command', async () => {
    const stage3Error = new AiResponseInvalidError('invalid generation', { issues: [{ code: 'invalid-json', path: [] }] });
    const finalReplayError = new MissingPlanError('plan missing');
    const healingOutcome = outcome({ results: [caseResult('replay.test.md', {
      repairOutcome: 'unresolved', stage3Error, finalReplayError,
    })] });
    configure({ result: batch({ outcome: healingOutcome, commits: new Map() }) });
    await useActualBuildHealReport();

    const output = await runHealCommand(input({ yes: true }));

    expect(output.exitCode).toBe(3);
    expect(output.envelope.errors).toEqual([
      expect.objectContaining({ scope: 'case', caseId: 'tests/replay.test.md', code: 'AI_RESPONSE_INVALID', details: { issues: [{ code: 'invalid-json', path: [] }] } }),
      expect.objectContaining({ scope: 'case', caseId: 'tests/replay.test.md', code: 'MISSING_PLAN' }),
    ]);
    expect(output.envelope.summary.errored).toBe(1);
    assertDiagnosable(output.envelope);
  });

  it.each([['ordinary dry run', false], ['--dry-run --yes no-op', true]] as const)('never prompts or commits during %s', async (_name, yes) => {
    const pending = capability('login.test.md');
    const readConfirmationAnswer = vi.fn(async () => 'authorized' as const);
    configure({ result: batch({ commits: commits(pending) }), readConfirmationAnswer });
    await expect(runHealCommand(input({ dryRun: true, yes }))).resolves.toMatchObject({ exitCode: 0 });
    expect(mocks.createTtyInteractivityCheck).not.toHaveBeenCalled();
    expect(readConfirmationAnswer).not.toHaveBeenCalled();
    expect(pending.commit).not.toHaveBeenCalled();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({
        results: [expect.objectContaining({ application: 'preview-only', stopReason: 'settled' })],
      }),
    }));
  });

  it('settles a partially-healed dry-run as preview-only', async () => {
    const pending = capability('partial-preview.test.md');
    const partial = outcome({ results: [caseResult('partial-preview.test.md', { repairOutcome: 'partially-healed', durationMs: 1 })] });
    configure({ result: batch({ outcome: partial, commits: commits(pending) }) });
    await useActualBuildHealReport();

    await expect(runHealCommand(input({ dryRun: true }))).resolves.toMatchObject({
      exitCode: 1,
      envelope: expect.objectContaining({
        results: [expect.objectContaining({ repairOutcome: 'partially-healed', application: 'preview-only' })],
      }),
    });
    expect(pending.commit).not.toHaveBeenCalled();
  });

  it('settles a partially-healed authorized commit as applied', async () => {
    const pending = capability('partial-committed.test.md');
    const partial = outcome({ results: [caseResult('partial-committed.test.md', { repairOutcome: 'partially-healed', durationMs: 1 })] });
    configure({ result: batch({ outcome: partial, commits: commits(pending) }) });
    await useActualBuildHealReport();

    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({
      exitCode: 1,
      envelope: expect.objectContaining({
        results: [expect.objectContaining({ repairOutcome: 'partially-healed', application: 'applied' })],
      }),
    });
    expect(pending.commit).toHaveBeenCalledOnce();
  });

  it('settles a partially-healed confirmation interruption without committing', async () => {
    const healedPending = capability('healed-interrupted.test.md');
    const partialPending = capability('partial-interrupted.test.md');
    const partial = outcome({ results: [
      caseResult('healed-interrupted.test.md', { durationMs: 1 }),
      caseResult('partial-interrupted.test.md', { repairOutcome: 'partially-healed', durationMs: 1 }),
    ] });
    configure({ result: batch({ outcome: partial, commits: commits(healedPending, partialPending) }), interactive: true, readConfirmationAnswer: vi.fn(async () => 'interrupted' as const) });
    await useActualBuildHealReport();

    await expect(runHealCommand(input())).resolves.toMatchObject({
      exitCode: 3,
      envelope: expect.objectContaining({
        summary: expect.objectContaining({ total: 2, failed: 2 }),
        results: [
          expect.objectContaining({ repairOutcome: 'healed', application: 'not-applied-interrupted' }),
          expect.objectContaining({ repairOutcome: 'partially-healed', application: 'not-applied-interrupted' }),
        ],
        errors: [expect.objectContaining({ scope: 'run', code: 'INTERRUPTED' })],
      }),
    });
    expect(healedPending.commit).not.toHaveBeenCalled();
    expect(partialPending.commit).not.toHaveBeenCalled();
  });

  it('honors the already-parsed yes field as pre-authorization without TTY consultation', async () => {
    const pending = capability('login.test.md');
    const readConfirmationAnswer = vi.fn(async () => 'authorized' as const);
    configure({ result: batch({ commits: commits(pending) }), readConfirmationAnswer });
    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({ exitCode: 0 });
    expect(mocks.createTtyInteractivityCheck).not.toHaveBeenCalled();
    expect(readConfirmationAnswer).not.toHaveBeenCalled();
    expect(pending.commit).toHaveBeenCalledOnce();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({
        results: [expect.objectContaining({ application: 'applied', stopReason: 'settled' })],
      }),
    }));
  });

  it('refuses an unconfirmed non-interactive invocation without committing', async () => {
    const pending = capability('login.test.md');
    const readConfirmationAnswer = vi.fn(async () => 'authorized' as const);
    configure({ result: batch({ commits: commits(pending) }), readConfirmationAnswer, built: report(2) });
    await expect(runHealCommand(input())).resolves.toMatchObject({ exitCode: 2 });
    expect(readConfirmationAnswer).not.toHaveBeenCalled();
    expect(pending.commit).not.toHaveBeenCalled();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(ConfigInvalidError) }));
  });

  it.each([
    ['CI', true],
    ['non-CI non-interactive', false],
  ] as const)('refuses an aborted unconfirmed %s invocation after healing finishes', async (_name, isCI) => {
    const pending = capability('login.test.md');
    const controller = new AbortController();
    let resolveHeal!: (result: HealBatchResult) => void;
    const pendingHeal = new Promise<HealBatchResult>((resolve) => {
      resolveHeal = resolve;
    });
    const readConfirmationAnswer = vi.fn(async () => 'authorized' as const);
    configure({
      isCI,
      result: batch({ commits: commits(pending) }),
      readConfirmationAnswer,
      built: report(2),
    });
    mocks.heal.mockImplementationOnce(async () => pendingHeal);

    const command = runHealCommand(input({ signal: controller.signal }));
    await vi.waitFor(() => expect(mocks.heal).toHaveBeenCalledOnce());
    controller.abort();
    resolveHeal(batch({ commits: commits(pending) }));

    await expect(command).resolves.toMatchObject({ exitCode: 2 });
    expect(readConfirmationAnswer).not.toHaveBeenCalled();
    expect(pending.commit).not.toHaveBeenCalled();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(ConfigInvalidError) }));
  });

  it('commits every pending candidate after an interactive affirmative answer and reports the settled outcome', async () => {
    const first = capability('first.test.md');
    const second = capability('second.test.md');
    const healed = outcome({ results: [caseResult('first.test.md'), caseResult('second.test.md')] });
    const built = report(0);
    const readConfirmationAnswer = vi.fn(async (_commits: ReadonlyMap<string, HealCaseCommit>) => 'authorized' as const);
    configure({
      result: batch({ outcome: healed, commits: commits(first, second) }),
      interactive: true,
      readConfirmationAnswer,
      built,
    });

    await expect(runHealCommand(input())).resolves.toEqual(built);
    expect(readConfirmationAnswer).toHaveBeenCalledOnce();
    const candidates = readConfirmationAnswer.mock.calls[0]?.[0];
    expect(candidates?.size).toBe(2);
    expect([...candidates!.entries()]).toEqual([
      ['/workspace/tests/first.test.md', { file: '/workspace/tests/first.test.md', healingSummary: 'Repair first.test.md' }],
      ['/workspace/tests/second.test.md', { file: '/workspace/tests/second.test.md', healingSummary: 'Repair second.test.md' }],
    ]);
    expect(first.commit).toHaveBeenCalledOnce();
    expect(second.commit).toHaveBeenCalledOnce();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({
        results: [
          expect.objectContaining({ id: first.file, application: 'applied', stopReason: 'settled' }),
          expect.objectContaining({ id: second.file, application: 'applied', stopReason: 'settled' }),
        ],
      }),
    }));
  });

  it('forwards the mocked report builder exit code after a mid-read interruption', async () => {
    const pending = capability('login.test.md');
    const controller = new AbortController();
    const readConfirmationAnswer = vi.fn(async (_commits: ReadonlyMap<string, HealCaseCommit>, signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      return 'interrupted' as const;
    });
    configure({ result: batch({ commits: commits(pending) }), interactive: true, readConfirmationAnswer });

    // This exercises call forwarding; the mocked exit code is not the public interruption contract.
    await expect(runHealCommand(input({ signal: controller.signal }))).resolves.toMatchObject({ exitCode: 0 });

    expect(readConfirmationAnswer).toHaveBeenCalledWith(expect.any(Map), controller.signal);
    expect(pending.commit).not.toHaveBeenCalled();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({
        interrupted: true,
        results: [expect.objectContaining({ application: 'not-applied-interrupted', stopReason: 'settled' })],
      }),
    }));
  });

  it('settles an interactive decline without committing', async () => {
    const pending = capability('login.test.md');
    const unchanged = outcome({ results: [caseResult('login.test.md')] });
    const built = report(0);
    const readConfirmationAnswer = vi.fn(async (_commits: ReadonlyMap<string, HealCaseCommit>) => 'declined' as const);
    configure({ result: batch({ outcome: unchanged, commits: commits(pending) }), interactive: true, readConfirmationAnswer, built });

    await expect(runHealCommand(input())).resolves.toEqual(built);
    expect(readConfirmationAnswer).toHaveBeenCalledOnce();
    const candidates = readConfirmationAnswer.mock.calls[0]?.[0];
    expect(candidates?.size).toBe(1);
    expect([...candidates!.entries()]).toEqual([
      ['/workspace/tests/login.test.md', { file: '/workspace/tests/login.test.md', healingSummary: 'Repair login.test.md' }],
    ]);
    expect(pending.commit).not.toHaveBeenCalled();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({
        results: [expect.objectContaining({ application: 'declined', stopReason: 'settled' })],
      }),
    }));
  });

  it('reports exit 1 for an interactive decline over a healed pending commit with the real report builder', async () => {
    const pending = { ...capability('healed.test.md'), proposalChanges: () => [loginReplacement] } as unknown as HealCaseCommit;
    const healed = outcome({ results: [caseResult('healed.test.md', { durationMs: 1 })] });
    configure({ result: batch({ outcome: healed, commits: commits(pending) }), interactive: true, readConfirmationAnswer: vi.fn(async () => 'declined' as const) });
    await useActualBuildHealReport();

    await expect(runHealCommand(input())).resolves.toMatchObject({
      exitCode: 1,
      envelope: expect.objectContaining({
        results: [expect.objectContaining({ application: 'declined',
          repairProposal: { application: 'none', changes: [], explanationCode: 'declined' } })],
      }),
    });
    expect(pending.commit).not.toHaveBeenCalled();
  });

  it('reports exit 1 for an interactive decline over a partially-healed pending commit with the real report builder', async () => {
    const pending = capability('partial.test.md');
    const partial = outcome({ results: [caseResult('partial.test.md', { repairOutcome: 'partially-healed', durationMs: 1 })] });
    configure({ result: batch({ outcome: partial, commits: commits(pending) }), interactive: true, readConfirmationAnswer: vi.fn(async () => 'declined' as const) });
    await useActualBuildHealReport();

    await expect(runHealCommand(input())).resolves.toMatchObject({
      exitCode: 1,
      envelope: expect.objectContaining({
        results: [expect.objectContaining({ repairOutcome: 'partially-healed', application: 'declined' })],
      }),
    });
    expect(pending.commit).not.toHaveBeenCalled();
  });

  it.each([
    ['default flags + non-interactive', {}, false, false],
    ['--yes + non-interactive', { yes: true }, false, false],
    ['--dry-run', { dryRun: true }, false, false],
    ['interactive reader available', {}, true, false],
    ['CI non-interactive', {}, false, true],
  ] as const)('skips confirmation for an empty commits map with %s', async (_name, flags, interactive, isCI) => {
    const unchanged = outcome({ results: [caseResult('unchanged.test.md', { repairOutcome: 'no-changes-needed' })] });
    const readConfirmationAnswer = vi.fn(async () => 'authorized' as const);
    configure({ result: batch({ outcome: unchanged, commits: new Map() }), isCI, interactive, readConfirmationAnswer });
    await expect(runHealCommand(input(flags))).resolves.toMatchObject({ exitCode: 0 });
    expect(mocks.createTtyInteractivityCheck).not.toHaveBeenCalled();
    expect(readConfirmationAnswer).not.toHaveBeenCalled();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({
        results: [expect.objectContaining({ application: 'no-artifact-change', stopReason: 'settled' })],
      }),
    }));
  });

  it('reports an invariant failure when a non-dry-run healed result lacks its required commit capability', async () => {
    configure({ result: batch({ commits: new Map() }) });
    await useActualBuildHealReport();

    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({
      exitCode: 3,
      envelope: expect.objectContaining({
        results: [],
        errors: [expect.objectContaining({
          scope: 'run',
          code: 'UNEXPECTED_CRASH',
          message: 'Healing settlement invariant failed: commit capabilities do not match commit-capable measured cases',
        })],
      }),
    });
  });

  it('reports an invariant failure when an authorized commit-capable case has no settlement', async () => {
    const pending = capability('missing-settlement.test.md');
    const pendingCommits = commits(pending);
    Object.defineProperty(pendingCommits, Symbol.iterator, { value: function* (): IterableIterator<never> {} });
    configure({ result: batch({ outcome: outcome({ results: [caseResult('missing-settlement.test.md')] }), commits: pendingCommits }) });
    await useActualBuildHealReport();

    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({
      exitCode: 3,
      envelope: expect.objectContaining({
        results: [],
        errors: [expect.objectContaining({
          scope: 'run',
          code: 'UNEXPECTED_CRASH',
          message: 'Healing settlement invariant failed: authorized healed case lacks a commit settlement: /workspace/tests/missing-settlement.test.md',
        })],
      }),
    });
  });

  it.each([
    ['dry-run', input({ dryRun: true }), false, undefined],
    ['declined', input(), true, 'declined'],
    ['interrupted', input(), true, 'interrupted'],
  ] as const)('reports an invariant failure when %s lacks a commit capability for a measured repair', async (_name, commandInput, interactive, answer) => {
    const onlyCapability = capability('first.test.md');
    const measured = outcome({ results: [caseResult('first.test.md'), caseResult('second.test.md', { repairOutcome: 'partially-healed' })] });
    configure({
      result: batch({ outcome: measured, commits: commits(onlyCapability) }),
      interactive,
      readConfirmationAnswer: vi.fn(async () => answer ?? 'authorized'),
    });
    await useActualBuildHealReport();

    await expect(runHealCommand(commandInput)).resolves.toMatchObject({
      exitCode: 3,
      envelope: expect.objectContaining({
        results: [],
        errors: [expect.objectContaining({
          scope: 'run',
          code: 'UNEXPECTED_CRASH',
          message: 'Healing settlement invariant failed: commit capabilities do not match commit-capable measured cases',
        })],
      }),
    });
    expect(onlyCapability.commit).not.toHaveBeenCalled();
  });

  it('reports an invariant failure for an unknown authorized settlement outcome', async () => {
    const pending = capability('unknown-settlement.test.md', {
      outcome: 'unknown',
    } as unknown as HealCommitOutcome);
    configure({ result: batch({ outcome: outcome({ results: [caseResult('unknown-settlement.test.md')] }), commits: commits(pending) }) });
    await useActualBuildHealReport();

    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({
      exitCode: 3,
      envelope: expect.objectContaining({
        results: [],
        errors: [expect.objectContaining({
          scope: 'run',
          code: 'UNEXPECTED_CRASH',
          message: 'Healing settlement invariant failed: unknown settlement outcome: unknown',
        })],
      }),
    });
  });

  it('requires --yes for a pending commit capability in non-interactive CI', async () => {
    const pending = capability('healable.test.md');
    const healable = outcome({ results: [caseResult('healable.test.md')] });
    configure({ result: batch({ outcome: healable, commits: commits(pending) }), isCI: true, interactive: false, built: report(2) });

    await expect(runHealCommand(input())).resolves.toMatchObject({ exitCode: 2 });
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(ConfigInvalidError) }));
    expect(pending.commit).not.toHaveBeenCalled();
  });

  it('commits only terminal cases after --yes when cancellation skipped a later case', async () => {
    const completed = capability('completed.test.md');
    const healed = outcome({ results: [caseResult('completed.test.md')], skipped: [{ file: '/workspace/tests/interrupted.test.md' }], interrupted: true });
    const controller = new AbortController();
    let resolveHeal!: (result: HealBatchResult) => void;
    const pendingHeal = new Promise<HealBatchResult>((resolve) => {
      resolveHeal = resolve;
    });
    const readConfirmationAnswer = vi.fn(async () => 'authorized' as const);
    configure({ result: batch({ outcome: healed, commits: commits(completed) }), readConfirmationAnswer, built: report(3) });
    mocks.heal.mockImplementationOnce(async () => pendingHeal);
    const command = runHealCommand(input({ yes: true, signal: controller.signal }));
    await vi.waitFor(() => expect(mocks.heal).toHaveBeenCalledOnce());
    controller.abort();
    resolveHeal(batch({ outcome: healed, commits: commits(completed) }));

    await expect(command).resolves.toMatchObject({ exitCode: 3 });
    expect(readConfirmationAnswer).not.toHaveBeenCalled();
    expect(completed.commit).toHaveBeenCalledOnce();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({
        interrupted: true,
        results: [expect.objectContaining({ application: 'applied', stopReason: 'settled' })],
      }),
    }));
  });

  it('treats interactive cancellation before confirmation as interrupted with no writes', async () => {
    const pending = capability('completed.test.md');
    const healed = outcome({ results: [caseResult('completed.test.md')], skipped: [{ file: '/workspace/tests/later.test.md' }], interrupted: true });
    const controller = new AbortController();
    let resolveHeal!: (result: HealBatchResult) => void;
    const pendingHeal = new Promise<HealBatchResult>((resolve) => {
      resolveHeal = resolve;
    });
    const readConfirmationAnswer = vi.fn(async () => 'declined' as const);
    configure({ result: batch({ outcome: healed, commits: commits(pending) }), interactive: true, readConfirmationAnswer, built: report(3) });
    mocks.heal.mockImplementationOnce(async () => pendingHeal);
    const command = runHealCommand(input({ signal: controller.signal }));
    await vi.waitFor(() => expect(mocks.heal).toHaveBeenCalledOnce());
    controller.abort();
    resolveHeal(batch({ outcome: healed, commits: commits(pending) }));

    await expect(command).resolves.toMatchObject({ exitCode: 3 });
    expect(readConfirmationAnswer).not.toHaveBeenCalled();
    expect(pending.commit).not.toHaveBeenCalled();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({
        interrupted: true,
        results: [expect.objectContaining({ application: 'not-applied-interrupted', stopReason: 'settled' })],
      }),
    }));
  });

  it('settles every authorized commit after cancellation begins during settlement', async () => {
    const controller = new AbortController();
    const first = capability('first.test.md'); const second = capability('second.test.md');
    let releaseFirst!: (result: HealCommitOutcome) => void;
    let firstSettled = false;
    let secondSettled = false;
    const firstResult = new Promise<HealCommitOutcome>((resolve) => {
      releaseFirst = (result) => { firstSettled = true; resolve(result); };
    });
    vi.mocked(first.commit).mockImplementation(() => { controller.abort(); return firstResult; });
    vi.mocked(second.commit).mockImplementation(async () => { secondSettled = true; return { outcome: 'committed' }; });
    configure({
      result: batch({
        outcome: outcome({ results: [caseResult('first.test.md'), caseResult('second.test.md')] }),
        commits: commits(first, second),
      }),
    });
    const command = runHealCommand(input({ yes: true, signal: controller.signal }));
    void command.catch(() => undefined);
    await vi.waitFor(() => expect(first.commit).toHaveBeenCalledOnce());
    expect(mocks.buildHealReport).not.toHaveBeenCalled();
    releaseFirst({ outcome: 'committed' });
    await expect(command).resolves.toMatchObject({ exitCode: 0 });
    expect(first.commit).toHaveBeenCalledOnce();
    expect(second.commit).toHaveBeenCalledOnce();
    expect(firstSettled).toBe(true);
    expect(secondSettled).toBe(true);
    expect(mocks.buildHealReport).toHaveBeenCalledOnce();
  });

  it('keeps the interrupted, failed, and committed cases isolated in one authorized batch', async () => {
    const partiallyWritten: ('plan' | 'grounding')[] = ['plan', 'grounding'];
    const originalErrorPartiallyWritten: ('plan' | 'grounding')[] = ['grounding'];
    const commitFailure = new FsIoError('grounding write failed', {
      operation: 'write-grounding',
      partiallyWritten: originalErrorPartiallyWritten,
    });
    const failed = capability('failed.test.md', {
      outcome: 'failed',
      error: commitFailure,
      partiallyWritten,
    });
    const succeeded = capability('committed.test.md');
    const healed = outcome({
      results: [caseResult('failed.test.md'), caseResult('committed.test.md')],
      skipped: [{ file: '/workspace/tests/interrupted-stage3.test.md' }],
      interrupted: true,
    });
    configure({ result: batch({ outcome: healed, commits: commits(failed, succeeded) }), built: report(3) });
    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({ exitCode: 3 });
    partiallyWritten.length = 0;
    const settlementReportInput = mocks.buildHealReport.mock.calls[0]?.[0] as {
      readonly outcome: { readonly errors: readonly { readonly error: FsIoError }[] };
    };
    const wrappedSettlementError = settlementReportInput.outcome.errors[0]?.error;
    expect(commitFailure.details?.partiallyWritten).toBe(originalErrorPartiallyWritten);
    expect(commitFailure.details?.partiallyWritten).toEqual(['grounding']);
    expect(wrappedSettlementError?.details?.partiallyWritten).not.toBe(originalErrorPartiallyWritten);
    expect(wrappedSettlementError?.details?.partiallyWritten).not.toBe(partiallyWritten);
    expect(failed.commit).toHaveBeenCalledOnce();
    expect(succeeded.commit).toHaveBeenCalledOnce();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({
        results: [
          expect.objectContaining({
            id: failed.file,
            application: 'partially-applied',
            stopReason: 'settled',
          }),
          expect.objectContaining({
            id: succeeded.file,
            application: 'applied',
            stopReason: 'settled',
          }),
        ],
        errors: [expect.objectContaining({
          file: failed.file,
          error: expect.objectContaining({
            kind: 'fs-io-error',
            message: 'Healing artifacts could not be committed after persisting plan and grounding.',
            details: { operation: 'write-grounding', partiallyWritten: ['plan', 'grounding'] },
            cause: commitFailure,
          }),
        })],
        skipped: [{ file: '/workspace/tests/interrupted-stage3.test.md' }],
        interrupted: true,
      }),
    }));
  });

  const caughtPartiallyWritten: ('plan' | 'grounding')[] = ['plan'];
  it.each([
    {
      name: 'a generic error',
      commitFailure: new Error('rename failed'),
      expectedDetails: { partiallyWritten: [] },
      originalPartiallyWritten: undefined,
    },
    {
      name: 'an FsIoError with structured context',
      commitFailure: new FsIoError('rename failed', {
        operation: 'rename-plan',
        partiallyWritten: caughtPartiallyWritten,
      }),
      expectedDetails: { operation: 'rename-plan', partiallyWritten: [] },
      originalPartiallyWritten: caughtPartiallyWritten,
    },
  ])('wraps $name thrown by a commit attempt with authoritative empty partial-write evidence', async ({ commitFailure, expectedDetails, originalPartiallyWritten }) => {
    const failed = capability('thrown-commit.test.md');
    vi.mocked(failed.commit).mockRejectedValue(commitFailure);
    configure({
      result: batch({
        outcome: outcome({ results: [caseResult('thrown-commit.test.md')] }),
        commits: commits(failed),
      }),
      built: report(3),
    });

    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({ exitCode: 3 });
    const caughtReportInput = mocks.buildHealReport.mock.calls[0]?.[0] as {
      readonly outcome: { readonly errors: readonly { readonly error: FsIoError }[] };
    };
    const outerWrappedError = caughtReportInput.outcome.errors[0]?.error;
    if (originalPartiallyWritten !== undefined) {
      originalPartiallyWritten.push('grounding');
      expect(commitFailure).toBeInstanceOf(FsIoError);
      expect((commitFailure as FsIoError).details?.partiallyWritten).toBe(originalPartiallyWritten);
      expect((commitFailure as FsIoError).details?.partiallyWritten).toEqual(['plan', 'grounding']);
      expect(outerWrappedError?.cause).toBeInstanceOf(FsIoError);
      const innerWrappedError = outerWrappedError?.cause as FsIoError;
      expect(outerWrappedError?.details?.partiallyWritten).toEqual([]);
      expect(innerWrappedError.details?.partiallyWritten).toEqual([]);
      expect(outerWrappedError?.details?.partiallyWritten).not.toBe(innerWrappedError.details?.partiallyWritten);
    }

    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({
        results: [expect.objectContaining({ application: 'apply-failed', stopReason: 'settled' })],
        errors: [expect.objectContaining({
          file: failed.file,
          error: expect.objectContaining({
            kind: 'fs-io-error',
            message: 'Healing artifacts could not be committed after persisting no artifacts.',
            details: expectedDetails,
            cause: expect.objectContaining({
              kind: 'fs-io-error',
              message: 'Healing artifacts could not be committed after persisting no artifacts.',
              details: expectedDetails,
              cause: commitFailure,
            }),
          }),
        })],
      }),
    }));
  });

  it('keeps an apply-failed case with empty partial-write evidence', async () => {
    const failed = capability('failed-before-write.test.md', {
      outcome: 'failed',
      error: new FsIoError('plan write failed', { partiallyWritten: ['grounding'] }),
      partiallyWritten: [],
    });
    const partial = outcome({ results: [caseResult('failed-before-write.test.md', { repairOutcome: 'partially-healed', durationMs: 1 })] });
    configure({ result: batch({ outcome: partial, commits: commits(failed) }) });
    await useActualBuildHealReport();

    const output = await runHealCommand(input({ yes: true }));

    expect(output).toMatchObject({
      exitCode: 3,
      envelope: expect.objectContaining({
        summary: expect.objectContaining({ errored: 1 }),
        results: [expect.objectContaining({
          id: 'tests/failed-before-write.test.md',
          repairOutcome: 'partially-healed',
          application: 'apply-failed',
          stopReason: 'settled',
        })],
        errors: [expect.objectContaining({
          scope: 'case',
          code: 'FS_IO_ERROR',
          caseId: 'tests/failed-before-write.test.md',
          details: { partiallyWritten: [] },
          message: 'Healing artifacts could not be committed after persisting no artifacts.',
        })],
      }),
    });
    expect(failed.commit).toHaveBeenCalledOnce();
  });

  it('preserves an integrity commit refusal as apply-failed without reclassifying it as FsIoError', async () => {
    const cause = new IntegrityViolationError('plan changed after preflight', { mismatched: ['plan'] });
    const failed = capability('integrity-refusal.test.md', {
      outcome: 'failed',
      error: cause,
      partiallyWritten: [],
    });
    configure({ result: batch({ outcome: outcome({ results: [caseResult('integrity-refusal.test.md')] }), commits: commits(failed) }) });
    await useActualBuildHealReport();

    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({
      exitCode: 4,
      envelope: expect.objectContaining({
        results: [expect.objectContaining({ application: 'apply-failed' })],
      }),
    });
    const settled = (mocks.buildHealReport.mock.calls[0]?.[0] as { readonly outcome: HealOutcome }).outcome.errors[0]?.error;
    expect(settled).toBeInstanceOf(IntegrityViolationError);
    expect(settled).toMatchObject({ cause, details: { mismatched: ['plan'], partiallyWritten: [] } });
  });

  it('reports a Stage-2 candidate replay integrity violation as one errored case with exit code 4', async () => {
    const file = '/workspace/tests/stage2-integrity.test.md';
    const violation = new IntegrityViolationError('Stage-2 candidate replay escaped containment.');
    const integrityOutcome: HealOutcome = {
      results: [],
      errors: [{ file, error: violation }],
      noTestsFound: false,
      listed: [],
      skipped: [],
      interrupted: false,
    };
    configure({ result: { outcome: integrityOutcome, commits: new Map() } });
    await useActualBuildHealReport();

    const output = await runHealCommand(input({ yes: true }));

    expect(output).toMatchObject({
      exitCode: 4,
      envelope: {
        summary: { errored: 1 },
        errors: [expect.objectContaining({ scope: 'case', code: 'INTEGRITY_VIOLATION', caseId: 'tests/stage2-integrity.test.md' })],
      },
    });
    expect(output.envelope.results).toEqual([]);
  });

  it('uses settlement partial-write evidence for a partially-applied public report', async () => {
    const failed = capability('failed-after-plan-write.test.md', {
      outcome: 'failed',
      error: new FsIoError('grounding write failed', { partiallyWritten: ['grounding'] }),
      partiallyWritten: ['plan'],
    });
    const partial = outcome({ results: [caseResult('failed-after-plan-write.test.md', { repairOutcome: 'partially-healed', durationMs: 1 })] });
    configure({ result: batch({ outcome: partial, commits: commits(failed) }) });
    await useActualBuildHealReport();

    const output = await runHealCommand(input({ yes: true }));

    expect(output).toMatchObject({
      exitCode: 3,
      envelope: expect.objectContaining({
        summary: expect.objectContaining({ errored: 1 }),
        results: [expect.objectContaining({
          id: 'tests/failed-after-plan-write.test.md',
          repairOutcome: 'partially-healed',
          application: 'partially-applied',
          stopReason: 'settled',
        })],
        errors: [expect.objectContaining({
          scope: 'case',
          code: 'FS_IO_ERROR',
          caseId: 'tests/failed-after-plan-write.test.md',
          details: { partiallyWritten: ['plan'] },
          message: 'Healing artifacts could not be committed after persisting plan.',
        })],
      }),
    });
    expect(failed.commit).toHaveBeenCalledOnce();
  });

  it('reports an invariant failure for malformed failed settlement evidence', async () => {
    const failed = capability('malformed-failure.test.md', {
      outcome: 'failed',
      error: new FsIoError('write failed'),
      partiallyWritten: 'plan',
    } as unknown as HealCommitOutcome);
    configure({ result: batch({ outcome: outcome({ results: [caseResult('malformed-failure.test.md')] }), commits: commits(failed) }) });
    await useActualBuildHealReport();

    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({
      exitCode: 3,
      envelope: expect.objectContaining({
        results: [],
        errors: [expect.objectContaining({
          scope: 'run',
          code: 'UNEXPECTED_CRASH',
          message: 'Healing settlement invariant failed: malformed failed settlement for /workspace/tests/malformed-failure.test.md',
        })],
      }),
    });
  });

  it('settles a multi-case interactive decline without committing any candidate', async () => {
    const first = capability('first.test.md');
    const second = capability('second.test.md');
    const healed = outcome({ results: [caseResult('first.test.md', { durationMs: 1 }), caseResult('second.test.md', { durationMs: 1 })] });
    configure({ result: batch({ outcome: healed, commits: commits(first, second) }), interactive: true, readConfirmationAnswer: vi.fn(async () => 'declined' as const) });
    await useActualBuildHealReport();

    await expect(runHealCommand(input())).resolves.toMatchObject({
      exitCode: 1,
      envelope: expect.objectContaining({
        summary: expect.objectContaining({ failed: 2 }),
        errors: [],
        results: [
          expect.objectContaining({ id: 'tests/first.test.md', application: 'declined', stopReason: 'settled' }),
          expect.objectContaining({ id: 'tests/second.test.md', application: 'declined', stopReason: 'settled' }),
        ],
      }),
    });
    expect(first.commit).not.toHaveBeenCalled();
    expect(second.commit).not.toHaveBeenCalled();
  });

  it('treats confirmation interruption as a run interruption without committing pending candidates', async () => {
    const pending = capability('interrupted.test.md');
    const healed = outcome({ results: [caseResult('interrupted.test.md', { durationMs: 1 })] });
    configure({ result: batch({ outcome: healed, commits: commits(pending) }), interactive: true, readConfirmationAnswer: vi.fn(async () => 'interrupted' as const) });
    await useActualBuildHealReport();

    await expect(runHealCommand(input())).resolves.toMatchObject({
      exitCode: 3,
      envelope: expect.objectContaining({
        errors: [expect.objectContaining({ scope: 'run', code: 'INTERRUPTED' })],
        results: [expect.objectContaining({ id: 'tests/interrupted.test.md', application: 'not-applied-interrupted', stopReason: 'settled' })],
      }),
    });
    expect(pending.commit).not.toHaveBeenCalled();
  });

  it('rounds only command duration before reporting and preserves fractional case duration', async () => {
    const fractional = caseResult('fractional.test.md', { repairOutcome: 'no-changes-needed', durationMs: 1.6 });
    configure({ result: batch({ outcome: outcome({ results: [fractional] }), commits: new Map() }), monotonic: [10, 12.6] });
    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({ exitCode: 0 });
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({ durationMs: 3, outcome: expect.objectContaining({ results: [expect.objectContaining({ durationMs: 1.6 })] }) }));
  });

  it('finalizes the completed heal report against the resolved project root', async () => {
    const built = report(0);
    configure({ built });

    await runHealCommand(input({ yes: true }));

    expect(mocks.finalizeReportEnvelope).toHaveBeenCalledExactlyOnceWith(built.envelope, '/workspace');
  });

  it('finalizes a configuration-load failure using cwd as its project-root fallback', async () => {
    await useActualBuildHealReport();
    mocks.loadConfig.mockRejectedValue(new ConfigInvalidError('invalid config'));

    await runHealCommand(input({ cwd: '/workspace/fallback' }));

    expect(mocks.finalizeReportEnvelope).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ command: 'heal' }),
      '/workspace/fallback',
    );
  });

  it('finalizes completed heal evidence with rounded duration and portable paths', async () => {
    const projectRoot = '/workspace/project';
    const built = reportWithExecutionEvidence(projectRoot);
    configure({
      result: batch({
        outcome: outcome({ results: [caseResult('login.test.md', { repairOutcome: 'no-changes-needed' })] }),
        commits: new Map(),
      }),
      config: { ...CONFIG, projectRoot },
      built,
    });

    const output = await runHealCommand(input({ cwd: `${projectRoot}/nested`, yes: true }));

    expect(output.envelope.results[0]).toMatchObject({
      id: 'tests/login.test.md',
      file: 'tests/login.test.md',
      planFile: 'tests/login.ambercast.plan.json',
      durationMs: 2,
      steps: [expect.objectContaining({ screenshot: 'tests/.runs/evidence.png' })],
    });
    expect(output.envelope.errors[0]).toMatchObject({ caseId: 'tests/login.test.md' });
  });

  it('finalizes a post-config error report with the resolved project root', async () => {
    const projectRoot = '/workspace/project';
    const built = reportWithExecutionEvidence(projectRoot);
    configure({ config: { ...CONFIG, projectRoot }, built });
    mocks.heal.mockRejectedValue(new Error('heal failed'));

    const output = await runHealCommand(input({ cwd: `${projectRoot}/nested`, yes: true }));

    expect(output.envelope.results[0]).toMatchObject({
      planFile: 'tests/login.ambercast.plan.json',
      durationMs: 2,
      steps: [expect.objectContaining({ screenshot: 'tests/.runs/evidence.png' })],
    });
    expect(output.envelope.errors[0]).toMatchObject({ caseId: 'tests/login.test.md' });
  });

  it('uses cwd to finalize error evidence when config loading never resolves a root', async () => {
    const cwd = '/workspace/fallback';
    const built = reportWithExecutionEvidence(cwd);
    configure({ built });
    mocks.loadConfig.mockRejectedValue(new ConfigInvalidError('invalid config'));

    const output = await runHealCommand(input({ cwd }));

    expect(output.envelope.results[0]).toMatchObject({
      id: 'tests/login.test.md',
      planFile: 'tests/login.ambercast.plan.json',
      durationMs: 2,
      steps: [expect.objectContaining({ screenshot: 'tests/.runs/evidence.png' })],
    });
  });

  it('constructs progress reporting after config resolution with the injected stderr and closes it on success', async () => {
    const stderr = { write: vi.fn() } as unknown as NodeJS.WritableStream;
    configure();

    await runHealCommand(input({ stderr, yes: true }));

    expect(mocks.loadConfig.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createStderrProgressSink.mock.invocationCallOrder[0]!,
    );
    expect(mocks.createStderrProgressSink).toHaveBeenCalledExactlyOnceWith({
      command: 'heal',
      stderr,
      projectRoot: CONFIG.projectRoot,
      isCI: false,
      clock: mocks.createSystemClock.mock.results[0]?.value,
    });
    expect(mocks.closeProgressSink).toHaveBeenCalledOnce();
  });

  it('closes progress reporting when healing throws after the sink exists', async () => {
    configure({ built: report(3) });
    mocks.heal.mockRejectedValue(new Error('healing failed'));

    await expect(runHealCommand(input({ yes: true }))).resolves.toMatchObject({ exitCode: 3 });

    expect(mocks.createStderrProgressSink).toHaveBeenCalledOnce();
    expect(mocks.closeProgressSink).toHaveBeenCalledOnce();
    expect(mocks.buildHealReport).toHaveBeenCalledWith(expect.objectContaining({
      error: expect.any(Error),
    }));
  });

  it.each(['completed', 'error'] as const)('forces exit 3 when %s finalization returns the emergency singleton', async (branch) => {
    const built = report(0);
    configure({ built });
    if (branch === 'error') {
      mocks.loadConfig.mockRejectedValue(new ConfigInvalidError('invalid config'));
    }
    mocks.finalizeReportEnvelope.mockReturnValue(built.envelope);
    mocks.isEmergencyFinalizedEnvelope.mockReturnValue(true);

    await expect(runHealCommand(input({ yes: true }))).resolves.toEqual({
      exitCode: 3,
      envelope: built.envelope,
    });
  });
});

describe('prepareHeal TEST-A1 and TEST-A2', () => {
  const progressEvents: readonly RunEvent[] = [
    { type: 'ai-call', callId: 'heal-ai-1', file: '/workspace/tests/login.test.md', attempt: 1, attemptLimit: 1 },
    { type: 'ai-result', callId: 'heal-ai-1', durationMs: 2, outcome: 'ok' },
  ];

  function emitDuringMeasurement(result: HealBatchResult = batch()): void {
    mocks.heal.mockImplementation(async (deps: HealDeps) => {
      for (const event of progressEvents) deps.events.emit(event);
      return result;
    });
  }

  it('preserves the exact heal stderr bytes when no additional event sink is supplied (TEST-A1)', async () => {
    const chunks: string[] = [];
    const stderr = { write: vi.fn((chunk: string) => { chunks.push(chunk); return true; }) } as unknown as NodeJS.WritableStream;
    const { createStderrProgressSink } = await vi.importActual<typeof import('#adapters/system/stderr-progress-sink.js')>('#adapters/system/stderr-progress-sink.js');
    mocks.createStderrProgressSink.mockImplementation(createStderrProgressSink);
    emitDuringMeasurement();

    const preparation = await prepareHeal(input({ stderr }));
    preparation.preview();

    expect(mocks.createStderrProgressSink).toHaveBeenCalledExactlyOnceWith({
      command: 'heal', stderr, projectRoot: CONFIG.projectRoot, isCI: false,
      clock: mocks.createSystemClock.mock.results[0]?.value,
    });
    expect(chunks).toEqual(['heal tests/login.test.md: ai call 1/1\n']);
  });

  it('delivers measurement events to stderr and the injected sink in the same order without closing the injected sink (TEST-A1)', async () => {
    const injected = { emit: vi.fn(), close: vi.fn() } satisfies EventSink & { close: () => void };
    emitDuringMeasurement();

    await prepareHeal(input({ events: injected }));

    const stderrSink = mocks.createStderrProgressSink.mock.results[0]?.value as EventSink;
    expect(stderrSink.emit).toHaveBeenCalledTimes(progressEvents.length);
    expect(injected.emit).toHaveBeenCalledTimes(progressEvents.length);
    expect(injected.emit.mock.calls.map(([event]) => event)).toEqual(progressEvents);
    expect(injected.emit.mock.calls).toEqual((stderrSink.emit as ReturnType<typeof vi.fn>).mock.calls);
    expect(injected.close).not.toHaveBeenCalled();
  });

  it('keeps the preview unchanged when the injected sink throws on its first event (TEST-A1)', async () => {
    await useActualBuildHealReport();
    emitDuringMeasurement();
    const baseline = (await prepareHeal(input())).preview();
    const injected = {
      emit: vi.fn().mockImplementationOnce(() => { throw new Error('subscriber failed'); }),
      close: vi.fn(),
    } satisfies EventSink & { close: () => void };

    const preparation = await prepareHeal(input({ events: injected }));

    const preview = preparation.preview();
    expect(preview.exitCode).toEqual(baseline.exitCode);
    const { durationMs: _baselineDurationMs, ...baselineEnvelopeRest } = baseline.envelope;
    const { durationMs: _previewDurationMs, ...previewEnvelopeRest } = preview.envelope;
    expect(previewEnvelopeRest).toEqual(baselineEnvelopeRest);
    const stderrSink = mocks.createStderrProgressSink.mock.results[1]?.value as EventSink;
    const stderrCallsForThisRun = (stderrSink.emit as ReturnType<typeof vi.fn>).mock.calls.slice(-progressEvents.length);
    expect(stderrCallsForThisRun).toHaveLength(progressEvents.length);
    expect(injected.emit).toHaveBeenCalledTimes(progressEvents.length);
    expect(injected.emit.mock.calls).toEqual(stderrCallsForThisRun);
    expect(injected.close).not.toHaveBeenCalled();
  });

  it('returns the same preview twice without invoking a pending commit (TEST-A2-a)', async () => {
    const pending = capability('login.test.md');
    configure({ result: batch({ commits: commits(pending) }) });
    await useActualBuildHealReport();

    const preparation = await prepareHeal(input());
    const first = preparation.preview();
    const second = preparation.preview();

    expect(preparation.hasCommits).toBe(true);
    expect(preparation.cases).toEqual([{ caseId: pending.file, file: pending.file, healingSummary: pending.healingSummary }]);
    expect(first).toEqual(second);
    expect(first.envelope.results).toEqual([expect.objectContaining({ application: 'preview-only' })]);
    expect(pending.commit).not.toHaveBeenCalled();
  });

  it('applies an authorized commit once and keeps preview available afterward (TEST-A2-b)', async () => {
    const pending = capability('login.test.md');
    configure({ result: batch({ commits: commits(pending) }) });
    await useActualBuildHealReport();

    const preparation = await prepareHeal(input());
    const preview = preparation.preview();
    const settled = await preparation.settle('authorized');

    expect(pending.commit).toHaveBeenCalledOnce();
    expect(settled.envelope.results).toEqual([expect.objectContaining({ application: 'applied' })]);
    expect(preparation.preview()).toEqual(preview);
    await expect(preparation.settle('authorized')).rejects.toBeInstanceOf(UnexpectedCrashError);
    expect(pending.commit).toHaveBeenCalledOnce();
  });

  it('reports a declined commit with exit code 1 and no writes (TEST-A2-c)', async () => {
    const pending = capability('login.test.md');
    configure({ result: batch({ commits: commits(pending) }) });
    await useActualBuildHealReport();

    const settled = await (await prepareHeal(input())).settle('declined');

    expect(settled).toMatchObject({
      exitCode: 1,
      envelope: { results: [expect.objectContaining({ application: 'declined' })] },
    });
    expect(pending.commit).not.toHaveBeenCalled();
  });

  it('reports interruption without invoking a pending commit (TEST-A2-d)', async () => {
    const pending = capability('login.test.md');
    configure({ result: batch({ commits: commits(pending) }) });
    await useActualBuildHealReport();

    const settled = await (await prepareHeal(input())).settle('interrupted');

    expect(settled).toMatchObject({
      exitCode: 3,
      envelope: {
        results: [expect.objectContaining({ application: 'not-applied-interrupted' })],
        errors: [expect.objectContaining({ scope: 'run', code: 'INTERRUPTED' })],
      },
    });
    expect(pending.commit).not.toHaveBeenCalled();
  });

  it('maps a measurement failure to a zero-commit preview and not-required settlement (TEST-A2-e)', async () => {
    const pending = capability('login.test.md');
    configure({ result: batch({ commits: commits(pending) }) });
    await useActualBuildHealReport();
    mocks.heal.mockRejectedValue(new Error('measurement failed'));

    const preparation = await prepareHeal(input());
    const preview = preparation.preview();
    const settled = await preparation.settle('authorized');

    expect(preparation.hasCommits).toBe(false);
    expect(preparation.cases).toEqual([]);
    expect(preview).toMatchObject({
      exitCode: 3,
      envelope: { errors: [expect.objectContaining({ code: 'UNEXPECTED_CRASH' })] },
    });
    expect(settled).toEqual(preview);
    expect(pending.commit).not.toHaveBeenCalled();
  });

  it('consumes settlement synchronously before the first settlement promise resolves (TEST-A2)', async () => {
    const pending = capability('login.test.md');
    configure({ result: batch({ commits: commits(pending) }) });
    await useActualBuildHealReport();
    const preparation = await prepareHeal(input());

    const first = preparation.settle('authorized');
    const second = preparation.settle('declined');

    await expect(second).rejects.toBeInstanceOf(UnexpectedCrashError);
    await expect(first).resolves.toMatchObject({
      envelope: { results: [expect.objectContaining({ application: 'applied' })] },
    });
    expect(pending.commit).toHaveBeenCalledOnce();
  });

  it('applies an authorized settlement prepared with dryRun enabled (TEST-A2)', async () => {
    const pending = capability('login.test.md');
    configure({ result: batch({ commits: commits(pending) }) });
    await useActualBuildHealReport();

    const preparation = await prepareHeal(input({ dryRun: true }));
    const settled = await preparation.settle('authorized');

    expect(pending.commit).toHaveBeenCalledOnce();
    expect(settled.envelope.results).toEqual([expect.objectContaining({ application: 'applied' })]);
  });

  it('reports a rejected commit per case and still applies the next case (TEST-A2)', async () => {
    const failed = capability('failed.test.md');
    vi.mocked(failed.commit).mockRejectedValue(new Error('rename failed'));
    const succeeded = capability('committed.test.md');
    configure({ result: batch({
      outcome: outcome({ results: [caseResult('failed.test.md'), caseResult('committed.test.md')] }),
      commits: commits(failed, succeeded),
    }) });
    await useActualBuildHealReport();

    const preparation = await prepareHeal(input());
    const settlement = preparation.settle('authorized');

    await expect(settlement).resolves.toMatchObject({
      envelope: {
        results: [
          expect.objectContaining({ id: 'tests/failed.test.md', application: 'apply-failed' }),
          expect.objectContaining({ id: 'tests/committed.test.md', application: 'applied' }),
        ],
        errors: [expect.objectContaining({
          scope: 'case', code: 'FS_IO_ERROR', caseId: 'tests/failed.test.md',
        })],
      },
    });
    expect(failed.commit).toHaveBeenCalledOnce();
    expect(succeeded.commit).toHaveBeenCalledOnce();
  });

  it('fixes preview duration at measurement even when first read follows settlement (TEST-A2)', async () => {
    const pending = capability('login.test.md');
    configure({ result: batch({ commits: commits(pending) }), monotonic: [10, 12] });
    await useActualBuildHealReport();
    const preparation = await prepareHeal(input());
    const clock = mocks.createSystemClock.mock.results[0]?.value as { monotonicMs: ReturnType<typeof vi.fn> };
    clock.monotonicMs.mockReturnValue(110);

    const settled = await preparation.settle('authorized');
    const preview = preparation.preview();

    expect(settled.envelope.durationMs).toBe(100);
    expect(preview.envelope.durationMs).toBe(2);
    expect(pending.commit).toHaveBeenCalledOnce();
  });

  it('does not commit during measurement even with yes enabled (TEST-A2)', async () => {
    const pending = capability('login.test.md');
    configure({ result: batch({ commits: commits(pending) }) });

    const preparation = await prepareHeal(input({ yes: true }));

    expect(preparation.hasCommits).toBe(true);
    expect(pending.commit).not.toHaveBeenCalled();
  });
});
