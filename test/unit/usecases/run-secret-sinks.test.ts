import { access, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createCodexCliExecutor } from '#adapters/ai/codex-cli/index.js';
import { createClaudeCodeCliExecutor } from '#adapters/ai/claude-code-cli/index.js';
import { createStderrProgressSink } from '#adapters/system/stderr-progress-sink.js';
import { createMcpProgressSink } from '#adapters/mcp/progress-sink.js';
import { createSpawnCommandRunner } from '#adapters/ai/shared/command-runner.js';
import { typedJsonSchema } from '#core/ai/typed-json-schema.js';
import { createCallIdAllocator } from '#core/ai/call-id-allocator.js';
import { promptTemplateFingerprint } from '#core/ai/prompt-envelope.js';
import { AiExecutorUnavailableError } from '#core/errors/ai-executor-unavailable-error.js';
import { IntegrityViolationError } from '#core/errors/integrity-violation-error.js';
import { computeAccessibilityFingerprint } from '#core/ir/fingerprint.js';
import { computeInputsDigest, computeIntentDigest, computePlanDigest } from '#core/ir/digest.js';
import { planProducerBundleFingerprint } from '#core/ai/plan-producer-bundle.js';
import { toCanonicalArtifactText } from '#core/ir/canonical-json.js';
import {
  GroundingDocument,
  type ElementRef,
  type Fingerprint,
  type JsonValueT,
  type PlanDocument,
  type Step,
  type TraceAssert,
} from '#core/ir/schema.js';
import { normalizeTestMd } from '#core/ir/normalize.js';
import { createLayoutResolver } from '#core/layout/resolve.js';
import type {
  AiActionController,
  AiExecutor,
  InstructionCoveredAiAgenticRequest,
} from '#ports/ai.js';
import type { BrowserSession } from '#ports/browser.js';
import type { StorageAdapter } from '#ports/storage.js';
import type { SecretsProvider } from '#ports/system.js';
import { generate, type GenerateDeps, type GenerateOptions } from '#usecases/generate.js';
import { run, type RunDeps, type RunOptions } from '#usecases/run.js';
import { validateCommittedInstructionCoverage } from '#usecases/instruction-coverage-policy.js';
import { buildRunReport } from '#usecases/run-report.js';
import { finalizeReportEnvelope, isEmergencyFinalizedEnvelope } from '#usecases/report-finalization.js';
import { baseUrlSecretPolicy } from '../../doubles/base-url-secret-policy.js';
import { boundTarget } from '../../doubles/bound-target.js';
import { createFakeAiExecutor } from '../../doubles/fake-ai-executor.js';
import { createFakeUiExecutor } from '../../doubles/fake-ui-executor.js';
import {
  createFakeBrowserSession as createRawFakeBrowserSession,
  elementRefKey,
  type FakeBrowserSessionOptions,
  type FakeBrowserSessionEntry,
} from '../../doubles/fake-browser-session.js';
import { createFixedClock } from '../../doubles/create-fixed-clock.js';
import { createInMemoryStorage } from '../../doubles/create-in-memory-storage.js';
import { createFakeSecretsProvider } from '../../doubles/fake-secrets-provider.js';
import { createRecordingEventSink } from '../../doubles/create-recording-event-sink.js';
import { createFakeCommandRunner } from '../../doubles/create-fake-command-runner.js';

const TEST_DIR = '/workspace/tests';
const RUNS_DIR = '/workspace/tests/.runs';
const TARGETS = { web: { baseUrl: 'https://example.test', executor: { kind: 'playwright', browser: 'chromium' } } } as const;
const RESOLVED_TARGETS = { web: { ...TARGETS.web, healReplayIsolation: 'stateful' as const, resolveTimeoutMs: 5000 } } as const;
const PROMPT = '# Sign in\n\nWhen I submit valid credentials, I reach the dashboard.\n';
const QUOTED_PROMPT = `${PROMPT}Click "submit" and inspect "Password".\n`;
const SECRET_REF = '{{secrets.AMBERCAST_SECRET_DUMMY}}';
const SECRET_VALUE = 'sk-AMBERCAST_SECRET_DUMMY';
const SUCCESS_CRITERION_ID = 'dashboard-reached';
const SUCCESS_SOURCE_SPAN = { startLine: 3, startColumn: 1, endLine: 3, endColumn: 56 } as const;
const FINGERPRINT: Fingerprint = { algorithm: 'a11y-neighborhood-v2', hash: 'a'.repeat(64) };
const EMAIL: ElementRef = { strategy: 'accessibility', role: 'textbox', name: 'Email' };
const PASSWORD: ElementRef = { strategy: 'accessibility', role: 'textbox', name: 'Password' };
const SUBMIT: ElementRef = { strategy: 'accessibility', role: 'button', name: 'Submit' };
const PASSWORD_INTENT = { description: 'Password textbox', roleHint: 'textbox', sourceSpan: SUCCESS_SOURCE_SPAN };
const SUBMIT_INTENT = { description: 'Submit button', roleHint: 'button', sourceSpan: { startLine: 4, startColumn: 1, endLine: 4, endColumn: 39 }, quote: { text: 'submit', sourceSpan: { startLine: 4, startColumn: 8, endLine: 4, endColumn: 14 } } };
const PASSWORD_QUOTED_INTENT = { ...PASSWORD_INTENT, sourceSpan: { startLine: 4, startColumn: 1, endLine: 4, endColumn: 39 }, quote: { text: 'Password', sourceSpan: { startLine: 4, startColumn: 29, endLine: 4, endColumn: 37 } } };
const RUN_OPTIONS: RunOptions = { files: [], resolve: true, updateCache: false, allowEmpty: false, list: false, stale: 'fail' };
const GENERATE_OPTIONS: GenerateOptions = {
  files: [],
  force: false,
  maxAttempts: 1,
  dryRun: false,
  allowEmpty: false,
  list: false,
};

function createFakeBrowserSession(
  entries: Map<string, FakeBrowserSessionEntry>,
  options: FakeBrowserSessionOptions = {},
) {
  return createRawFakeBrowserSession(entries, {
    baseUrl: TARGETS.web.baseUrl,
    currentUrl: TARGETS.web.baseUrl,
    ...options,
  });
}

interface RecordingStorage {
  readonly storage: StorageAdapter;
  readonly writes: Array<{ readonly path: string; readonly text: string }>;
}

interface RunScenario {
  readonly deps: RunDeps;
  readonly recordingStorage: RecordingStorage;
}

function createRecordingStorage(): RecordingStorage {
  const backing = createInMemoryStorage();
  const writes: Array<{ path: string; text: string }> = [];

  return {
    writes,
    storage: {
      ...backing,
      async writeText(path, text) {
        writes.push({ path, text });
        return backing.writeText(path, text);
      },
    },
  };
}

function liveEntries(
  refs: readonly ElementRef[],
  currentFingerprint: Fingerprint = FINGERPRINT,
): Map<string, FakeBrowserSessionEntry> {
  return new Map(refs.map((ref) => [elementRefKey(ref), { exists: true, currentFingerprint }]));
}

function elementGrounding(stepIds: readonly ('fill-secret' | 'click-submit')[], fingerprint: Fingerprint = FINGERPRINT): GroundingDocument['entries'] {
  return Object.fromEntries(stepIds.map((id) => [id, {
    kind: 'element', locator: id === 'fill-secret' ? PASSWORD : SUBMIT, fingerprint,
    intentDigest: computeIntentDigest({ stepKind: 'action', operation: id === 'fill-secret' ? 'fill-secret' : 'click', intent: id === 'fill-secret' ? PASSWORD_INTENT : SUBMIT_INTENT }),
    provenance: 'ai-proposed',
  }])) as GroundingDocument['entries'];
}

async function writePrompt(
  storage: StorageAdapter,
  contents = PROMPT,
  _includeSecretGrant = true,
): Promise<string> {
  const path = `${TEST_DIR}/login.test.md`;
  await storage.writeText(path, contents);
  return path;
}

async function createFreshPlan(
  storage: StorageAdapter,
  testPath: string,
  steps: readonly Step[],
): Promise<PlanDocument> {
  const normalizedTestMd = normalizeTestMd(await storage.readText(testPath));
  const committedSteps = steps.map((step) => ({ ...step, target: 'web' }));
  const planTargets = { web: { surface: 'web' as const, baseUrl: TARGETS.web.baseUrl } };
  const inputsDigest = computeInputsDigest({
    normalizedTestMd,
    schemaVersion: 5,
    generatorPromptTemplateFingerprint: promptTemplateFingerprint(),
    planProducerBundleFingerprint: planProducerBundleFingerprint(),
    targetDefinitions: planTargets,
  });
  const plan = {
    schemaVersion: 5,
    source: { inputsDigest },
    targets: planTargets,
    steps: committedSteps,
  } as unknown as PlanDocument;
  const layout = createLayoutResolver({ testDir: TEST_DIR, runsDir: RUNS_DIR });
  await storage.writeText(layout.planPathFor(testPath), toCanonicalArtifactText(plan as unknown as JsonValueT));
  return plan;
}

async function seedFreshArtifacts(
  storage: StorageAdapter,
  testPath: string,
  steps: readonly Step[],
  entries: GroundingDocument['entries'] = {},
): Promise<void> {
  const plan = await createFreshPlan(storage, testPath, steps);
  const layout = createLayoutResolver({ testDir: TEST_DIR, runsDir: RUNS_DIR });
  const grounding: GroundingDocument = {
    schemaVersion: 5,
    planDigest: computePlanDigest(plan),
    entries,
  };
  await storage.writeText(layout.groundingPathFor(testPath), toCanonicalArtifactText(grounding as unknown as JsonValueT));
}

function aiStep(): Extract<Step, { kind: 'ai' }> {
  return {
    id: 'recorded-ai',
    kind: 'ai',
    instruction: 'Complete the sign-in flow and verify the dashboard.',
    instructionCoverage: [{ id: SUCCESS_CRITERION_ID, kind: 'success', sourceSpan: SUCCESS_SOURCE_SPAN }],
    secrets: [{ ref: SECRET_REF }],
  } as unknown as Extract<Step, { kind: 'ai' }>;
}

async function evaluateTerminal(
  controller: AiActionController,
  assertion: TraceAssert,
): Promise<unknown> {
  return (controller as unknown as {
    evaluateAssert(check: TraceAssert, criterionId?: string): Promise<unknown>;
  }).evaluateAssert(assertion, SUCCESS_CRITERION_ID);
}

function createRunScenario(
  session: BrowserSession,
  executor: AiExecutor,
  secrets: ReadonlyMap<string, string> = new Map(),
): RunScenario {
  const recordingStorage = createRecordingStorage();
  const events = createRecordingEventSink();
  return {
    recordingStorage,
    deps: {
      storage: recordingStorage.storage,
      layout: createLayoutResolver({ testDir: TEST_DIR, runsDir: RUNS_DIR }),
      clock: createFixedClock(new Date('2026-08-10T00:00:00.000Z'), 0),
      allocateCallId: createCallIdAllocator(),
      runId: '2026-08-10T000000Z-550e8400-e29b-41d4-a716-446655440000',
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(secrets),
      resolveAiExecutor: async () => executor,
      events: events.sink,
      discoverTestFiles: async () => ['login.test.md'],
      isCI: false,
      config: {
        testDir: TEST_DIR,
        testMatch: ['**/*.test.md'],
        testIgnore: ['**/.runs/**'],
        targets: RESOLVED_TARGETS,
        defaultTarget: 'web',
        ai: { provider: 'codex', timeoutMs: 120_000, maxGenerateAttempts: 2 },
        ci: { heal: false, updateGroundingCache: false },
        grounding: { repositoryPolicy: 'committed', localWriteBack: 'auto' },
        secrets: { allow: '*' },
      },
    },
  };
}

describe('secret-sink instruction coverage fixture', () => {
  it('re-extracts the line-three success criterion with a v3 secret fixture', async () => {
    const storage = createInMemoryStorage();
    const testPath = await writePrompt(storage);
    const step = aiStep() as unknown as {
      readonly instructionCoverage: readonly [{
        readonly id: string;
        readonly kind: 'success';
        readonly sourceSpan: typeof SUCCESS_SOURCE_SPAN;
      }];
    };
    const result = validateCommittedInstructionCoverage(
      step.instructionCoverage,
      normalizeTestMd(await storage.readText(testPath)),
    );

    expect(result).toEqual({
      success: true,
      data: [expect.objectContaining({ text: 'When I submit valid credentials, I reach the dashboard.' })],
    });
  });
});

function createRotatingSecretsProvider(ref: string, values: readonly string[]): SecretsProvider {
  let next = 0;

  return {
    resolve(requestedRef: string): string | undefined {
      if (requestedRef !== ref) {
        return undefined;
      }

      const value = values[next];
      next += 1;
      if (value === undefined) {
        throw new Error('The rotating secret fixture received an unexpected extra resolution.');
      }

      return value;
    },
  };
}

function createGenerateScenario(
  aiExecutor: AiExecutor,
  aiTimeoutMs = 100,
): { readonly deps: GenerateDeps; readonly recordingStorage: RecordingStorage } {
  const recordingStorage = createRecordingStorage();
  return {
    recordingStorage,
    deps: {
      storage: recordingStorage.storage,
      layout: createLayoutResolver({ testDir: TEST_DIR, runsDir: RUNS_DIR }),
      clock: createFixedClock(new Date('2026-08-10T00:00:00.000Z'), 0),
      allocateCallId: createCallIdAllocator(),
      resolveAiExecutor: async () => aiExecutor,
      events: createRecordingEventSink().sink,
      discoverTestFiles: async () => ['login.test.md'],
      config: {
        testDir: TEST_DIR,
        testMatch: ['**/*.test.md'],
        testIgnore: ['**/.runs/**'],
        targets: RESOLVED_TARGETS,
        defaultTarget: 'web',
        ai: { provider: 'codex', timeoutMs: aiTimeoutMs, maxGenerateAttempts: 2 },
      },
    },
  };
}

function commandPaths(args: readonly string[]): { readonly schemaPath: string; readonly outputPath: string } {
  const schemaIndex = args.indexOf('--output-schema');
  const outputIndex = args.indexOf('-o');
  const schemaPath = args[schemaIndex + 1];
  const outputPath = args[outputIndex + 1];
  if (schemaPath === undefined || outputPath === undefined) {
    throw new Error('Codex schema and output paths must be present.');
  }

  return { schemaPath, outputPath };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('run secret sinks', () => {
  /*
   * A real agentic child can attach raw stderr to an unclassified failure
   * after a preceding fill resolves the secret. The event boundary redacts
   * that value before DEBUG stderr rendering; the report, persisted files,
   * and MCP notifications must also remain free of both raw diagnostic
   * needles. Recursive storage membership and non-empty MCP delivery ensure
   * these negative checks exercise actual sinks in both DEBUG states.
   */
  it('TEST-B14b keeps failing Claude child stderr out of reports, storage, and MCP in both DEBUG states', async () => {
    const marker = 'CHILD-STDERR-MARKER';
    const secretValue = 'SINK_SECRET_VALUE';
    for (const debug of ['1', '0']) {
      vi.stubEnv('AMBERCAST_DEBUG', debug);
      const childResult = { outcome: 'exited' as const, exitCode: 1, stdout: '', stderr: `${marker} ${secretValue}` };
      const runner = createFakeCommandRunner([async (call) => {
        call.options?.onChildSettled?.(childResult);
        return childResult;
      }]);
      const executor = createClaudeCodeCliExecutor({ run: runner.run });
      const session = createFakeBrowserSession(liveEntries([PASSWORD]));
      const scenario = createRunScenario(session, executor, new Map([[SECRET_REF, secretValue]]));
      const { deps } = scenario;
      const stderrChunks: string[] = [];
      const stderr = { write(chunk: string) { stderrChunks.push(chunk); return true; } } as unknown as NodeJS.WritableStream;
      const stderrSink = createStderrProgressSink({ command: 'run', stderr, projectRoot: TEST_DIR, isCI: false, clock: deps.clock });
      const send = vi.fn(async (_message: string) => undefined);
      const mcpSink = createMcpProgressSink({ command: 'run', sessionRoot: TEST_DIR, send });
      const originalEvents = deps.events;
      const emittedEvents: unknown[] = [];
      const wiredDeps: RunDeps = { ...deps, runId: `${deps.runId.slice(0, -1)}${debug}`, events: {
        emit(event) { emittedEvents.push(event); originalEvents.emit(event); stderrSink.emit(event); mcpSink.emit(event); },
      } };
      const testPath = await writePrompt(wiredDeps.storage);
      await seedFreshArtifacts(wiredDeps.storage, testPath, [
        { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: 'web', intent: PASSWORD_INTENT, secretRef: SECRET_REF },
        aiStep(),
      ], elementGrounding(['fill-secret']));
      const outcome = await run(wiredDeps, RUN_OPTIONS);
      const rejectionEvent = emittedEvents.find((event) =>
        typeof event === 'object' && event !== null && 'type' in event && event.type === 'unclassified-rejection');
      expect(rejectionEvent).toMatchObject({
        childProcess: { exitCode: 1, stderrTail: expect.stringContaining(marker) },
      });
      expect((rejectionEvent as { childProcess: { stderrTail: string } }).childProcess.stderrTail).not.toContain(secretValue);
      await mcpSink.flush();
      stderrSink.close();
      const report = buildRunReport({ startedAt: '2026-08-10T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false }, outcome });
      const finalized = finalizeReportEnvelope({ ...report.envelope, reportPersistence: 'persisted' as const }, TEST_DIR);
      expect(isEmergencyFinalizedEnvelope(finalized)).toBe(false);
      await wiredDeps.storage.writeText(wiredDeps.layout.runReportPathFor(wiredDeps.runId), JSON.stringify(finalized));
      expect(JSON.stringify(report)).not.toContain(marker);
      expect(JSON.stringify(report)).not.toContain(secretValue);
      const paths = new Set<string>();
      const walk = async (directory: string): Promise<void> => {
        for (const name of await wiredDeps.storage.listFiles(directory)) paths.add(`${directory}/${name}`);
        for (const name of await wiredDeps.storage.listDirectories(directory)) await walk(`${directory}/${name}`);
      };
      await walk(TEST_DIR);
      await walk(RUNS_DIR);
      expect(paths.size).toBeGreaterThan(0);
      expect(paths).toContain(wiredDeps.layout.planPathFor(testPath));
      expect(paths).toContain(wiredDeps.layout.groundingPathFor(testPath));
      expect(paths).toContain(wiredDeps.layout.runReportPathFor(wiredDeps.runId));
      expect([...paths].some((path) => path.startsWith(wiredDeps.layout.runsDirFor(testPath, wiredDeps.runId)))).toBe(true);
      for (const path of paths) {
        const bytes = await wiredDeps.storage.readBinary(path);
        const persisted = Buffer.from(bytes);
        expect(persisted.includes(Buffer.from(marker, 'utf8'))).toBe(false);
        expect(persisted.includes(Buffer.from(secretValue, 'utf8'))).toBe(false);
      }
      expect(send).toHaveBeenCalled();
      for (const call of send.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(marker);
        expect(JSON.stringify(call)).not.toContain(secretValue);
      }
      expect(runner.calls.length).toBeGreaterThan(0);
      if (debug === '1') {
        expect(stderrChunks.join('')).toContain('child process: exit 1');
        expect(stderrChunks.join('')).toContain(marker);
        expect(stderrChunks.join('')).not.toContain(secretValue);
      } else {
        expect(childResult.exitCode).toBe(1);
        expect(stderrChunks.join('')).not.toContain(marker);
        expect(stderrChunks.join('')).not.toContain(secretValue);
      }
    }
  });
  it('keeps AMBERCAST_SECRET_DUMMY out of the prompt envelope at the real Codex adapter boundary', async () => {
    const runner = createFakeCommandRunner([async (call) => {
      const { outputPath } = commandPaths(call.args);
      await writeFile(outputPath, '{"ok":true}');
      return { outcome: 'exited', stdout: '', stderr: '', exitCode: 0 };
    }]);
    const executor = createCodexCliExecutor({ run: runner.run });

    await expect(executor.execute({
      prompt: 'Generate a redaction-safe plan.',
      context: { sanitizedReference: SECRET_REF, page: { title: 'Sign in' } },
      responseSchema: typedJsonSchema(z.object({ ok: z.boolean() })),
    })).resolves.toMatchObject({ data: { ok: true } });

    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.options?.input).not.toContain(SECRET_VALUE);
  });

  it('keeps AMBERCAST_SECRET_DUMMY out of CLI arguments for structured and agentic calls', async () => {
    const runner = createFakeCommandRunner([
      async (call) => {
        const { outputPath } = commandPaths(call.args);
        await writeFile(outputPath, '{"ok":true}');
        return { outcome: 'exited', stdout: '', stderr: '', exitCode: 0 };
      },
      async (call) => {
        const result = { outcome: 'exited' as const, stdout: '', stderr: '', exitCode: 0 };
        call.options?.onChildSettled?.(result);
        throw new AiExecutorUnavailableError('The Codex CLI is unavailable.', { provider: 'codex' });
      },
    ]);
    const executor = createCodexCliExecutor({ run: runner.run });
    const controller = {
      perform: async () => undefined,
      evaluateAssert: async () => ({ passed: true } as const),
      snapshotForResolution: async () => ({ accessibilityTree: {} }),
    };

    await executor.execute({
      prompt: 'Generate a redaction-safe plan.',
      context: { sanitizedReference: SECRET_REF },
      responseSchema: typedJsonSchema(z.object({ ok: z.boolean() })),
    });
    const agenticRequest: InstructionCoveredAiAgenticRequest = {
      instructionPrompt: 'Drive the browser without materialized secrets.',
      allowedSecretRefs: [SECRET_REF],
      allowedRunRefs: [],
      trustedInstructionCoverage: [{
        id: 'dashboard-reached',
        kind: 'success',
        sourceSpan: SUCCESS_SOURCE_SPAN,
        text: 'When I submit valid credentials, I reach the dashboard.',
      }],
      controller,
    };
    await expect(executor.executeAgentic(agenticRequest))
      .rejects.toMatchObject({ kind: 'ai-executor-unavailable' });

    expect(runner.calls).toHaveLength(2);
    for (const call of runner.calls) {
      expect(call.args.some((argument) => argument.includes(SECRET_VALUE))).toBe(false);
    }
  });

  it('removes AMBERCAST_SECRET_DUMMY from the spawned child environment while retaining allowed variables', async () => {
    vi.stubEnv('AMBERCAST_SECRET_DUMMY', SECRET_VALUE);
    vi.stubEnv('AMBERCAST_TEST_ALLOWED', '1');
    const runner = createSpawnCommandRunner({ env: process.env });
    const result = await runner(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))']);

    expect(result).toMatchObject({ outcome: 'exited', exitCode: 0 });
    if (result.outcome !== 'exited') {
      throw new Error('Expected the environment probe child to exit normally.');
    }
    const childEnvironment = JSON.parse(result.stdout) as NodeJS.ProcessEnv;
    expect(childEnvironment).not.toHaveProperty('AMBERCAST_SECRET_DUMMY');
    expect(childEnvironment.AMBERCAST_TEST_ALLOWED).toBe('1');
    expect(childEnvironment.PATH).toBe(process.env.PATH);
    expect(childEnvironment.HOME).toBe(process.env.HOME);
  });

  it('rejects the c4 in-flow grounding leak before a write can be attempted', async () => {
    const session = createFakeBrowserSession(liveEntries([PASSWORD]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: SECRET_REF });
        await evaluateTerminal(request.controller, {
          type: 'assert',
          check: 'text-visible',
          text: `Welcome back, token=${SECRET_VALUE}!`,
        });
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createRunScenario(session, executor, new Map([[SECRET_REF, SECRET_VALUE]]));
    const testPath = await writePrompt(recordingStorage.storage, PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, RUN_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(recordingStorage.writes).toEqual([]);
    expect(session.operations()).toEqual([
      expect.objectContaining({
        type: 'resolve-grounded',
        target: PASSWORD,
        query: expect.objectContaining({ mode: 'compute' }),
      }),
      { type: 'fill-secret', target: boundTarget(PASSWORD, FINGERPRINT), value: SECRET_VALUE, policy: baseUrlSecretPolicy(SECRET_REF, TARGETS.web) },
    ]);
  });

  it('pre-scans a coverage-less legacy trace before safe fallback without cached browser replay', async () => {
    const preScanValue = 'AMBERCAST_SECRET_PRE_SCAN_VALUE';
    const materializationValue = 'AMBERCAST_SECRET_MATERIALIZATION_VALUE';
    const secretTaintedTarget: ElementRef = {
      strategy: 'accessibility',
      role: 'textbox',
      name: `Password for ${materializationValue}`,
    };
    const session = createFakeBrowserSession(liveEntries([secretTaintedTarget]));
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await evaluateTerminal(request.controller, { type: 'assert', check: 'text-visible', text: 'Dashboard' });
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createRunScenario(session, executor);
    const rotatingSecrets = createRotatingSecretsProvider(SECRET_REF, [preScanValue, materializationValue]);
    const testPath = await writePrompt(recordingStorage.storage, PROMPT);
    const priorTrace = {
      events: [{ type: 'fill-secret' as const, element: secretTaintedTarget, secretRef: SECRET_REF }],
      verification: [{ type: 'assert' as const, check: 'text-visible' as const, text: 'Cached dashboard' }],
    };
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep()],
      {
        'recorded-ai': {
          kind: 'ai',
          trace: priorTrace,
        },
      },
    );

    const outcome = await run({ ...deps, secrets: rotatingSecrets }, RUN_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(executor.agenticRequests).toHaveLength(1);
    expect(executor.agenticRequests[0]?.priorTrace).toEqual(priorTrace);
    expect(resolveGrounded).not.toHaveBeenCalled();
    expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
    expect(session.operations().filter((operation) => operation.type === 'fill-secret')).toEqual([]);
    expect(JSON.stringify(outcome)).not.toContain(preScanValue);
    expect(JSON.stringify(outcome)).not.toContain(materializationValue);
  });

  it('rejects a fresh agentic fill-secret target after recording its own secret for compute-mode binding', async () => {
    const secretTaintedTarget: ElementRef = {
      strategy: 'accessibility',
      role: 'textbox',
      name: `Password for ${SECRET_VALUE}`,
    };
    const session = createFakeBrowserSession(liveEntries([secretTaintedTarget]));
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: secretTaintedTarget, secretRef: SECRET_REF });
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createRunScenario(session, executor, new Map([[SECRET_REF, SECRET_VALUE]]));
    const testPath = await writePrompt(recordingStorage.storage, PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, RUN_OPTIONS);

    expect(outcome.results[0]?.error).toMatchObject({
      message: 'The AI-directed interaction was rejected by a browser target it could not resolve (ambercast_perform: secret-contaminated).',
      kind: 'agentic-step-failed',
      details: {
        stepId: 'recorded-ai',
        actions: 0,
        assertions: 0,
        passedAssertions: 0,
        failedAssertions: 0,
        targetRejections: 1,
      },
    });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [{ id: 'recorded-ai', status: 'error', kind: 'environment' }],
    });
    expect(resolveGrounded).toHaveBeenCalledWith(secretTaintedTarget, expect.objectContaining({ mode: 'compute' }));
    const computeQuery = resolveGrounded.mock.calls
      .map(([, query]) => query)
      .find((query) => query.mode === 'compute');

    expect(computeQuery?.mode).toBe('compute');
    if (computeQuery?.mode === 'compute') {
      expect([...computeQuery.resolvedSecrets]).toEqual([new Set([SECRET_VALUE])]);
    }
    expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
    expect(session.operations().filter((operation) => operation.type === 'fill-secret')).toEqual([]);
    expect(recordingStorage.writes).toEqual([]);
    expect(JSON.stringify(outcome)).not.toContain(SECRET_VALUE);
  });

  it('refuses the grounding write for a trace tainted only after its safe compute binds', async () => {
    const firstSecretValue = 'AMBERCAST_SECRET_EARLIER_VALUE';
    const persistenceOnlySecret = 'AMBERCAST_SECRET_PERSISTENCE_VALUE';
    const unsafeTarget: ElementRef = {
      strategy: 'accessibility',
      role: 'button',
      name: `Continue with ${persistenceOnlySecret}`,
    };
    const session = createFakeBrowserSession(liveEntries([PASSWORD, unsafeTarget]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: SECRET_REF });
        await request.controller.perform({ type: 'click', element: unsafeTarget });
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: SECRET_REF });
        await evaluateTerminal(request.controller, { type: 'assert', check: 'text-visible', text: 'Dashboard' });
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createRunScenario(session, executor);
    const rotatingSecrets = createRotatingSecretsProvider(SECRET_REF, [firstSecretValue, persistenceOnlySecret]);
    const testPath = await writePrompt(recordingStorage.storage, PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);
    recordingStorage.writes.length = 0;

    const outcome = await run({ ...deps, secrets: rotatingSecrets }, RUN_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(outcome.results[0]?.result.status).toBe('error');
    expect(recordingStorage.writes).toEqual([]);
    expect(session.operations()).toEqual([
      expect.objectContaining({ type: 'resolve-grounded', target: PASSWORD, query: expect.objectContaining({ mode: 'compute' }) }),
      { type: 'fill-secret', target: boundTarget(PASSWORD, FINGERPRINT), value: firstSecretValue, policy: baseUrlSecretPolicy(SECRET_REF, TARGETS.web) },
      expect.objectContaining({ type: 'resolve-grounded', target: unsafeTarget, query: expect.objectContaining({ mode: 'compute' }) }),
      { type: 'perform', action: { type: 'click', target: boundTarget(unsafeTarget, FINGERPRINT) } },
      expect.objectContaining({ type: 'resolve-grounded', target: PASSWORD, query: expect.objectContaining({ mode: 'compute' }) }),
      { type: 'fill-secret', target: boundTarget(PASSWORD, FINGERPRINT), value: persistenceOnlySecret, policy: baseUrlSecretPolicy(SECRET_REF, TARGETS.web) },
      { type: 'evaluate-assert', check: { check: 'text-visible', text: 'Dashboard' } },
    ]);
  });

  it('surfaces a persistence-only dirty grounding integrity violation over a later deterministic assertion failure', async () => {
    const firstSecretValue = 'AMBERCAST_SECRET_EARLIER_VALUE';
    const persistenceOnlySecret = 'AMBERCAST_SECRET_PERSISTENCE_VALUE';
    const unsafeTarget: ElementRef = {
      strategy: 'accessibility',
      role: 'button',
      name: `Continue with ${persistenceOnlySecret}`,
    };
    const session = createFakeBrowserSession(liveEntries([PASSWORD, SUBMIT, unsafeTarget]), {
      snapshot: { accessibilityTree: { role: 'root', name: '', children: [] }, screenshot: new Uint8Array() },
      assertOutcomes: [
        { passed: true },
        { passed: false, message: 'The dashboard was not visible.' },
      ],
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: SECRET_REF });
        await request.controller.perform({ type: 'click', element: unsafeTarget });
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: SECRET_REF });
        await evaluateTerminal(request.controller, { type: 'assert', check: 'text-visible', text: 'Dashboard' });
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createRunScenario(session, executor);
    const rotatingSecrets = createRotatingSecretsProvider(SECRET_REF, [firstSecretValue, persistenceOnlySecret]);
    const testPath = await writePrompt(recordingStorage.storage, QUOTED_PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      aiStep(),
      // SPEC-17: one failing observation is enough for this persistence-path fixture.
      { id: 'later-ordinary-assertion', kind: 'assert', check: 'element-visible', target: 'web', intent: SUBMIT_INTENT, timeoutMs: 0 },
    ]);
    recordingStorage.writes.length = 0;

    const outcome = await run({ ...deps, secrets: rotatingSecrets }, RUN_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      explanation: 'The grounding cache contains a materialized secret value.',
      steps: [
        { id: 'recorded-ai', status: 'passed' },
        { id: 'later-ordinary-assertion', status: 'failed', kind: 'assertion' },
      ],
    });
    expect(recordingStorage.writes).toEqual([]);
  });

  it('persists grounding when only an authored step ID contains a resolved secret substring', async () => {
    const secretValue = 'authored-secret';
    const authoredStepId = `recorded-${secretValue}`;
    const session = createFakeBrowserSession(liveEntries([PASSWORD]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: SECRET_REF });
        await evaluateTerminal(request.controller, { type: 'assert', check: 'text-visible', text: 'Dashboard' });
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createRunScenario(session, executor, new Map([[SECRET_REF, secretValue]]));
    const testPath = await writePrompt(recordingStorage.storage, PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{
      id: authoredStepId,
      kind: 'ai',
      target: 'web',
      instruction: 'Complete the sign-in flow and verify the dashboard.',
      instructionCoverage: [{ id: SUCCESS_CRITERION_ID, kind: 'success', sourceSpan: SUCCESS_SOURCE_SPAN }],
      secrets: [{ ref: SECRET_REF }],
    }]);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, RUN_OPTIONS);

    expect(outcome.results[0]?.error).toBeUndefined();
    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(recordingStorage.writes).toHaveLength(1);
  });

  it('rejects a generated plan that smuggles AMBERCAST_SECRET_DUMMY as a literal', async () => {
    const response = {
      steps: [{
        id: 'fill-token',
        kind: 'action',
        action: 'fill',
        target: 'web',
        intent: { description: 'Password textbox', roleHint: 'textbox', startAnchor: 'L3', startColumn: 1, endAnchor: 'L3', endColumn: 56, citation: 'When I submit valid credentials, I reach the dashboard.' },
        value: SECRET_VALUE,
      }],
      ambiguities: [],
    };
    const executor = createFakeAiExecutor({
      execute: async () => ({ data: response, raw: JSON.stringify(response) }),
    });
    const { deps, recordingStorage } = createGenerateScenario(executor);
    await writePrompt(recordingStorage.storage, PROMPT, false);
    recordingStorage.writes.length = 0;

    const outcome = await generate(deps, GENERATE_OPTIONS);

    expect(outcome.results[0]).toMatchObject({
      status: 'failed',
      error: { kind: 'secret-literal-rejected' },
    });
    expect(recordingStorage.writes).toEqual([]);
  });

  it('keeps AMBERCAST_SECRET_DUMMY out of rendered failed and classified-exception reports', async () => {
    const failedSession = createFakeBrowserSession(liveEntries([PASSWORD]), {
      snapshot: { accessibilityTree: { role: 'root', name: '', children: [{ role: 'textbox', name: 'Password', children: [] }] }, screenshot: new Uint8Array() },
      captureValues: new Map([[elementRefKey(PASSWORD), { text: `Expected text contained ${SECRET_VALUE}.`, value: '' }]]),
    });
    const failedScenario = createRunScenario(failedSession, createFakeAiExecutor(), new Map([[SECRET_REF, SECRET_VALUE]]));
    const failedPath = await writePrompt(failedScenario.recordingStorage.storage, QUOTED_PROMPT);
    await seedFreshArtifacts(failedScenario.recordingStorage.storage, failedPath, [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: 'web', intent: PASSWORD_INTENT, secretRef: SECRET_REF },
      { id: 'secret-assertion', kind: 'assert', check: 'text-equals', target: 'web', intent: PASSWORD_QUOTED_INTENT, text: 'Dashboard' },
    ], elementGrounding(['fill-secret']));
    const failedOutcome = await run(failedScenario.deps, RUN_OPTIONS);

    const exceptionSession = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onPerform(action) {
        if (action.type === 'navigate') {
          throw new IntegrityViolationError(`Navigation diagnostic contains ${SECRET_VALUE}.`, { secret: SECRET_VALUE });
        }
      },
    });
    const exceptionScenario = createRunScenario(exceptionSession, createFakeAiExecutor(), new Map([[SECRET_REF, SECRET_VALUE]]));
    const exceptionPath = await writePrompt(exceptionScenario.recordingStorage.storage, QUOTED_PROMPT);
    await seedFreshArtifacts(exceptionScenario.recordingStorage.storage, exceptionPath, [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: 'web', intent: PASSWORD_INTENT, secretRef: SECRET_REF },
      { id: 'go-dashboard', kind: 'action', action: 'navigate', target: 'web', url: '/dashboard' },
    ], elementGrounding(['fill-secret']));
    const exceptionOutcome = await run(exceptionScenario.deps, RUN_OPTIONS);

    for (const outcome of [failedOutcome, exceptionOutcome]) {
      const report = buildRunReport({
        startedAt: '2026-08-10T00:00:00.000Z',
        durationMs: 0,
        options: { allowEmpty: false, list: false },
        outcome,
      });
      expect(JSON.stringify(report)).not.toContain(SECRET_VALUE);
      expect(JSON.stringify(report)).toContain(SECRET_REF);
    }
  });

  it('redacts AMBERCAST_SECRET_DUMMY from a browser exception before it reaches the case result', async () => {
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      onPerform(action) {
        if (action.type === 'fill') {
          throw new IntegrityViolationError(`Browser action retained ${SECRET_VALUE}.`, { secret: SECRET_VALUE });
        }
      },
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: SECRET_REF });
        await request.controller.perform({ type: 'fill', element: EMAIL, value: 'ordinary provider value' });
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createRunScenario(session, executor, new Map([[SECRET_REF, SECRET_VALUE]]));
    const testPath = await writePrompt(recordingStorage.storage, PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, RUN_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.message).toContain(SECRET_REF);
    expect(error?.message).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(outcome.results[0])).not.toContain(SECRET_VALUE);
  });

  it('keeps AMBERCAST_SECRET_DUMMY out of real production schemas and removes both Codex temp directories', async () => {
    let generatedPlanSchemaPath = '';
    let generatedPlanSchema = '';
    const generateRunner = createFakeCommandRunner([async (call) => {
      const { schemaPath, outputPath } = commandPaths(call.args);
      generatedPlanSchemaPath = schemaPath;
      generatedPlanSchema = await readFile(schemaPath, 'utf8');
      await writeFile(outputPath, '{"steps":[],"ambiguities":[],"generatorMeta":null,"assumptions":null}');
      return { outcome: 'exited', stdout: '', stderr: '', exitCode: 0 };
    }]);
    const generateExecutor = createCodexCliExecutor({ run: generateRunner.run });
    // This sink exercises the real adapter's filesystem I/O, unlike the fake-executor cases above.
    const generateScenario = createGenerateScenario(generateExecutor, 5_000);
    await writePrompt(generateScenario.recordingStorage.storage, PROMPT, false);

    await expect(generate(generateScenario.deps, GENERATE_OPTIONS)).resolves.toMatchObject({
      results: [{ status: 'generated' }],
    });

    let fingerprintSchemaPath = '';
    let fingerprintSchema = '';
    const runRunner = createFakeCommandRunner([async (call) => {
      const { schemaPath, outputPath } = commandPaths(call.args);
      fingerprintSchemaPath = schemaPath;
      fingerprintSchema = await readFile(schemaPath, 'utf8');
      await writeFile(outputPath, JSON.stringify({ proposal: { outcome: 'found', role: 'button', name: 'Submit' } }));
      return { outcome: 'exited', stdout: '', stderr: '', exitCode: 0 };
    }]);
    const runExecutor = createCodexCliExecutor({ run: runRunner.run });
    const snapshot: { readonly accessibilityTree: JsonValueT; readonly screenshot: Uint8Array } = {
      accessibilityTree: {
        role: 'root',
        name: '',
        children: [{
          role: 'form',
          name: 'Sign in',
          children: [
            { role: 'textbox', name: 'Email', children: [] },
            { role: 'button', name: 'Submit', children: [] },
          ],
        }],
      },
      screenshot: new Uint8Array(),
    };
    const fingerprint = computeAccessibilityFingerprint(snapshot.accessibilityTree, SUBMIT, []);
    if (fingerprint.kind !== 'ok') {
      throw new Error('The post-confirmation fixture must contain exactly one Submit button.');
    }
    const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprint.fingerprint), { snapshot });
    const runScenario = createRunScenario(session, runExecutor);
    const testPath = await writePrompt(runScenario.recordingStorage.storage, QUOTED_PROMPT, false);
    await seedFreshArtifacts(
      runScenario.recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: 'web', intent: { description: SUBMIT_INTENT.description, roleHint: SUBMIT_INTENT.roleHint, sourceSpan: SUBMIT_INTENT.sourceSpan } }],
    );

    await expect(run(runScenario.deps, RUN_OPTIONS)).resolves.toMatchObject({
      results: [{ result: { status: 'passed' } }],
    });

    for (const [schemaPath, schemaContents] of [
      [generatedPlanSchemaPath, generatedPlanSchema],
      [fingerprintSchemaPath, fingerprintSchema],
    ] as const) {
      expect(schemaContents).not.toBe('');
      expect(schemaContents).not.toContain(SECRET_VALUE);
      await expect(access(dirname(schemaPath))).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });
});
