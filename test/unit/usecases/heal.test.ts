import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { loadCorpus } from '../../support/corpus.js';
import { ProviderFixtureValue } from '../../support/provider-fixture.js';
import { replayExecute } from '../../support/provider-replay.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FsIoError } from '#core/errors/fs-io-error.js';
import { IntegrityViolationError } from '#core/errors/integrity-violation-error.js';
import { AiExecutorUnavailableError } from '#core/errors/ai-executor-unavailable-error.js';
import { AgenticStepFailedError } from '#core/errors/agentic-step-failed-error.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { MissingPlanError } from '#core/errors/missing-plan-error.js';
import { SecretConsentRequiredError } from '#core/errors/secret-consent-required-error.js';
import { SecretEnvVarCollisionError } from '#core/errors/secret-env-var-collision-error.js';
import { SecretSyntaxRejectedError } from '#core/errors/secret-syntax-rejected-error.js';
import { StaleIrError } from '#core/errors/stale-ir-error.js';
import { UnexpectedCrashError } from '#core/errors/unexpected-crash-error.js';
import { PromptPathInvalidError } from '#core/errors/prompt-path-invalid-error.js';
import { buildGeneratorTask, promptTemplateFingerprint } from '#core/ai/prompt-envelope.js';
import * as planInputProvenance from '#core/ai/plan-input-provenance.js';
import { toCanonicalArtifactText } from '#core/ir/canonical-json.js';
import { UI_CAPABILITIES, type UiCapability } from '#core/ir/capabilities.js';
import { computeInputsDigest, computeIntentDigest, computePlanDigest } from '#core/ir/digest.js';
import { planProducerBundleFingerprint } from '#core/ai/plan-producer-bundle.js';
import { computeAccessibilityFingerprint } from '#core/ir/fingerprint.js';
import { groundingRecoveryModeForStep } from '#core/ir/grounding-recovery-mode.js';
import { normalizeTestMd } from '#core/ir/normalize.js';
import {
  type ElementRef,
  GroundingDocument,
  GeneratedPlanResponse,
  type JsonValueT,
  GROUNDING_SCHEMA_VERSION,
  PLAN_SCHEMA_VERSION,
  PlanDocument,
  Step,
  type Fingerprint,
} from '#core/ir/schema.js';
import { reportError } from '#report/error-mapping.js';
import { RepairTraceEntry } from '#report/schema.js';
import type { BrowserSession } from '#ports/browser.js';
import type { StorageAdapter } from '#ports/storage.js';
import type { EventSink, RunEvent, StageTwoRejectionReason } from '#ports/system.js';
import {
  heal,
  type HealCommitOutcome,
  type HealDeps,
  type HealCaseOutcome,
} from '#usecases/heal.js';
import type { GenerateDeps } from '#usecases/generate.js';
import { PlanNavigationResolutionError, type RunOutcome } from '#usecases/run.js';
import { buildHealReport } from '#usecases/heal-report.js';
import { BatchInterruptionTracker } from '#usecases/batch-interruption.js';
import { createInMemoryStorage } from '../../doubles/create-in-memory-storage.js';
import { createRecordingEventSink } from '../../doubles/create-recording-event-sink.js';
import { createFakeAiExecutor } from '../../doubles/fake-ai-executor.js';
import { createFakeUiExecutor } from '../../doubles/fake-ui-executor.js';
import { createFakeBrowserSession, elementRefKey, type FakeBrowserSessionEntry } from '../../doubles/fake-browser-session.js';
import { assertDiagnosable, assertNoSecretDisclosure, collectStorageArtifacts } from '../../support/report-assertions.js';
import { createScenario, stage2Frontier, type Stage2RequestContext as FrontierContext, healAccessibilityTree, healSnapshot, groundingEntry, committedIntent, TEST_DIR, RUNS_DIR, PROMPT, TARGETS, RESOLVED_TARGETS, FINGERPRINT, SUBMIT, PASSWORD, REPAIRED_PASSWORD, REPAIRED_SUBMIT, AFTER_SUBMIT, REPAIRED_AFTER_SUBMIT, FIXTURE_SPAN, OPTIONS, type HealScenario } from '../../support/heal-scenario.js';

const aiExecutorUnavailableObserver = vi.hoisted(() => ({ messages: [] as string[] }));

vi.mock('#core/errors/ai-executor-unavailable-error.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#core/errors/ai-executor-unavailable-error.js')>();
  return {
    ...actual,
    AiExecutorUnavailableError: class extends actual.AiExecutorUnavailableError {
      constructor(...args: ConstructorParameters<typeof actual.AiExecutorUnavailableError>) {
        super(...args);
        aiExecutorUnavailableObserver.messages.push(this.message);
      }
    },
  };
});

const replayRunObserver = vi.hoisted(() => ({
  beforeRun: undefined as undefined | ((deps: Pick<HealDeps, 'layout' | 'runId'>, storage: StorageAdapter, options: { readonly files: readonly string[]; readonly resolve?: boolean; readonly labelDriftHint?: boolean }) => void | Promise<void>),
  afterRun: undefined as undefined | ((deps: Pick<HealDeps, 'layout' | 'runId'>, storage: StorageAdapter, options: { readonly files: readonly string[]; readonly resolve?: boolean; readonly labelDriftHint?: boolean }, outcome: RunOutcome) => void | Promise<void>),
  dropFirstLiveAiCall: false,
  droppedCount: 0,
}));

const generateRunObserver = vi.hoisted(() => ({
  rejectWith: undefined as Error | undefined,
  beforeGenerate: undefined as undefined | (() => void | Promise<void>),
  afterGenerate: undefined as undefined | ((outcome: Awaited<ReturnType<typeof import('#usecases/generate.js').generate>>) => void | Promise<void>),
  options: undefined as undefined | Parameters<typeof import('#usecases/generate.js').generate>[1],
  extraDeps: undefined as undefined | Pick<GenerateDeps, 'consent'>,
}));

const obligationFingerprintObserver = vi.hoisted(() => ({ forceMatch: false }));

vi.mock('#core/ir/obligation-fingerprint.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#core/ir/obligation-fingerprint.js')>();
  return {
    ...actual,
    obligationFingerprintMatches: (...args: Parameters<typeof actual.obligationFingerprintMatches>) => obligationFingerprintObserver.forceMatch || actual.obligationFingerprintMatches(...args),
  };
});

vi.mock('#usecases/run.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#usecases/run.js')>();
  return {
    ...actual,
    run: async (...args: Parameters<typeof actual.run>) => {
      const [deps, options] = args;
      const replayDeps = replayRunObserver.dropFirstLiveAiCall && options.resolve === true
        ? {
          ...deps,
          events: {
            emit(event: RunEvent): void {
              if (event.type === 'ai-call' && replayRunObserver.droppedCount === 0) {
                replayRunObserver.droppedCount += 1;
                return;
              }
              deps.events.emit(event);
            },
          },
        }
        : deps;
      await replayRunObserver.beforeRun?.(replayDeps, replayDeps.storage, options);
      const outcome = await actual.run(replayDeps, options);
      await replayRunObserver.afterRun?.(replayDeps, replayDeps.storage, options, outcome);
      return outcome;
    },
  };
});

vi.mock('#usecases/generate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#usecases/generate.js')>();
  return {
    ...actual,
    generate: async (...args: Parameters<typeof actual.generate>) => {
      await generateRunObserver.beforeGenerate?.();
      if (generateRunObserver.rejectWith !== undefined) throw generateRunObserver.rejectWith;
      generateRunObserver.options = args[1];
      const outcome = await actual.generate({ ...args[0], ...generateRunObserver.extraDeps }, args[1]);
      await generateRunObserver.afterGenerate?.(outcome);
      return outcome;
    },
  };
});

afterEach(() => {
  replayRunObserver.beforeRun = undefined;
  aiExecutorUnavailableObserver.messages.splice(0);
  replayRunObserver.afterRun = undefined;
  replayRunObserver.dropFirstLiveAiCall = false;
  replayRunObserver.droppedCount = 0;
  generateRunObserver.rejectWith = undefined;
  generateRunObserver.beforeGenerate = undefined;
  generateRunObserver.afterGenerate = undefined;
  generateRunObserver.options = undefined;
  generateRunObserver.extraDeps = undefined;
  obligationFingerprintObserver.forceMatch = false;
});

const PLAN = '/workspace/tests/login.ambercast.plan.json';
const GROUNDING = '/workspace/tests/login.ambercast.grounding.json';

function measuredProposal(result: Awaited<ReturnType<typeof heal>>): unknown {
  const commit = result.commits.get(OPTIONS.files[0]!);
  if (!commit) throw new Error('The tested repair did not produce a commit capability.');
  expect(commit).toHaveProperty('proposalChanges', expect.any(Function));
  return (commit as typeof commit & { proposalChanges(): unknown }).proposalChanges();
}

describe('TEST-LD-7 TEST-LD-8 TEST-LD-9 repair replay instructions', () => {
  const sentence = ' This replay repairs a test after the application UI changed, so the visible label of the element may have been renamed. If exactly one element in the accessibility tree fulfils the described intent, return that element even when its name differs from the words in the description. Return the outcome "none" when no element fulfils the intent, and "ambiguous" when more than one does.';
  const base = 'Identify the exact accessible element matching the supplied description, quote, and role hint in the accessibility tree. If that element has no accessible name, return its role with an empty name (""). Return one ElementBindingProposal outcome. Put it under the "proposal" key.';

  async function scene(stage: 'stage1' | 'stage2' | 'stage3') {
    let bindings = 0;
    const executor = createFakeAiExecutor({ execute: async request => {
      if (isElementBindingProposalRequest(request)) {
        if (stage === 'stage1' && bindings++ === 0) return { data: { proposal: { outcome: 'none' } }, raw: '{}' };
        return elementBindingProposal(request);
      }
      const data = { steps: stage === 'stage3' && stage2Frontier(request) !== undefined
        ? [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }]
        : [{ id: stage === 'stage3' ? 'regenerated-submit' : 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }],
      ambiguities: [] };
      return { data, raw: JSON.stringify(data) };
    } });
    const scenario = await createScenario({
      ...(stage === 'stage1' ? { steps: [
        CONFIRMED_SUBMIT_STEPS[0]!,
        Step.parse({ id: 'confirm-submit', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard', confirms: ['click-submit'] }),
      ], grounding: { 'click-submit': groundingEntry(SUBMIT, FINGERPRINT) }, sessionEntries: liveEntries(SUBMIT) }
        : { ...(stage === 'stage3' ? { steps: [
          Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }),
          Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
        ] } : {}), sessionEntries: new Map([
          [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
          ...liveEntries(REPAIRED_SUBMIT),
        ]) }),
      aiExecutor: executor,
    });
    const replays: { resolve?: boolean | undefined; labelDriftHint?: boolean | undefined; requests: typeof executor.structuredRequests; agenticBefore: number; agenticAfter: number }[] = [];
    let start = 0;
    let agenticStart = 0;
    replayRunObserver.beforeRun = () => {
      start = executor.structuredRequests.length;
      agenticStart = executor.agenticRequests.length;
    };
    replayRunObserver.afterRun = (_deps, _storage, options) => {
      replays.push({ resolve: options.resolve, labelDriftHint: options.labelDriftHint,
        requests: executor.structuredRequests.slice(start), agenticBefore: agenticStart, agenticAfter: executor.agenticRequests.length });
    };
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toContainEqual(expect.objectContaining({ stage, outcome: 'accepted' }));
    return { executor, replays };
  }

  it.each([
    ['first AI replay', 'stage2', 1],
    ['stage2 candidate replay', 'stage2', 2],
    ['stage1 candidate replay', 'stage1', 2],
    ['stage3 candidate replay', 'stage3', 2],
  ] as const)('TEST-LD-7 adds the exact instruction to every proposal in %s', async (_name, stage, index) => {
    const { replays } = await scene(stage);
    const replay = replays[index]!;
    const proposals = replay.requests.filter(isElementBindingProposalRequest);
    expect(proposals.length).toBeGreaterThan(0);
    expect.soft(replay.labelDriftHint).toBe(true);
    for (const request of proposals) expect.soft(request.prompt).toBe(buildGeneratorTask(base + sentence));
  });

  it.each(['stage2', 'stage3'] as const)('TEST-LD-8 leaves %s generation instructions unchanged', async stage => {
    const { executor } = await scene(stage);
    const requests = executor.structuredRequests.filter(request => !isElementBindingProposalRequest(request)
      && (stage === 'stage2' ? stage2Frontier(request) !== undefined : stage2Frontier(request) === undefined));
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) expect(request.prompt).not.toContain(sentence);
  });

  it.each(['stage1', 'stage2', 'stage3'] as const)('TEST-LD-9 keeps the %s baseline free of AI calls', async stage => {
    const { replays } = await scene(stage);
    expect(replays.length).toBeGreaterThan(0);
    expect(replays[0]).toEqual({ resolve: false, labelDriftHint: false, requests: [], agenticBefore: 0, agenticAfter: 0 });
  });

  describe('TEST-LD-10 renamed unconfirmed action', () => {
    it('settles in the first AI replay and saves the binding only after approval', async () => {
      const executor = createFakeAiExecutor({ execute: async request => {
        if (isElementBindingProposalRequest(request)) return { data: { proposal: request.prompt.includes(sentence)
          ? { outcome: 'found', role: REPAIRED_SUBMIT.role, name: REPAIRED_SUBMIT.name }
          : { outcome: 'none' } }, raw: '{}' };
        return { data: { steps: [], ambiguities: ['No later repair is available.'] }, raw: '{}' };
      } });
      const scenario = await createScenario({
        steps: [
          Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
          Step.parse({ id: 'remaining', kind: 'action', target: 'web', action: 'navigate', url: '/dashboard' }),
        ],
        grounding: { 'click-submit': groundingEntry(SUBMIT, FINGERPRINT) },
        sessionEntries: liveEntries(REPAIRED_SUBMIT), aiExecutor: executor,
      });
      const beforePlan = await scenario.storage.readText(PLAN);
      const beforeGrounding = await scenario.storage.readText(GROUNDING);
      const replays: boolean[] = [];
      replayRunObserver.afterRun = (_deps, _storage, options) => { replays.push(options.resolve === true); };
      const result = await heal({ ...scenario.deps,
        config: { ...scenario.deps.config, heal: { ...scenario.deps.config.heal, maxStepRepairs: 2 } },
      }, OPTIONS);
      const row = result.outcome.results[0]!;
      expect.soft(row).toMatchObject({ repairOutcome: 'healed', stopReason: 'settled', aiCalls: 1, repairTrace: [] });
      expect.soft(executor.structuredRequests.filter(isElementBindingProposalRequest)).toHaveLength(1);
      expect.soft(executor.structuredRequests.length + executor.agenticRequests.length).toBe(1);
      expect.soft(replays).toEqual([false, true]);
      expect.soft(executor.structuredRequests.filter(request => !isElementBindingProposalRequest(request) && stage2Frontier(request) !== undefined)).toHaveLength(0);
      expect.soft(executor.structuredRequests.filter(request => !isElementBindingProposalRequest(request) && stage2Frontier(request) === undefined)).toHaveLength(0);
      expect(await scenario.storage.readText(PLAN)).toBe(beforePlan);
      expect(await scenario.storage.readText(GROUNDING)).toBe(beforeGrounding);
      const commit = result.commits.get(OPTIONS.files[0]!);
      expect(commit).toBeDefined();
      await expect(commit!.commit()).resolves.toEqual({ outcome: 'committed' });
      expect(await scenario.storage.readText(PLAN)).toBe(beforePlan);
      const grounding = GroundingDocument.parse(JSON.parse(await scenario.storage.readText(GROUNDING)));
      expect(grounding.entries['click-submit']).toMatchObject({ kind: 'element', locator: REPAIRED_SUBMIT });
    });
  });
});

describe('original target set during full-plan healing', () => {
  const definitions = {
    readonly: { surface: 'web' as const, baseUrl: 'https://readonly.example.test' },
    main: { surface: 'web' as const, baseUrl: 'https://main.example.test' },
    A: { surface: 'web' as const, baseUrl: 'https://a.example.test' },
    B: { surface: 'web' as const, baseUrl: 'https://b.example.test' },
    C: { surface: 'web' as const, baseUrl: 'https://c.example.test' },
  };
  const navigate = (id: string, target: string, url = '/repaired') => Step.parse({ id, kind: 'action', action: 'navigate', target, url });
  const response = (target: string) => ({ steps: [navigate('regenerated', target)], ambiguities: [] });

  // Distinct definitions expose accidental sessions even if a discarded
  // candidate never becomes the final report's retained replay.
  async function scene(options: {
    names?: readonly ('readonly' | 'A' | 'B')[];
    defaultTarget?: string;
    candidate?: unknown;
    steps?: readonly ReturnType<typeof Step.parse>[];
    stage2?: (request: { readonly context?: unknown }) => unknown;
    fixture?: z.output<typeof ProviderFixtureValue>;
    entries?: Map<string, FakeBrowserSessionEntry>;
    beforeStage3?: (storage: StorageAdapter) => Promise<void>;
  } = {}) {
    const names = options.names ?? ['readonly'];
    let inStage3 = false;
    let stage2Returned = false;
    let replayStorage: StorageAdapter | undefined;
    const runsAfterStage2 = vi.fn();
    const stage3Runs = vi.fn();
    const stage3Writes = vi.fn();
    const allPlanWrites: PlanDocument[] = [];
    const executor = createFakeAiExecutor({ execute: async (request) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      if (stage2Frontier(request) !== undefined) {
        const data = options.stage2?.(request) ?? { steps: [navigate('wrong-id', names[0]!)], ambiguities: [] };
        stage2Returned = true;
        return { data, raw: JSON.stringify(data) };
      }
      if (!inStage3 && options.beforeStage3 !== undefined) {
        if (replayStorage === undefined) throw new Error('Expected replay storage before Stage 3.');
        await options.beforeStage3(replayStorage);
      }
      inStage3 = true;
      if (options.fixture !== undefined) return replayExecute(options.fixture, request);
      const data = options.candidate ?? response(names[0]!);
      return { data, raw: JSON.stringify(data) };
    } });
    const scenario = await createScenario({
      targets: Object.fromEntries(names.map(name => [name, definitions[name]])),
      defaultTarget: names[0], grounding: {},
      steps: options.steps ?? names.map((name, index) => navigate(`broken-${index}`, name, 'http://[')),
      aiExecutor: executor,
    });
    const entries = options.entries ?? new Map();
    const driver = createFakeUiExecutor(() => createFakeBrowserSession(entries, {
      baseUrl: definitions.readonly.baseUrl, snapshot: healSnapshot(entries),
    }), definitions);
    const configuredNames = names.includes('A') ? ['A', 'B', 'C'] : ['readonly', 'main'];
    const configTargets = Object.fromEntries(Object.entries(definitions).filter(([name]) => configuredNames.includes(name)).map(([name, definition]) => [name, {
      ...RESOLVED_TARGETS.web, ...definition,
      healReplayIsolation: name === 'main' ? 'stateful' as const : 'idempotent' as const,
      resolveTimeoutMs: 0,
    }]));
    const deps = { ...scenario.deps, uiExecutor: () => driver,
      config: { ...scenario.deps.config, targets: configTargets, defaultTarget: options.defaultTarget ?? 'main' } };
    replayRunObserver.beforeRun = async (_deps, storage) => {
      replayStorage = storage;
      if (inStage3) stage3Runs();
      if (stage2Returned) runsAfterStage2();
      // The overlay is private; observing its actual storage keeps attempted
      // staging visible even when heal later restores a snapshot.
      if (!vi.isMockFunction(storage.writeText)) {
        const write = storage.writeText.bind(storage);
        vi.spyOn(storage, 'writeText').mockImplementation(async (path, text) => {
          if (path === PLAN) {
            allPlanWrites.push(PlanDocument.parse(JSON.parse(text)));
            if (inStage3) stage3Writes(path, text);
          }
          await write(path, text);
        });
      }
    };
    return { scenario, deps, driver, executor, stage3Runs, stage3Writes, allPlanWrites, runsAfterStage2 };
  }

  function reportFor(result: Awaited<ReturnType<typeof heal>>, preview = false) {
    return buildHealReport({ startedAt: '2026-12-04T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false },
      outcome: { ...result.outcome, results: result.outcome.results.map(row => ({ ...row,
        application: preview || row.repairOutcome === 'healed' || row.repairOutcome === 'partially-healed'
          ? 'preview-only' as const : 'no-artifact-change' as const,
      })) },
    });
  }

  function expectContained(plan: PlanDocument, names: readonly string[]) {
    expect(Object.keys(plan.targets).every(name => names.includes(name))).toBe(true);
    expect(plan.steps.every(step => names.includes(step.target))).toBe(true);
  }

  it('TEST-HT-6 confines accepted regeneration to readonly despite a stateful default', async () => {
    const s = await scene();
    const result = await heal(s.deps, OPTIONS);
    const requests = s.executor.structuredRequests.filter(request => !isElementBindingProposalRequest(request) && stage2Frontier(request) === undefined);
    expect(requests).toHaveLength(1);
    expect.soft(Object.keys((requests[0]!.context as { targets: object }).targets)).toEqual(['readonly']);
    expect.soft(requests[0]!.context).not.toHaveProperty('defaultTarget');
    expect.soft(requests[0]!.prompt).toContain('Assign target: readonly to every step.');
    expect(result.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'accepted' });
    await expect(result.commits.get(OPTIONS.files[0]!)?.commit()).resolves.toEqual({ outcome: 'committed' });
    expect(Object.keys(JSON.parse(await s.scenario.storage.readText(PLAN)).targets)).toEqual(['readonly']);
    expect(s.driver.launches.length).toBeGreaterThan(0);
    expect(s.driver.launches.every(definition => definition.baseUrl === definitions.readonly.baseUrl)).toBe(true);
    const report = reportFor(result);
    const row = report.envelope.results[0]!;
    expect('sessions' in row && Object.keys(row.sessions ?? {})).toEqual(['readonly']);
    assertDiagnosable(report.envelope);
  });

  it.each(loadCorpus(new URL('../../fixtures/corpus/provider-output/heal-target-outside-plan.jsonl', import.meta.url), {
    value: ProviderFixtureValue, expected: z.strictObject({ stage3Code: z.literal('AI_RESPONSE_INVALID') }),
  }))('TEST-HT-7 line $line: $note', async ({ value, expected }) => {
    const s = await scene({ fixture: value });
    const original = await Promise.all([s.scenario.storage.readBinary(PLAN), s.scenario.storage.readBinary(GROUNDING)]);
    const result = await heal(s.deps, OPTIONS);
    const row = result.outcome.results[0]!;
    expect.soft(row.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'failed', code: expected.stage3Code });
    expect.soft(row.stage3Error).toBeInstanceOf(AiResponseInvalidError);
    expect.soft(row.stage3Rejection).toBeUndefined();
    expect.soft(reportFor(result).exitCode).toBe(3);
    expect.soft(result.commits.size).toBe(0);
    expect.soft(await Promise.all([s.scenario.storage.readBinary(PLAN), s.scenario.storage.readBinary(GROUNDING)])).toEqual(original);
    expect.soft(s.driver.launches).not.toContainEqual(definitions.main);
    expect.soft(s.stage3Runs).not.toHaveBeenCalled();
    expect.soft(s.stage3Writes).not.toHaveBeenCalled();
    const report = reportFor(result);
    assertDiagnosable(report.envelope);
  });

  it.each(['initial replay', 'stage2'] as const)('TEST-HT-8 retains progress from %s after an outside candidate', async (progress) => {
    let best: readonly Uint8Array[] | undefined;
    const steps = progress === 'initial replay'
      ? [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'readonly', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'confirm-submit', kind: 'assert', target: 'readonly', check: 'text-visible', text: 'Dashboard', confirms: ['click-submit'] }),
        navigate('broken-after', 'readonly', 'http://['),
      ]
      : [navigate('broken-first', 'readonly', 'http://['), navigate('broken-after', 'readonly', 'http://[')];
    const s = await scene({ steps, entries: liveEntries(SUBMIT), candidate: response('main'),
      // Capture the best overlay before the first Stage 3 response can replace it.
      beforeStage3: async storage => {
        best = await Promise.all([storage.readBinary(PLAN), storage.readBinary(GROUNDING)]);
      },
      stage2: request => progress === 'stage2' && stage2Frontier(request)?.index === 0
        ? { steps: [navigate('broken-first', 'readonly')], ambiguities: [] }
        : { steps: [], ambiguities: ['Unable to repair the later step.'] },
    });
    const original = await Promise.all([s.scenario.storage.readBinary(PLAN), s.scenario.storage.readBinary(GROUNDING)]);
    const result = await heal(s.deps, OPTIONS);
    expect(best).toBeDefined();
    if (best === undefined) throw new Error('Expected the best artifacts at the Stage 3 boundary.');
    const row = result.outcome.results[0]!;
    const stage2Accepted = row.repairTrace?.filter(entry => entry.stage === 'stage2' && entry.outcome === 'accepted');
    expect(stage2Accepted).toHaveLength(progress === 'initial replay' ? 0 : 1);
    if (progress === 'initial replay') {
      expect(s.executor.structuredRequests.map(stage2Frontier).filter(frontier => frontier !== undefined)).toEqual([
        { index: 2, stepId: 'broken-after' },
      ]);
      expect(row.repairTrace?.some(entry => entry.stage === 'stage1' && entry.outcome === 'accepted')).toBe(false);
    }
    expect.soft(row).toMatchObject({ repairOutcome: 'partially-healed', baselineFirstFailureIndex: 0, finalFirstFailureIndex: progress === 'initial replay' ? 2 : 1 });
    expect.soft(row.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'failed', code: 'AI_RESPONSE_INVALID' });
    expect.soft(s.driver.launches).not.toContainEqual(definitions.main);
    expect(result.commits.has(OPTIONS.files[0]!)).toBe(true);
    await result.commits.get(OPTIONS.files[0]!)!.commit();
    const committed = await Promise.all([s.scenario.storage.readBinary(PLAN), s.scenario.storage.readBinary(GROUNDING)]);
    expect.soft(committed).toEqual(best);
    const committedPlan = PlanDocument.parse(JSON.parse(await s.scenario.storage.readText(PLAN)));
    expect.soft(committedPlan.targets).toHaveProperty('readonly');
    if (progress === 'initial replay') {
      const grounding = GroundingDocument.parse(JSON.parse(await s.scenario.storage.readText(GROUNDING)));
      expect.soft(grounding.entries['click-submit']).toMatchObject({ kind: 'element', locator: SUBMIT });
      expect.soft(committed[1]).not.toEqual(original[1]);
      expect(best[1]).not.toEqual(original[1]);
    } else {
      expect.soft(committedPlan.steps).toContainEqual(navigate('broken-first', 'readonly'));
      expect.soft(committed[0]).not.toEqual(original[0]);
      expect(best[0]).not.toEqual(original[0]);
    }
    expectContained(committedPlan, ['readonly']);
  });

  it.each(['C', 'A'])('TEST-HT-9 restricts two-target regeneration with default %s', async (defaultTarget) => {
    const s = await scene({ names: ['A', 'B'], defaultTarget, candidate: { steps: [], ambiguities: ['Which page?', 'Which action?'] } });
    const result = await heal(s.deps, OPTIONS);
    const request = s.executor.structuredRequests.find(request => !isElementBindingProposalRequest(request) && stage2Frontier(request) === undefined)!;
    expect.soft(Object.keys((request.context as { targets: object }).targets)).toEqual(['A', 'B']);
    if (defaultTarget === 'A') expect(request.context).toHaveProperty('defaultTarget', 'A');
    else expect(request.context).not.toHaveProperty('defaultTarget');
    expect(result.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'failed', code: 'PROMPT_AMBIGUOUS' });
    expect(result.commits.size).toBe(0);
  });

  it.each([false, true])('TEST-HT-10 allows shrinking the target set with dryRun=%s', async (dryRun) => {
    const s = await scene({ names: ['A', 'B'], defaultTarget: 'C', candidate: response('A') });
    const original = await s.scenario.storage.readText(PLAN);
    const result = await heal(s.deps, { ...OPTIONS, dryRun });
    expect(result.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'accepted' });
    expect(s.allPlanWrites.length).toBeGreaterThan(0);
    for (const plan of s.allPlanWrites) expectContained(plan, ['A', 'B']);
    expect(Object.keys(s.allPlanWrites.at(-1)!.targets)).toEqual(['A']);
    const report = reportFor(result, dryRun);
    const row = report.envelope.results[0]!;
    expect('steps' in row).toBe(true);
    if (!('steps' in row)) throw new Error('Expected an executed report row.');
    expect(row.steps.every(step => ['A', 'B'].includes(step.target))).toBe(true);
    expect(Object.keys(row.sessions ?? {}).every(name => ['A', 'B'].includes(name))).toBe(true);
    expect(row).not.toHaveProperty('plan');
    assertDiagnosable(report.envelope);
    // The control exercises the same repair with no configured targets outside S0.
    const control = await scene({ names: ['A', 'B'], defaultTarget: 'C', candidate: response('A') });
    const controlResult = await heal({ ...control.deps, config: { ...control.deps.config,
      targets: { A: control.deps.config.targets.A!, B: control.deps.config.targets.B! },
      defaultTarget: 'A',
    } }, { ...OPTIONS, dryRun });
    expect(controlResult.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'accepted' });
    const controlReport = reportFor(controlResult, dryRun);
    const controlRow = controlReport.envelope.results[0]!;
    if (!('steps' in controlRow)) throw new Error('Expected an executed control report row.');
    const keys = (value: object) => Object.keys(value).sort();
    expect(keys(report.envelope)).toEqual(keys(controlReport.envelope));
    expect(keys(row)).toEqual(keys(controlRow));
    expect(row.steps.length).toBeGreaterThan(0);
    expect(row.steps.map(keys)).toEqual(controlRow.steps.map(keys));
    expect(Object.keys(row.sessions ?? {}).length).toBeGreaterThan(0);
    expect(Object.entries(row.sessions ?? {}).map(([name, session]) => [name, keys(session)]))
      .toEqual(Object.entries(controlRow.sessions ?? {}).map(([name, session]) => [name, keys(session)]));
    if (dryRun) expect(await s.scenario.storage.readText(PLAN)).toBe(original);
    else {
      await result.commits.get(OPTIONS.files[0]!)!.commit();
      expect(Object.keys(JSON.parse(await s.scenario.storage.readText(PLAN)).targets)).toEqual(['A']);
    }
  });

  it.each([false, true])('TEST-HT-11 classifies singleton ambiguities with a second error=%s', async (secondError) => {
    const s = await scene({ candidate: { steps: [], ambiguities: ['Which page?'] } });
    const statefulFile = '/workspace/tests/stateful.test.md';
    if (secondError) {
      // A valid plan reaches isolation preflight so this case contributes exit
      // code 2 independently of the first case's invalid Stage 3 response.
      const stateful = await createScenario({ targets: { main: definitions.main },
        steps: [navigate('stateful-navigation', 'main')], grounding: {} });
      await s.scenario.storage.writeText(statefulFile, PROMPT);
      await s.scenario.storage.writeText(s.deps.layout.planPathFor(statefulFile),
        toCanonicalArtifactText(stateful.plan as JsonValueT));
    }
    const files = secondError ? [...OPTIONS.files, statefulFile] : OPTIONS.files;
    const result = await heal(s.deps, { ...OPTIONS, files });
    if (secondError) {
      expect(result.outcome.errors).toHaveLength(1);
      expect(result.outcome.errors[0]?.file).toBe(statefulFile);
      expect(result.outcome.errors[0]?.error.exitCode).toBe(2);
      expect(reportFor(result).envelope.errors).toContainEqual(expect.objectContaining({
        code: 'CONFIG_INVALID', scope: 'case', caseId: statefulFile,
      }));
    } else expect(result.outcome.errors).toEqual([]);
    const row = result.outcome.results.find(row => row.file === OPTIONS.files[0]);
    expect.soft(row?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'failed', code: 'AI_RESPONSE_INVALID' });
    expect.soft(row?.stage3Error).toBeInstanceOf(AiResponseInvalidError);
    expect.soft(reportFor(result).exitCode).toBe(secondError ? 2 : 3);
  });

  it('TEST-HT-12 never stages or replays an outside Stage 2 replacement', async () => {
    const s = await scene({ stage2: request => ({ steps: [navigate(stage2Frontier(request)!.stepId, 'main')], ambiguities: [] }) });
    const original = await s.scenario.storage.readText(PLAN);
    const result = await heal(s.deps, OPTIONS);
    expect(s.executor.structuredRequests.filter(request => stage2Frontier(request) !== undefined)).toHaveLength(1);
    expect(s.allPlanWrites).toEqual([]);
    expect(s.runsAfterStage2).not.toHaveBeenCalled();
    expect(s.driver.launches).not.toContainEqual(definitions.main);
    expect(s.executor.structuredRequests.filter(request => stage2Frontier(request) === undefined)).toHaveLength(0);
    expect(result.commits.size).toBe(0);
    expect(await s.scenario.storage.readText(PLAN)).toBe(original);
    expectContained(PlanDocument.parse(JSON.parse(await s.scenario.storage.readText(PLAN))), ['readonly']);
  });
});

/**
 * Gives the `web` target a zero stored-entry wait so every replay verifies a
 * stored entry exactly once. Tests whose injected clock ignores `sleep` use it
 * so a missing stored entry is not re-verified until a deadline that never
 * arrives; the deadline under test stays driven by `heal.caseTimeoutMs` and the
 * clock readings.
 */
function withSingleVerification(config: HealDeps['config']): HealDeps['config'] {
  return { ...config, targets: { ...config.targets, web: { ...config.targets.web!, resolveTimeoutMs: 0 } } };
}

// A spread avoids excess-property checks: this proves outcome discrimination,
// rather than merely rejecting a property missing from every outcome.
function assertAssumptionWarningTypes(outcome: HealCaseOutcome): void {
  const warningBearing = { ...outcome, warnings: [{ kind: 'generator-assumption' as const, message: 'A' }] };
  const accepted: HealCaseOutcome = { ...warningBearing, repairOutcome: 'healed' };
  // @ts-expect-error SPEC-7 forbids warnings on partially healed outcomes.
  const partial: HealCaseOutcome = { ...warningBearing, repairOutcome: 'partially-healed' };
  // @ts-expect-error SPEC-7 forbids warnings on unresolved outcomes.
  const unresolved: HealCaseOutcome = { ...warningBearing, repairOutcome: 'unresolved' };
  // @ts-expect-error SPEC-7 forbids warnings when no repair was needed.
  const unchanged: HealCaseOutcome = { ...warningBearing, repairOutcome: 'no-changes-needed' };
  void [accepted, partial, unresolved, unchanged];
}
void assertAssumptionWarningTypes;

describe('TEST-7 accepted Stage 3 assumptions (SPEC-3, SPEC-7)', () => {
  const invalidTail = { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/ignored' }], ambiguities: [] };

  async function candidateScenario(assumptions?: readonly string[], candidateSteps: unknown = [
    { id: 'regenerated', kind: 'action', target: 'web', action: 'navigate', url: '/dashboard' },
  ]) {
    const candidate = { steps: candidateSteps, ambiguities: [], ...(assumptions === undefined ? {} : { assumptions }) };
    const executor = createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
      ? elementBindingProposal(request)
      : { data: stage2Frontier(request) === undefined ? candidate : invalidTail, raw: JSON.stringify(candidate) } });
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'broken', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {}, aiExecutor: executor, sessionEntries: liveEntries(REPAIRED_SUBMIT),
    });
    return { scenario, executor, candidate };
  }

  function settledReport(result: Awaited<ReturnType<typeof heal>>, application: 'preview-only' | 'applied' | 'no-artifact-change') {
    return buildHealReport({ startedAt: '2026-08-25T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false },
      outcome: { ...result.outcome, results: result.outcome.results.map((row) => ({ ...row, application })) },
    });
  }

  it.each([
    ['one', ['A'], ['A']],
    ['ordered duplicates and blanks', ['A', '  ', ' B ', 'A', '\n', ''], ['A', ' B ', 'A']],
    ['long message', ['Assumed page '.repeat(8192)], ['Assumed page '.repeat(8192)]],
  ] as const)('retains %s assumptions only after Stage 3 acceptance', async (_name, assumptions, expected) => {
    const { scenario, executor } = await candidateScenario(assumptions);
    const original = await Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)]);
    const result = await heal(scenario.deps, OPTIONS);
    const row = result.outcome.results[0];
    expect(row?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'accepted' });
    expect(row?.repairOutcome).toBe('healed');
    expect(executor.structuredRequests.filter((request) => stage2Frontier(request) === undefined)).toHaveLength(1);
    expect(row).toHaveProperty('warnings', expected.map((message) => ({ kind: 'generator-assumption', message })));
    expect(result.commits.size).toBe(1);
    const preview = settledReport(result, 'preview-only');
    expect(preview.exitCode).toBe(0);
    expect(preview.envelope.results[0]).toHaveProperty('application', 'preview-only');
    expect(preview.envelope.results[0]).toHaveProperty('warnings', expected.map((message) => ({ kind: 'generator-assumption', message })));
    assertDiagnosable(preview.envelope);
    await expect(Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)])).resolves.toEqual(original);
    await expect(result.commits.get(OPTIONS.files[0]!)?.commit()).resolves.toEqual({ outcome: 'committed' });
    const applied = settledReport(result, 'applied');
    expect(applied.exitCode).toBe(0);
    expect(applied.envelope.results[0]).toHaveProperty('warnings', expected.map((message) => ({ kind: 'generator-assumption', message })));
    const plan = JSON.parse(await scenario.storage.readText(PLAN));
    expect(plan.steps[0].id).toBe('regenerated');
    expect(plan).not.toHaveProperty('assumptions');
    expect(plan).not.toHaveProperty('warnings');
  });

  it.each([
    ['absent', undefined], ['empty', []], ['blank', ['', ' ', '\n', '\t\r\n']],
  ] as const)('omits the warnings key for %s assumptions after accepted replay', async (_name, assumptions) => {
    const { scenario } = await candidateScenario(assumptions);
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'accepted' });
    expect(result.outcome.results[0]?.repairOutcome).toBe('healed');
    expect(result.outcome.results[0]).not.toHaveProperty('warnings');
  });

  it('filters action warnings out of an accepted Stage 3 candidate while retaining assumptions', async () => {
    const { scenario } = await candidateScenario(['A'], [{
      id: 'regenerated', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT),
    }]);
    let candidateWarnings: unknown;
    generateRunObserver.afterGenerate = (outcome) => { candidateWarnings = outcome.results[0]?.warnings; };
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'accepted' });
    expect(candidateWarnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'action-unconfirmed' }),
      { kind: 'generator-assumption', message: 'A' },
    ]));
    expect(result.outcome.results[0]).toHaveProperty('warnings', [{ kind: 'generator-assumption', message: 'A' }]);
  });

  it('keeps Stage 1-only healed rows free of generator warnings', async () => {
    let bindings = 0;
    const executor = createFakeAiExecutor({ execute: async (request) => {
      if (!isElementBindingProposalRequest(request)) return { data: { steps: [], ambiguities: [], assumptions: ['Unused generation assumption'] }, raw: '{}' };
      return bindings++ === 0
        ? { data: { proposal: { outcome: 'none' } }, raw: '{}' }
        : elementBindingProposal(request);
    } });
    const scenario = await createScenario({ steps: [
      Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
      Step.parse({ id: 'confirm-submit', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard', confirms: ['click-submit'] }),
    ], grounding: { 'click-submit': groundingEntry(SUBMIT, FINGERPRINT) }, sessionEntries: liveEntries(SUBMIT), aiExecutor: executor });
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage1', stepId: 'click-submit', outcome: 'accepted' });
    expect(result.outcome.results[0]?.repairOutcome).toBe('healed');
    expect(executor.structuredRequests.every(isElementBindingProposalRequest)).toBe(true);
    expect(executor.structuredRequests.length).toBeGreaterThan(0);
    expect(result.outcome.results[0]).not.toHaveProperty('warnings');
  });

  it.each([
    ['embedded reference', 'Typed {{secrets.password}} into the field.'],
    ['entropy token', 'Zx9Qp2Lm7Vt4Rk8Ns3Wc6Yb1Hd5Jf0Ea'],
  ])('replaces a secret-shaped assumption (%s) without disclosing it in report or committed artifacts', async (_name, secret) => {
    const { scenario } = await candidateScenario(['A', secret, 'A']);
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'accepted' });
    expect(result.outcome.results[0]).toHaveProperty('warnings', [
      { kind: 'generator-assumption', message: 'A' },
      { kind: 'generator-assumption', message: 'An assumption was omitted because it looked like a secret.' },
      { kind: 'generator-assumption', message: 'A' },
    ]);
    await expect(result.commits.get(OPTIONS.files[0]!)?.commit()).resolves.toEqual({ outcome: 'committed' });
    const output = settledReport(result, 'applied');
    assertDiagnosable(output.envelope);
    await scenario.storage.writeText(`${RUNS_DIR}/assumptions/report.json`, JSON.stringify(output.envelope));
    const artifacts = await collectStorageArtifacts(scenario.storage, [RUNS_DIR, PLAN, GROUNDING]);
    expect(artifacts.length).toBeGreaterThanOrEqual(3);
    assertNoSecretDisclosure({ secrets: { assumption: secret }, report: output.envelope, artifacts });
  });

  it('discards nonempty assumptions from a not-passing Stage 3 candidate and remains unresolved', async () => {
    const { scenario, executor, candidate } = await candidateScenario(['A'], [
      { id: 'regenerated', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' },
    ]);
    const before = await Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)]);
    const result = await heal(scenario.deps, OPTIONS);
    expect(candidate.assumptions).toEqual(['A']);
    expect(executor.structuredRequests.some((request) => stage2Frontier(request) === undefined)).toBe(true);
    expect(result.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'not-passing', firstFailureIndex: 0 });
    expect(result.outcome.results[0]?.repairOutcome).toBe('unresolved');
    expect(result.outcome.results[0]).not.toHaveProperty('warnings');
    expect(result.commits.size).toBe(0);
    await expect(Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)])).resolves.toEqual(before);
    assertDiagnosable(settledReport(result, 'no-artifact-change').envelope);
  });

  it('discards nonempty assumptions when the Stage 3 secret set is rejected', async () => {
    const { scenario, candidate } = await candidateScenario(['A'], [{
      id: 'new-secret', kind: 'action', target: 'web', action: 'fill-secret',
      intent: generatedIntent(PASSWORD), secret: { nameHint: 'password' },
    }]);
    const result = await heal(scenario.deps, OPTIONS);
    expect(candidate.assumptions).toEqual(['A']);
    expect(result.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'secret-set-rejected' });
    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'unresolved', stage3Rejection: { reason: 'secret-set-changed', added: ['password'], removed: [] } });
    expect(result.outcome.results[0]).not.toHaveProperty('warnings');
    expect(result.commits.size).toBe(0);
    assertDiagnosable(settledReport(result, 'no-artifact-change').envelope);
  });

  it('discards Stage 3 assumptions when restoring a partially healed incremental candidate', async () => {
    const candidate = { steps: [
      { id: 'regenerated-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) },
      { id: 'regenerated-after', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(AFTER_SUBMIT) },
    ], ambiguities: [], assumptions: ['A'] };
    const executor = createFakeAiExecutor({ execute: async (request) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      return { data: stage2Frontier(request) === undefined ? candidate : {
        steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
      }, raw: '{}' };
    } });
    const scenario = await createScenario({ steps: [
      Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
      Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
    ], sessionEntries: new Map([
      [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
      [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], ...liveEntries(REPAIRED_SUBMIT),
    ]), aiExecutor: executor });
    const result = await heal(scenario.deps, OPTIONS);
    expect(candidate.assumptions).toEqual(['A']);
    expect(result.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'not-passing', firstFailureIndex: 1 });
    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'partially-healed', finalFirstFailureIndex: 1 });
    expect(result.outcome.results[0]).not.toHaveProperty('warnings');
    expect(result.commits.size).toBe(1);
    assertDiagnosable(settledReport(result, 'preview-only').envelope);
  });

  it('discards assumptions advertised on an accepted Stage 2 response without entering Stage 3', async () => {
    const response = { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [], assumptions: ['Stage two assumption'] };
    const executor = createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
      ? elementBindingProposal(request) : { data: response, raw: JSON.stringify(response) } });
    const scenario = await createScenario({ sessionEntries: new Map([
      [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], ...liveEntries(REPAIRED_SUBMIT),
    ]), aiExecutor: executor });
    const result = await heal(scenario.deps, OPTIONS);
    expect(response.assumptions).toHaveLength(1);
    expect(executor.structuredRequests.filter((request) => stage2Frontier(request) !== undefined)).toHaveLength(1);
    expect(result.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage2', stepId: 'click-submit', outcome: 'accepted' });
    expect(result.outcome.results[0]?.repairOutcome).toBe('healed');
    expect(result.outcome.results[0]?.repairTrace?.some((entry) => entry.stage === 'stage3')).toBe(false);
    expect(result.outcome.results[0]).not.toHaveProperty('warnings');
  });

  it('classifies single-target Stage 3 ambiguities as AI_RESPONSE_INVALID and exit three', async () => {
    const executor = createFakeAiExecutor({ execute: async (request) => ({
      data: stage2Frontier(request) === undefined ? { steps: [], ambiguities: ['Unclear target'] } : invalidTail, raw: '{}',
    }) });
    const scenario = await createScenario({ steps: [Step.parse({ id: 'broken', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })], grounding: {}, aiExecutor: executor });
    const before = await Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)]);
    const result = await heal(scenario.deps, OPTIONS);
    expect(executor.structuredRequests.filter((request) => stage2Frontier(request) === undefined)).toHaveLength(1);
    expect(result.outcome.results[0]?.repairTrace).toContainEqual(expect.objectContaining({ stage: 'stage3', outcome: 'failed' }));
    expect(result.outcome.results[0]?.stage3Error).toBeInstanceOf(AiResponseInvalidError);
    expect(result.outcome.results[0]?.repairTrace).toContainEqual({ stage: 'stage3', outcome: 'failed', code: 'AI_RESPONSE_INVALID' });
    const output = settledReport(result, 'no-artifact-change');
    expect(output.exitCode).toBe(3);
    expect(output.envelope.errors).toContainEqual(expect.objectContaining({ code: 'AI_RESPONSE_INVALID', details: expect.objectContaining({ issues: [{ code: 'schema-mismatch', path: ['ambiguities'] }] }) }));
    assertDiagnosable(output.envelope);
    expect(result.commits.size).toBe(0);
    await expect(Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)])).resolves.toEqual(before);
  });
});
const GENERATED_INSTRUCTION_TEXT_FIELD = 'cita' + 'tion';
function generatedIntent(ref: ElementRef) {
  return { description: ref.name, roleHint: ref.role, startAnchor: 'L3', startColumn: 8, endAnchor: 'L3', endColumn: 14, citation: 'submit' };
}
const AI_STEP = Step.parse({
  id: 'ai-step',
  kind: 'ai',
  target: 'web',
  instruction: 'Click Submit',
  instructionCoverage: [{
    id: 'dashboard-reached',
    kind: 'success',
    sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 56 },
  }],
});

it.each(['stage2', 'stage3'] as const)('TEST-1 includes the run reference policy in the %s prompt', async (stage) => {
  const prompts: Partial<Record<'stage2' | 'stage3', string>> = {};
  const scenario = await createScenario({
    steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
    grounding: {},
    aiExecutor: createFakeAiExecutor({ execute: async (request) => {
      prompts[stage2Frontier(request) === undefined ? 'stage3' : 'stage2'] = request.prompt;
      return { data: { steps: [{ id: 'other', kind: 'action', target: 'web', action: 'navigate', url: '/dashboard' }], ambiguities: [] }, raw: '{}' };
    } }),
  });
  await heal(scenario.deps, OPTIONS);
  expect(prompts[stage]).toContain("To use a value that a capture step reads, write {{run.<variable>}} with that capture step's variable; for a variable named orderId, write {{run.orderId}}. Reference only a variable that an earlier step captures. Any other double-brace text, such as {{orderId}}, is never replaced and stays literal, so do not use it for a captured value. Do not give a capture step a variable name that also appears as literal double-brace text in the plan. In a navigate url, percent-encode double braces as %7B%7B and %7D%7D only when the prompt asks for a literal address that contains them.");
});

it.each(['a', 'b', 'c', 'literal secret and wrong reference', 'positive control'] as const)('TEST-12 checks Stage 2 before staging or replaying the candidate (%s)', async (kind) => {
  const { obligationFingerprintMatches } = await vi.importActual<typeof import('#core/ir/obligation-fingerprint.js')>('#core/ir/obligation-fingerprint.js');
  const original = kind === 'a' ? AI_STEP : Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' });
  const candidateUrl = {
    a: '/dashboard',
    b: '/{{x}}',
    c: '/dashboard',
    'literal secret and wrong reference': 'sk-abcdefghijklmnopqrstuvwxyz0123456789/{{x}}',
    'positive control': '/dashboard',
  }[kind];
  const replacement = Step.parse(kind === 'a' ? { ...original, instruction: 'Click Submit {{x}}' }
    : { ...original, url: candidateUrl });
  expect(obligationFingerprintMatches(original, replacement)).toBe(true);
  const capture = Step.parse({ id: 'capture-x', kind: 'capture', target: 'web', variable: 'x', intent: committedIntent(SUBMIT) });
  const retained = Step.parse({ id: 'retained', kind: 'action', target: 'web', action: 'navigate', url: '/{{x}}' });
  const providerStep = kind === 'a' ? {
    ...replacement,
    instructionCoverage: [{
      id: 'dashboard-reached', kind: 'success', startAnchor: 'L3', startColumn: 1, endAnchor: 'L3', endColumn: 56,
      [GENERATED_INSTRUCTION_TEXT_FIELD]: 'When I submit valid credentials, I reach the dashboard.',
    }],
    verificationIntent: [{ criterionId: 'dashboard-reached', assertion: { type: 'assert', check: 'text-visible', text: 'Dashboard' } }],
  } : replacement;
  let observeCandidate = false;
  let overlayObserved = false;
  const artifactWrites: string[] = [];
  let candidateReplays = 0;
  replayRunObserver.afterRun = (_deps, storage) => {
    if (overlayObserved) return;
    overlayObserved = true;
    const writeText = storage.writeText.bind(storage);
    vi.spyOn(storage, 'writeText').mockImplementation((path, bytes) => {
      if (observeCandidate && (path === PLAN || path === GROUNDING)) artifactWrites.push(path);
      return writeText(path, bytes);
    });
  };
  replayRunObserver.beforeRun = () => {
    if (observeCandidate) candidateReplays += 1;
  };
  generateRunObserver.beforeGenerate = () => { observeCandidate = false; };
  const scenario = await createScenario({
    steps: kind === 'a' ? [capture, original] : kind === 'c' ? [original, retained] : [original],
    grounding: kind === 'a' ? { [capture.id]: {
      ...groundingEntry(SUBMIT, FINGERPRINT),
      intentDigest: computeIntentDigest({ stepKind: 'capture', operation: 'capture', intent: committedIntent(SUBMIT) }),
    } } : {},
    sessionEntries: liveEntries(SUBMIT),
    aiExecutor: createFakeAiExecutor({
      executeAgentic: async (request) => {
        if (!observeCandidate) return { outcome: 'failure' };
        await request.controller.evaluateAssert({ type: 'assert', check: 'text-visible', text: 'Dashboard' }, 'dashboard-reached');
        return { outcome: 'success' };
      },
      execute: async (request) => {
        if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
        if (stage2Frontier(request) === undefined) return { data: { steps: [], ambiguities: [] }, raw: '{}' };
        observeCandidate = true;
        return { data: { steps: [providerStep], ambiguities: [] }, raw: '{}' };
      },
    }),
  });
  const result = await heal(scenario.deps, OPTIONS);
  expect(overlayObserved).toBe(true);
  const positive = kind === 'positive control';
  const trace = result.outcome.results[0]?.repairTrace?.filter((entry) => entry.stage === 'stage2');
  expect.soft(trace).toStrictEqual([positive
    ? { stage: 'stage2', stepId: original.id, outcome: 'accepted' }
    : { stage: 'stage2', stepId: original.id, outcome: 'rejected', reason: kind === 'literal secret and wrong reference' ? 'literal-secret' : 'obligation-mismatch' }]);
  if (positive) {
    expect(artifactWrites).toContain(PLAN);
    expect(artifactWrites).toContain(GROUNDING);
    expect(candidateReplays).toBeGreaterThan(0);
  } else {
    expect.soft(artifactWrites).toStrictEqual([]);
    expect(candidateReplays).toBe(0);
  }
});
const CONFIRMED_SUBMIT_STEPS = [
  Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
  Step.parse({ id: 'confirm-submit', kind: 'assert', target: 'web', check: 'text-visible', text: 'Dashboard', confirms: ['click-submit'] }),
];
type Stage2RequestContext = FrontierContext & {
  readonly trustedInputs?: {
    readonly repairHistory?: unknown;
    readonly allowedSecretNames?: readonly string[];
  };
};

function isElementBindingProposalRequest(request: { readonly prompt: string }): boolean {
  return request.prompt.includes('Return one ElementBindingProposal outcome.');
}

function elementBindingProposal(request: { readonly context?: unknown }) {
  const context = request.context as { readonly description?: string; readonly roleHint?: string; readonly accessibilityTree?: JsonValueT } | undefined;
  const matches: { role: string; name: string }[] = [];
  const visit = (value: JsonValueT): void => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
    if (context !== undefined && typeof value.role === 'string' && typeof value.name === 'string'
      && value.role === context.roleHint && value.name === context.description) {
      matches.push({ role: value.role, name: value.name });
    }
    if (Array.isArray(value.children)) {
      for (const child of value.children) visit(child);
    }
  };
  if (context?.accessibilityTree !== undefined) visit(context.accessibilityTree);
  const data = matches.length === 1
    ? { outcome: 'found' as const, ...matches[0]! }
    : { outcome: 'none' as const };
  return { data: { proposal: data }, raw: JSON.stringify({ proposal: data }) };
}

function freshFingerprint(
  entries: ReadonlyMap<string, FakeBrowserSessionEntry>,
  ref: ElementRef = SUBMIT,
): Fingerprint {
  const result = computeAccessibilityFingerprint(healAccessibilityTree(entries), ref, []);
  if (result.kind !== 'ok') {
    throw new Error('The heal fixture must contain exactly one matching target.');
  }

  return result.fingerprint;
}

function liveEntries(...refs: readonly ElementRef[]): Map<string, FakeBrowserSessionEntry> {
  const entries = new Map(refs.map((ref) => [elementRefKey(ref), { exists: true, currentFingerprint: FINGERPRINT }]));
  for (const ref of refs) {
    entries.set(elementRefKey(ref), { exists: true, currentFingerprint: freshFingerprint(entries, ref) });
  }

  return entries;
}

function createDeletableStorage(): { readonly storage: StorageAdapter; readonly deleteFile: (path: string) => void; } {
  const base = createInMemoryStorage();
  const deleted = new Set<string>();
  const missing = (path: string): Error => Object.assign(new Error(`Cannot read non-file path: ${path}`), { code: 'ENOENT' });

  return {
    storage: {
      ...base,
      async readText(path) {
        if (deleted.has(path)) throw missing(path);
        return base.readText(path);
      },
      async readTextSnapshot(path) {
        if (deleted.has(path)) throw missing(path);
        return base.readTextSnapshot(path);
      },
      async writeText(path, content) {
        deleted.delete(path);
        return base.writeText(path, content);
      },
      async readBinary(path) {
        if (deleted.has(path)) throw missing(path);
        return base.readBinary(path);
      },
      async writeBinary(path, content) {
        deleted.delete(path);
        return base.writeBinary(path, content);
      },
      async exists(path) {
        return !deleted.has(path) && base.exists(path);
      },
    },
    deleteFile(path) {
      deleted.add(path);
    },
  };
}

function isTrackedArtifact(path: string): boolean {
  return path === PLAN || path === GROUNDING;
}

function textSnapshot(text: string): { readonly text: string; readonly bytes: Uint8Array } {
  return { text, bytes: new TextEncoder().encode(text) };
}

function withTrackedLegacyReadTrap(storage: StorageAdapter): StorageAdapter {
  return {
    ...storage,
    async readText(path) {
      if (isTrackedArtifact(path)) throw new Error(`Legacy tracked text read: ${path}`);
      return storage.readText(path);
    },
    async readBinary(path) {
      if (isTrackedArtifact(path)) throw new Error(`Legacy tracked binary read: ${path}`);
      return storage.readBinary(path);
    },
  };
}

async function createBothArtifactRepairScenario(storage?: StorageAdapter): Promise<HealScenario> {
  const repaired: GeneratedPlanResponse = {
    steps: [{ id: 'navigate-dashboard', kind: 'action', target: 'web', action: 'navigate', url: '/dashboard' }],
    ambiguities: [],
  };
  return createScenario({
    ...(storage === undefined ? {} : { storage }),
    steps: [Step.parse({ id: 'navigate-dashboard', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
    grounding: {},
    aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: repaired, raw: JSON.stringify(repaired) }) }),
  });
}

describe('heal executor preflight (TEST-12)', () => {
  it.each([
    ['action capability', new Set<UiCapability>(UI_CAPABILITIES.filter((capability) => capability !== 'click')), ['click']],
    ['resolve-only snapshot capability', new Set<UiCapability>(UI_CAPABILITIES.filter((capability) => capability !== 'snapshot')), ['snapshot']],
  ] as const)('stops before baseline replay when the executor lacks %s', async (_case, capabilities, missing) => {
    const scenario = await createScenario();
    const executor = createFakeUiExecutor(scenario.sessionFactory, {}, capabilities);
    const uiExecutor = vi.fn<HealDeps['uiExecutor']>(() => executor);
    const events = createRecordingEventSink();
    const replayStarts = vi.fn();
    replayRunObserver.beforeRun = replayStarts;
    const groundingBefore = await scenario.storage.readText(GROUNDING);
    const result = await heal({ ...scenario.deps, uiExecutor, events: events.sink }, OPTIONS);

    expect(result.outcome.results).toEqual([]);
    expect(result.outcome.errors).toHaveLength(1);
    expect(result.outcome.errors[0]).toMatchObject({
      file: OPTIONS.files[0],
      error: {
        kind: 'executor-unsupported',
        exitCode: 2,
        details: { target: 'web', executor: 'playwright', reason: 'capability-missing', missing },
      },
    });
    expect(reportError(result.outcome.errors[0]!.error, { scope: 'case', caseId: OPTIONS.files[0]! })).toMatchObject({
      scope: 'case', kind: 'usage', code: 'EXECUTOR_UNSUPPORTED',
      details: { target: 'web', executor: 'playwright', reason: 'capability-missing', missing },
    });
    expect(uiExecutor).toHaveBeenCalledWith(RESOLVED_TARGETS.web.executor);
    expect(executor.launches).toEqual([]);
    expect(scenario.sessionFactory).not.toHaveBeenCalled();
    expect(replayStarts).not.toHaveBeenCalled();
    expect(events.emitted().filter((event) => event.type === 'ai-call')).toEqual([]);
    expect(scenario.deps.resolveAiExecutor).not.toHaveBeenCalled();
    expect(scenario.textWrites).not.toHaveBeenCalled();
    await expect(scenario.storage.readText(GROUNDING)).resolves.toBe(groundingBefore);
    expect(result.commits.size).toBe(0);
  });

  it('continues through preflight when the executor provides all required capabilities', async () => {
    const scenario = await createScenario({ sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]) });
    const executor = createFakeUiExecutor(scenario.sessionFactory);
    const uiExecutor = vi.fn<HealDeps['uiExecutor']>(() => executor);
    const result = await heal({ ...scenario.deps, uiExecutor }, OPTIONS);

    expect(result.outcome.errors).toEqual([]);
    expect(result.outcome.results[0]).toMatchObject({ file: OPTIONS.files[0] });
    expect(uiExecutor).toHaveBeenCalled();
    expect(executor.launches.length).toBeGreaterThan(0);
  });
});

describe('heal validated overlay capability', () => {
  it('exposes tracked snapshots only through successful heal preflight', async () => {
    const scenario = await createScenario({
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]),
    });
    const captured: StorageAdapter[] = [];
    replayRunObserver.afterRun = async (_deps, storage) => { captured.push(storage as StorageAdapter); };

    await heal(scenario.deps, OPTIONS);

    expect(captured).not.toHaveLength(0);
    await expect(captured[0]!.readText(PLAN)).resolves.toBe(await scenario.storage.readText(PLAN));
  });

  it('serves optional tracked snapshots from its validated buffer and delegates an untracked optional snapshot to base storage', async () => {
    const scenario = await createScenario({
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]),
    });
    const extra = `${TEST_DIR}/untracked.txt`;
    await scenario.storage.writeText(extra, 'base optional snapshot');
    let observed = false;
    replayRunObserver.afterRun = async (_deps, storage) => {
      if (observed) return;
      observed = true;
      await expect(storage.readTextSnapshotIfExists(PLAN)).resolves.toEqual(textSnapshot(await scenario.storage.readText(PLAN)));
      await storage.writeText(PLAN, 'buffered optional snapshot');
      await expect(storage.readTextSnapshotIfExists(PLAN)).resolves.toEqual(textSnapshot('buffered optional snapshot'));
      await expect(storage.readTextSnapshotIfExists(extra)).resolves.toEqual(textSnapshot('base optional snapshot'));
    };

    await heal(scenario.deps, OPTIONS);
    expect(observed).toBe(true);
  });

  it('rejects exclusive config updates from the heal overlay with its policy FsIoError', async () => {
    const scenario = await createScenario({
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]),
    });
    let observed = false;
    replayRunObserver.afterRun = async (_deps, storage) => {
      if (observed) return;
      observed = true;
      await expect(storage.updateTextExclusive('/workspace/ambercast.config.json', () => '{}'))
        .rejects.toMatchObject({ kind: 'fs-io', message: expect.stringMatching(/config updates not permitted during heal/i) });
    };

    await heal(scenario.deps, OPTIONS);
    expect(observed).toBe(true);
  });

  it.each(['', 'こんにちは世界'] as const)('keeps validated preimages after base mutation/deletion and then exposes buffered %j through all read views', async (content) => {
    const deletable = createDeletableStorage();
    const scenario = await createScenario({
      storage: deletable.storage,
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]),
    });
    const planSnapshot = await scenario.storage.readTextSnapshot(PLAN);
    const groundingSnapshot = await scenario.storage.readTextSnapshot(GROUNDING);
    let observed = false;
    replayRunObserver.afterRun = async (_deps, storage) => {
      if (observed) return;
      observed = true;
      await scenario.storage.writeText(PLAN, 'base changed after preflight');
      deletable.deleteFile(GROUNDING);

      const callerOwned = await storage.readTextSnapshot(PLAN);
      callerOwned.bytes.fill(0);
      await expect(storage.readTextSnapshot(PLAN)).resolves.toEqual(planSnapshot);

      await expect(Promise.all([
        storage.readText(PLAN), storage.readTextSnapshot(PLAN), storage.readBinary(PLAN), storage.exists(PLAN),
        storage.readText(GROUNDING), storage.readTextSnapshot(GROUNDING), storage.readBinary(GROUNDING), storage.exists(GROUNDING),
      ])).resolves.toEqual([
        planSnapshot.text, planSnapshot, planSnapshot.bytes, true,
        groundingSnapshot.text, groundingSnapshot, groundingSnapshot.bytes, true,
      ]);

      await storage.writeText(PLAN, content);
      await expect(Promise.all([
        storage.readText(PLAN), storage.readTextSnapshot(PLAN), storage.readBinary(PLAN), storage.exists(PLAN),
      ])).resolves.toEqual([
        content, textSnapshot(content), new TextEncoder().encode(content), true,
      ]);

      await storage.writeText(GROUNDING, content);
      await expect(Promise.all([
        storage.readText(GROUNDING), storage.readTextSnapshot(GROUNDING), storage.readBinary(GROUNDING), storage.exists(GROUNDING),
      ])).resolves.toEqual([
        content, textSnapshot(content), new TextEncoder().encode(content), true,
      ]);
    };

    await heal(scenario.deps, OPTIONS);
    expect(observed).toBe(true);
  });
});

describe('heal state-machine contract', () => {
  it('TEST-18 gates only Plan-referenced non-idempotent targets before launching sessions', async () => {
    const scenario = await createScenario();
    const definitions = {
      A: { surface: 'web', baseUrl: 'https://a.example.test' },
      B: { surface: 'web', baseUrl: 'https://b.example.test' },
    } as const;
    const plan = {
      schemaVersion: PLAN_SCHEMA_VERSION,
      source: { inputsDigest: computeInputsDigest({
        normalizedTestMd: normalizeTestMd(PROMPT), schemaVersion: PLAN_SCHEMA_VERSION,
        generatorPromptTemplateFingerprint: promptTemplateFingerprint(),
        planProducerBundleFingerprint: planProducerBundleFingerprint(),
        targetDefinitions: definitions as unknown as Parameters<typeof computeInputsDigest>[0]['targetDefinitions'],
      }) },
      targets: definitions,
      steps: [
        { id: 'visit-a', kind: 'action', action: 'navigate', target: 'A', url: '/start' },
        { id: 'visit-b', kind: 'action', action: 'navigate', target: 'B', url: '/start' },
      ],
    };
    await scenario.storage.writeText(PLAN, toCanonicalArtifactText(plan as JsonValueT));
    await scenario.storage.writeText(GROUNDING, toCanonicalArtifactText({
      schemaVersion: GROUNDING_SCHEMA_VERSION,
      planDigest: computePlanDigest(PlanDocument.parse(plan)),
      entries: {},
    } as JsonValueT));
    const driver = createFakeUiExecutor({ A: () => createFakeBrowserSession(new Map()) }, definitions);
    const uiExecutor = vi.fn<HealDeps['uiExecutor']>(() => driver);
    const targets = {
      A: { ...definitions.A, executor: { kind: 'playwright' as const, browser: 'chromium' as const }, healReplayIsolation: 'idempotent' as const, resolveTimeoutMs: 5000 },
      B: { ...definitions.B, executor: { kind: 'playwright' as const, browser: 'chromium' as const }, healReplayIsolation: 'stateful' as const, resolveTimeoutMs: 5000 },
      C: { surface: 'web' as const, baseUrl: 'https://c.example.test', executor: { kind: 'playwright' as const, browser: 'chromium' as const }, healReplayIsolation: 'stateful' as const, resolveTimeoutMs: 5000 },
    };
    const result = await heal({ ...scenario.deps, uiExecutor, config: { ...scenario.deps.config, targets, defaultTarget: 'A' } }, OPTIONS);
    expect(result.outcome.errors).toEqual([expect.objectContaining({
      error: expect.objectContaining({
        kind: 'config-invalid', exitCode: 2,
        message: 'Healing requires every target referenced by the plan to set healReplayIsolation to idempotent.',
        details: { targets: ['B'] },
      }),
    })]);
    expect(driver.launches).toEqual([]);
    expect(uiExecutor).not.toHaveBeenCalled();

    const replayOperations: string[] = [];
    const replayDriver = createFakeUiExecutor({
      A: () => createFakeBrowserSession(new Map(), { baseUrl: definitions.A.baseUrl, onPerform: () => replayOperations.push('A') }),
      B: () => createFakeBrowserSession(new Map(), { baseUrl: definitions.B.baseUrl, onPerform: () => replayOperations.push('B') }),
    }, definitions);
    const replay = await heal({
      ...scenario.deps,
      uiExecutor: () => replayDriver,
      config: { ...scenario.deps.config, targets: { ...targets, B: { ...targets.B, healReplayIsolation: 'idempotent' } }, defaultTarget: 'A' },
    }, OPTIONS);
    expect(replay.outcome.errors).toEqual([]);
    expect(replayDriver.launches).toEqual([definitions.A, definitions.B]);
    expect(replayOperations).toEqual(['A', 'B']);
    const executed = replay.outcome.results[0] as unknown as { sessions?: Record<string, unknown>; steps?: readonly { target?: string }[] };
    expect(Object.keys(executed.sessions ?? {}).sort()).toEqual(Object.keys(definitions).sort());
    expect(executed.sessions).toEqual({
      A: { surface: 'web', executor: { kind: 'playwright', browser: 'chromium' }, state: 'closed' },
      B: { surface: 'web', executor: { kind: 'playwright', browser: 'chromium' }, state: 'closed' },
    });
    expect(executed.steps?.map((step) => step.target)).toEqual(['A', 'B']);
  });
  it.each([
    ['outside the test directory', '/workspace/outside.test.md', 'outside-test-dir'],
    ['inside the test directory without the test suffix', `${TEST_DIR}/login.md`, 'not-test-md'],
    ['anonymous inside the test directory', `${TEST_DIR}/.test.md`, 'no-name'],
  ] as const)('rejects a literal prompt path %s before healing work begins', async (_description, path, reason) => {
    const scenario = await createScenario();

    await expect(heal(scenario.deps, { ...OPTIONS, files: [path] })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      exitCode: 2,
      details: { path, reason },
    } satisfies Partial<PromptPathInvalidError>);
  });

  it('keeps list mode lenient for an ineligible literal prompt path', async () => {
    const scenario = await createScenario();
    const path = '/workspace/outside.test.md';

    await expect(heal(scenario.deps, { ...OPTIONS, files: [path], list: true })).resolves.toEqual({
      outcome: { results: [], errors: [], noTestsFound: false, listed: [{ file: path }], skipped: [], interrupted: false },
      commits: new Map(),
    });
  });

  it('preflights the whole selection before reading an eligible first prompt or dispatching AI', async () => {
    const scenario = await createScenario();
    const eligiblePath = OPTIONS.files[0]!;
    const ineligiblePath = `${TEST_DIR}/ineligible.md`;
    const readText = vi.spyOn(scenario.storage, 'readText');
    const exists = vi.spyOn(scenario.storage, 'exists');
    const writeText = vi.spyOn(scenario.storage, 'writeText');

    await expect(heal(scenario.deps, { ...OPTIONS, files: [eligiblePath, ineligiblePath] })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      details: { path: ineligiblePath, reason: 'not-test-md' },
    } satisfies Partial<PromptPathInvalidError>);
    expect(readText).not.toHaveBeenCalledWith(eligiblePath);
    expect(exists).not.toHaveBeenCalledWith(scenario.deps.layout.planPathFor(eligiblePath));
    expect(writeText).not.toHaveBeenCalled();
    expect(scenario.deps.resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('rejects an ineligible path before observing an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled before selection'));
    const scenario = await createScenario({ signal: controller.signal });
    const path = `${TEST_DIR}/ineligible.md`;

    await expect(heal(scenario.deps, { ...OPTIONS, files: [path] })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      details: { path, reason: 'not-test-md' },
    } satisfies Partial<PromptPathInvalidError>);
  });

  it('reports the first ineligible file reason in document order', async () => {
    const scenario = await createScenario();
    const firstPath = `${TEST_DIR}/.test.md`;
    const secondPath = '/workspace/outside.test.md';

    await expect(heal(scenario.deps, { ...OPTIONS, files: [firstPath, secondPath] })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      details: { path: firstPath, reason: 'no-name' },
    } satisfies Partial<PromptPathInvalidError>);
  });

  function injectReplayIntegrityViolation(when: (call: number, options: { readonly resolve?: boolean }) => boolean, violation: IntegrityViolationError): () => number {
    let call = 0;
    replayRunObserver.afterRun = (_deps, _storage, options, outcome) => {
      call += 1;
      if (when(call, options)) {
        (outcome.results[0] as { error?: IntegrityViolationError } | undefined)!.error = violation;
      }
    };
    return () => call;
  }

  function expectCaseScopedIntegrityFailure(result: Awaited<ReturnType<typeof heal>>, violation: IntegrityViolationError): void {
    expect(result.outcome.results).toEqual([]);
    expect(result.outcome.errors).toEqual([{ file: OPTIONS.files[0], error: violation }]);
    expect(result.commits.size).toBe(0);
  }

  it('aborts at the cache-only baseline when its replay carries an integrity violation', async () => {
    const violation = new IntegrityViolationError('baseline evidence escaped containment');
    const scenario = await createScenario();
    const calls = injectReplayIntegrityViolation((call, options) => call === 1 && options.resolve === false, violation);

    const result = await heal(scenario.deps, OPTIONS);

    expectCaseScopedIntegrityFailure(result, violation);
    expect(calls()).toBe(1);
    expect(scenario.deps.resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('uses resolve false for the baseline and true for every subsequent repair replay', async () => {
    let agenticAttempts = 0;
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        agenticAttempts += 1;
        if (agenticAttempts === 1) return { outcome: 'failure' };
        await request.controller.evaluateAssert({ type: 'assert', check: 'text-visible', text: 'Dashboard' }, 'dashboard-reached');
        return { outcome: 'success' };
      },
      execute: async () => ({ data: { confirmed: true }, raw: '{"confirmed":true}' }),
    });
    const scenario = await createScenario({ steps: [AI_STEP], grounding: {}, aiExecutor: executor });
    const resolves: boolean[] = [];
    replayRunObserver.afterRun = (_deps, _storage, options) => {
      resolves.push(options.resolve === true);
    };

    await heal(scenario.deps, OPTIONS);

    expect(resolves).toEqual([false, true, true]);
  });

  /*
   * A declared executor failure already produces a classified replay error.
   * Recording the call count before each replay proves the final replay ran,
   * while observing its error checks classification without forging it.
   */
  it('reports a declared failure from the Stage-applied final replay without changing heal exit one', async () => {
    let attempts = 0;
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        attempts += 1;
        void request;
        return { outcome: 'failure' };
      },
      execute: async (request) => ({
        data: stage2Frontier(request) === undefined
          ? { steps: [{
            id: AI_STEP.id, kind: 'ai', target: 'web', instruction: 'Click Submit',
            instructionCoverage: [{
              id: 'dashboard-reached', kind: 'success', startAnchor: 'L3', startColumn: 1,
              endAnchor: 'L3', endColumn: 56,
              [GENERATED_INSTRUCTION_TEXT_FIELD]: 'When I submit valid credentials, I reach the dashboard.',
            }],
            verificationIntent: [{ criterionId: 'dashboard-reached', assertion: { type: 'assert', check: 'text-visible', text: 'Dashboard' } }],
          }], ambiguities: [] }
          : { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/ignored' }], ambiguities: [] },
        raw: '{}',
      }),
    });
    const scenario = await createScenario({ steps: [AI_STEP], grounding: {}, aiExecutor: executor });
    const callsBeforeReplays: number[] = [];
    const finalReplayErrors: unknown[] = [];
    replayRunObserver.beforeRun = () => { callsBeforeReplays.push(attempts); };
    replayRunObserver.afterRun = (_deps, _storage, options, outcome) => {
      if (options.resolve === true) finalReplayErrors.push(outcome.results[0]?.error);
    };
    const result = await heal(scenario.deps, OPTIONS);
    expect(attempts).toBe(3);
    expect(callsBeforeReplays.at(-1)).toBeLessThan(attempts);
    expect(finalReplayErrors.at(-1)).toBeInstanceOf(AgenticStepFailedError);
    expect(result.outcome.errors).toEqual([]);
    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage3', outcome: 'not-passing', firstFailureIndex: 0 }]));
    expect(result.outcome.results[0]?.finalReplayError).toBeInstanceOf(AgenticStepFailedError);
    expect(result.outcome.results[0]?.stage3Error).toBeUndefined();
    const report = buildHealReport({ startedAt: '2026-08-09T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false },
      outcome: { ...result.outcome, results: result.outcome.results.map((row) => ({ ...row, application: 'no-artifact-change' as const })) },
    });
    expect(report.exitCode).toBe(1);
    expect(report.envelope.errors).toEqual([expect.objectContaining({
      scope: 'case', caseId: OPTIONS.files[0], code: 'AGENTIC_STEP_FAILED',
      details: { stepId: AI_STEP.id, actions: 0, assertions: 0,
        passedAssertions: 0, failedAssertions: 0, targetRejections: 0 },
    })]);
    assertDiagnosable(report.envelope);
  });

  /*
   * Secret-set rejection must retain the executor's classified failure.
   * Read-only replay observations establish that
   * the final invocation and its error are real, rather than injected by a test.
   */
  it('reports the classified agentic error from the best-candidate replay after Stage 3 secret-set rejection', async () => {
    let declarations = 0;
    const executor = createFakeAiExecutor({
      async executeAgentic() { declarations += 1; return { outcome: 'failure' }; },
      execute: async (request) => ({ data: stage2Frontier(request) === undefined
        ? { steps: [{ id: 'candidate', kind: 'action', target: 'web', action: 'fill-secret', intent: generatedIntent(PASSWORD), secret: { allowedName: 'other' } }], ambiguities: [] }
        : { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/ignored' }], ambiguities: [] }, raw: '{}' }),
    });
    const scenario = await createScenario({
      steps: [AI_STEP, Step.parse({ id: 'retained', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD), secretRef: '{{secrets.password}}' })],
      grounding: {}, aiExecutor: executor,
    });
    const callsBeforeReplays: number[] = [];
    const finalReplayErrors: unknown[] = [];
    replayRunObserver.beforeRun = () => { callsBeforeReplays.push(declarations); };
    replayRunObserver.afterRun = (_deps, _storage, options, outcome) => {
      if (options.resolve === true) finalReplayErrors.push(outcome.results[0]?.error);
    };
    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, secrets: { allow: ['other', 'password'] } } }, OPTIONS);
    expect(declarations).toBeGreaterThan(0);
    expect(callsBeforeReplays.at(-1)).toBeLessThan(declarations);
    expect(finalReplayErrors.at(-1)).toBeInstanceOf(AgenticStepFailedError);
    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage3', outcome: 'secret-set-rejected' }]));
    expect(result.outcome.errors).toEqual([]);
    expect(result.outcome.results[0]?.finalReplayError).toBeInstanceOf(AgenticStepFailedError);
    const report = buildHealReport({ startedAt: '2026-08-09T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false },
      outcome: { ...result.outcome, results: result.outcome.results.map((row) => ({ ...row, application: 'no-artifact-change' as const })) },
    });
    expect(report.exitCode).toBe(1);
    expect(report.envelope.errors).toEqual([expect.objectContaining({
      scope: 'case', caseId: OPTIONS.files[0], code: 'AGENTIC_STEP_FAILED',
      details: { stepId: AI_STEP.id, actions: 0, assertions: 0,
        passedAssertions: 0, failedAssertions: 0, targetRejections: 0 },
    })]);
    assertDiagnosable(report.envelope);
  });

  it('aborts at the initial live measurement when its replay carries an integrity violation', async () => {
    const violation = new IntegrityViolationError('initial live evidence escaped containment');
    const sessionEntries = new Map([[elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }]]);
    const scenario = await createScenario({ sessionEntries });
    replayRunObserver.beforeRun = (_deps, _storage, options) => {
      if (options.resolve === true) sessionEntries.set(elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT });
    };
    let injected = false;
    let injectionCount = 0;
    replayRunObserver.afterRun = (_deps, _storage, options, outcome) => {
      if (injected || options.resolve !== true) return;
      const replay = outcome.results[0] as { error?: IntegrityViolationError } | undefined;
      if (replay === undefined) return;
      replay.error = violation;
      injected = true;
      injectionCount += 1;
    };

    const result = await heal(scenario.deps, OPTIONS);

    expectCaseScopedIntegrityFailure(result, violation);
    expect(injectionCount).toBe(1);
    expect(result.outcome.errors[0]?.error).toBe(violation);
    expect(scenario.deps.resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('aborts a live AI replay when run swallows a missing pending dispatch', async () => {
    const scenario = await createScenario({ steps: [AI_STEP], grounding: {} });
    replayRunObserver.dropFirstLiveAiCall = true;

    const result = await heal(scenario.deps, OPTIONS);

    expect(replayRunObserver.droppedCount).toBe(1);
    expect(result.outcome.results).toEqual([]);
    expect(result.commits.size).toBe(0);
    expect(result.outcome.errors).toEqual([
      expect.objectContaining({
        file: OPTIONS.files[0],
        error: expect.any(UnexpectedCrashError),
      }),
    ]);
    expect(result.outcome.errors[0]?.error.cause).toMatchObject({ reason: 'missing-pending-ai-call' });
  });

  it('aborts at the Stage-1 replay when its replay carries an integrity violation', async () => {
    const violation = new IntegrityViolationError('stage one evidence escaped containment');
    const sessionEntries = liveEntries(SUBMIT);
    const quotedSpan = { startLine: 3, startColumn: 9, endLine: 3, endColumn: 15 } as const;
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: {
        description: 'Submit', roleHint: 'button', sourceSpan: quotedSpan,
        quote: { text: 'Submit', sourceSpan: quotedSpan },
      } }), Step.parse({ id: 'confirm-submit', kind: 'assert', target: 'web', check: 'text-visible', text: 'Dashboard', confirms: ['click-submit'] })],
      prompt: PROMPT.replace('submit', '"Submit"'),
      grounding: {},
      sessionEntries,
      aiExecutor: createFakeAiExecutor({ execute: async () => { throw new AiExecutorUnavailableError('AI is unavailable.'); } }),
    });
    let performed = false;
    scenario.sessionFactory.mockImplementation(() => createFakeBrowserSession(sessionEntries, {
      baseUrl: TARGETS.web.baseUrl,
      currentUrl: TARGETS.web.baseUrl,
      snapshot: healSnapshot(sessionEntries),
      onPerform() {
        if (!performed) {
          performed = true;
          throw new Error('The first live action failed before Stage 1 retried it.');
        }
      },
    }));
    const calls = injectReplayIntegrityViolation((call, options) => call === 3 && options.resolve === true, violation);

    const result = await heal(scenario.deps, OPTIONS);

    expect(calls()).toBe(3);
    expect(scenario.deps.resolveAiExecutor).not.toHaveBeenCalled();
    expectCaseScopedIntegrityFailure(result, violation);
    expect(calls()).toBe(3);
  });

  it('aborts at a Stage-2 candidate replay even when its failure index would advance the frontier', async () => {
    const violation = new IntegrityViolationError('stage two candidate evidence escaped containment');
    const response: GeneratedPlanResponse = {
      steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'after-submit', kind: 'assert', target: 'web', check: 'text-visible', text: 'Dashboard', confirms: ['click-submit'] }),
      ],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: response, raw: JSON.stringify(response) } }),
      assertOutcome: { passed: false, message: 'Dashboard is absent.' },
    });
    let candidateSteps: readonly { readonly id: string; readonly status: string }[] | undefined;
    const calls = injectReplayIntegrityViolation((call, options) => call === 4 && options.resolve === true, violation);
    const injectViolation = replayRunObserver.afterRun;
    replayRunObserver.afterRun = (deps, storage, options, outcome) => {
      if (calls() === 3 && options.resolve === true) {
        candidateSteps = outcome.results[0]?.result.steps.map(({ id, status }) => ({ id, status }));
      }
      return injectViolation?.(deps, storage, options, outcome);
    };

    const result = await heal(scenario.deps, OPTIONS);

    expect(candidateSteps).toEqual([
      { id: 'click-submit', status: 'passed' },
      { id: 'after-submit', status: 'failed' },
    ]);
    expectCaseScopedIntegrityFailure(result, violation);
    expect(calls()).toBe(4);
  });

  it('keeps a repairable Stage-2 candidate replay on the ordinary no-advance path', async () => {
    const violation = new PlanNavigationResolutionError('The Stage two candidate replay could not resolve its navigation.');
    const events = createRecordingEventSink();
    const candidate: GeneratedPlanResponse = {
      steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) }], ambiguities: [],
    };
    const scenario = await createScenario({
      aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: candidate, raw: JSON.stringify(candidate) }) }),
    });
    let replayCalls = 0;
    let candidateFirstFailureIndex: number | undefined;
    replayRunObserver.afterRun = (_deps, _storage, options, outcome) => {
      replayCalls += 1;
      if (replayCalls !== 4 || options.resolve === false) return;
      const replay = outcome.results[0];
      candidateFirstFailureIndex = replay?.result.steps.findIndex((step) => step.status === 'failed' || step.status === 'error');
      (replay as { error?: IntegrityViolationError } | undefined)!.error = violation;
    };

    const result = await heal({ ...scenario.deps, events: events.sink }, OPTIONS);
    const outcome = result.outcome.results[0]!;

    expect(candidateFirstFailureIndex).toBe(0);
    expect(outcome.baselineFirstFailureIndex).toBe(0);
    expect(events.emitted()).toContainEqual({ type: 'heal-stage2-rejected', stepId: 'click-submit', reason: 'no-advance' });
    expect(result.outcome.errors).toEqual([]);
    expect(result.commits.size).toBe(0);
  });

  it('fails closed when a Stage-2 candidate replay carries a PlanNavigationResolutionError subclass', async () => {
    class TestSubclassNavigationError extends PlanNavigationResolutionError {}

    const originalUrl = '/p239original';
    const candidateUrl = '/p239candidate';
    const violation = new TestSubclassNavigationError('The subclassed navigation failure escaped the Stage-2 candidate replay.');
    const recording = createRecordingEventSink();
    const candidate: GeneratedPlanResponse = {
      steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: candidateUrl }], ambiguities: [],
    };
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: originalUrl }),
        Step.parse({ id: 'after-repair', kind: 'assert', target: 'web', check: 'text-visible', text: 'Dashboard' }),
      ],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: candidate, raw: JSON.stringify(candidate) }) }),
      assertOutcome: { passed: false, message: 'Dashboard is absent.' },
      uiExecutor: vi.fn<HealDeps['uiExecutor']>(() => createFakeUiExecutor(() => createFakeBrowserSession(new Map(), {
        baseUrl: TARGETS.web.baseUrl,
        currentUrl: TARGETS.web.baseUrl,
        snapshot: healSnapshot(new Map()),
        onPerform() { throw new Error('The Stage-2 navigation fixture must remain at its failing frontier.'); },
      }))),
    });
    let dispatchEventsAtInjection: readonly RunEvent[] | undefined;
    let injected = false;
    replayRunObserver.afterRun = async (_deps, storage, _options, outcome) => {
      const candidatePlan = await storage.readText(PLAN);
      if (!candidatePlan.includes(candidateUrl)) return;

      dispatchEventsAtInjection = recording.emitted().filter((event) => event.type === 'ai-call' || event.type === 'heal-stage2-rejected');
      (outcome.results[0] as { error?: IntegrityViolationError } | undefined)!.error = violation;
      injected = true;
    };

    const result = await heal({ ...scenario.deps, events: recording.sink }, OPTIONS);

    expect(injected).toBe(true);
    expect(recording.emitted().filter((event) => event.type === 'ai-call' || event.type === 'heal-stage2-rejected')).toEqual(dispatchEventsAtInjection);
    expectCaseScopedIntegrityFailure(result, violation);
  });

  it('aborts at the Stage-3 replay when its replay carries an integrity violation', async () => {
    const violation = new IntegrityViolationError('stage three evidence escaped containment');
    const invalidStage2: GeneratedPlanResponse = { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) }], ambiguities: [] };
    const stage3: GeneratedPlanResponse = { steps: [{ id: 'regenerated-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) }], ambiguities: [] };
    let generation = 0;
    let launch = 0;
    const scenario = await createScenario({
      grounding: {},
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => {
        const entries = launch++ === 2 ? liveEntries(SUBMIT) : new Map();
        return createFakeBrowserSession(entries, { baseUrl: TARGETS.web.baseUrl, currentUrl: TARGETS.web.baseUrl, snapshot: healSnapshot(entries) });
      })),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: generation++ === 0 ? invalidStage2 : stage3, raw: '{}' } }),
    });
    const calls = injectReplayIntegrityViolation((call, options) => call === 3 && options.resolve === true, violation);

    const result = await heal(scenario.deps, OPTIONS);

    expectCaseScopedIntegrityFailure(result, violation);
    expect(calls()).toBe(3);
  });

  it('does not absorb an IntegrityViolationError via GenerateFileOutcome.error from Stage-3 generation', async () => {
    const violation = new IntegrityViolationError('Stage three generator crossed a containment boundary');
    const invalidStage2: GeneratedPlanResponse = { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) }], ambiguities: [] };
    let generation = 0;
    let generatedItem: { readonly status: string; readonly error?: unknown } | undefined;
    generateRunObserver.afterGenerate = (outcome) => { generatedItem = outcome.results[0]; };
    const scenario = await createScenario({
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
        if (generation++ === 0) return { data: invalidStage2, raw: '{}' };
        throw violation;
      } }),
    });

    const result = await heal(scenario.deps, OPTIONS);

    expectCaseScopedIntegrityFailure(result, violation);
    expect(generatedItem).toMatchObject({ status: 'failed', error: violation });
  });

  it('does not absorb an exact PlanNavigationResolutionError via GenerateFileOutcome.error from Stage-3 generation', async () => {
    const violation = new PlanNavigationResolutionError('Stage three generation produced a navigation-resolution failure.');
    const invalidStage2: GeneratedPlanResponse = { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) }], ambiguities: [] };
    let generation = 0;
    let generatedItem: { readonly status: string; readonly error?: unknown } | undefined;
    generateRunObserver.afterGenerate = (outcome) => { generatedItem = outcome.results[0]; };
    const scenario = await createScenario({
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
        if (generation++ === 0) return { data: invalidStage2, raw: '{}' };
        throw violation;
      } }),
    });

    const result = await heal(scenario.deps, OPTIONS);

    expectCaseScopedIntegrityFailure(result, violation);
    expect(generatedItem).toMatchObject({ status: 'failed', error: violation });
  });

  it('does not absorb a PlanNavigationResolutionError subclass via GenerateFileOutcome.error from Stage-3 generation', async () => {
    class TestIntegritySubclass extends PlanNavigationResolutionError {}

    const violation = new TestIntegritySubclass('Stage three generation produced a subclassed navigation-resolution failure.');
    const invalidStage2: GeneratedPlanResponse = { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) }], ambiguities: [] };
    let generation = 0;
    let generatedItem: { readonly status: string; readonly error?: unknown } | undefined;
    generateRunObserver.afterGenerate = (outcome) => { generatedItem = outcome.results[0]; };
    const scenario = await createScenario({
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
        if (generation++ === 0) return { data: invalidStage2, raw: '{}' };
        throw violation;
      } }),
    });

    const result = await heal(scenario.deps, OPTIONS);

    expectCaseScopedIntegrityFailure(result, violation);
    expect(generatedItem).toMatchObject({ status: 'failed', error: violation });
  });

  it('fails closed when generate() itself rejects before producing a GenerateFileOutcome', async () => {
    const violation = new IntegrityViolationError('Stage three generation rejected before producing an outcome.');
    const invalidStage2: GeneratedPlanResponse = { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) }], ambiguities: [] };
    let generation = 0;
    let afterGenerateRan = false;
    generateRunObserver.rejectWith = violation;
    generateRunObserver.afterGenerate = () => { afterGenerateRan = true; };
    const scenario = await createScenario({
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
        if (generation++ === 0) return { data: invalidStage2, raw: '{}' };
        throw new Error('The mocked generate() rejection must happen before this executor call.');
      } }),
    });

    const result = await heal(scenario.deps, OPTIONS);

    expect(afterGenerateRan).toBe(false);
    expectCaseScopedIntegrityFailure(result, violation);
  });

  it('does not absorb a PlanNavigationResolutionError from the Stage-3 executor resolver', async () => {
    const violation = new PlanNavigationResolutionError('The Stage three executor resolver reported a navigation-resolution failure.');
    const scenario = await createScenario({ launchFailure: true });

    const result = await heal({
      ...scenario.deps,
      resolveAiExecutor: vi.fn(async () => { throw violation; }),
    }, OPTIONS);

    expectCaseScopedIntegrityFailure(result, violation);
  });

  it('interrupts a Stage-2 resolver before Stage 3 when launch failure has step evidence', async () => {
    const controller = new AbortController();
    const violation = new PlanNavigationResolutionError('The interrupted Stage three executor resolver reported a navigation-resolution failure.');
    const scenario = await createScenario({
      launchFailure: true,
      signal: controller.signal,
    });

    const result = await heal({
      ...scenario.deps,
      resolveAiExecutor: vi.fn(async () => {
        controller.abort();
        throw violation;
      }),
    }, OPTIONS);

    expect(controller.signal.aborted).toBe(true);
    expect(result.outcome.errors).toEqual([]);
    expect(result.outcome.interrupted).toBe(true);
    expect(result.outcome.skipped).toEqual([{ file: OPTIONS.files[0] }]);
  });

  it('gives an in-flight initial replay integrity violation precedence over interruption', async () => {
    const controller = new AbortController();
    const violation = new IntegrityViolationError('Interrupted replay still observed a containment escape.');
    let performs = 0;
    let replayInterrupted = false;
    const uiExecutor = vi.fn<HealDeps['uiExecutor']>(() => createFakeUiExecutor(() => createFakeBrowserSession(liveEntries(SUBMIT), {
      baseUrl: TARGETS.web.baseUrl,
      currentUrl: TARGETS.web.baseUrl,
      snapshot: healSnapshot(liveEntries(SUBMIT)),
      onPerform() {
        performs += 1;
        if (performs === 1) {
          controller.abort();
          throw violation;
        }
      },
    })));
    const scenario = await createScenario({
      signal: controller.signal,
      uiExecutor,
      grounding: {},
    });
    replayRunObserver.afterRun = (_deps, _storage, _options, outcome) => {
      replayInterrupted = outcome.interrupted;
    };

    const result = await heal(scenario.deps, OPTIONS);

    expect(controller.signal.aborted).toBe(true);
    expect(performs).toBe(1);
    expect(replayInterrupted).toBe(true);
    expect(result.outcome).toMatchObject({ interrupted: false, results: [] });
    expect(result.outcome.errors).toEqual([{ file: OPTIONS.files[0], error: violation }]);
    expect(result.outcome.skipped).toEqual([]);
  });

  it('continues the batch after the first case reports a replay integrity violation', async () => {
    const first = OPTIONS.files[0]!;
    const second = '/workspace/tests/second.test.md';
    const violation = new IntegrityViolationError('First-case replay escaped containment.');
    const scenario = await createScenario({ sessionEntries: liveEntries(SUBMIT) });
    await scenario.storage.writeText(second, PROMPT);
    await scenario.storage.writeText(scenario.deps.layout.planPathFor(second), await scenario.storage.readText(PLAN));
    await scenario.storage.writeText(scenario.deps.layout.groundingPathFor(second), await scenario.storage.readText(GROUNDING));
    let firstReplay = true;
    replayRunObserver.afterRun = (_deps, _storage, _options, outcome) => {
      if (firstReplay) {
        firstReplay = false;
        (outcome.results[0] as { error?: IntegrityViolationError } | undefined)!.error = violation;
      }
    };

    const result = await heal(scenario.deps, { ...OPTIONS, files: [first, second] });

    expect(result.outcome.errors).toEqual([{ file: first, error: violation }]);
    expect(result.outcome.results).toEqual([expect.objectContaining({ file: second })]);
    expect(result.commits.has(first)).toBe(false);
  });

  it('keeps a genuinely cancelled pending case interrupted when another case has an integrity error', async () => {
    const controller = new AbortController();
    const first = OPTIONS.files[0]!;
    const second = '/workspace/tests/second.test.md';
    const violation = new IntegrityViolationError('First-case replay escaped its trusted boundary.');
    const scenario = await createScenario({ signal: controller.signal });
    await scenario.storage.writeText(second, PROMPT);
    await scenario.storage.writeText(scenario.deps.layout.planPathFor(second), await scenario.storage.readText(PLAN));
    await scenario.storage.writeText(scenario.deps.layout.groundingPathFor(second), await scenario.storage.readText(GROUNDING));
    replayRunObserver.afterRun = (_deps, _storage, _options, outcome) => {
      (outcome.results[0] as { error?: IntegrityViolationError } | undefined)!.error = violation;
      controller.abort();
    };

    const result = await heal(scenario.deps, { ...OPTIONS, files: [first, second] });

    expect(result.outcome).toMatchObject({ interrupted: true, results: [] });
    expect(result.outcome.errors).toEqual([{ file: first, error: violation }]);
    expect(result.outcome.skipped).toEqual([{ file: second }]);
  });

  it('fails closed when a plan-sourced navigation uses a non-HTTP(S) scheme', async () => {
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'leave-target', kind: 'action', target: 'web', action: 'navigate', url: 'blob:https://example.test/guard-test' })],
    });

    const result = await heal(scenario.deps, OPTIONS);

    const error = result.outcome.errors[0]?.error;
    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error).not.toBeInstanceOf(PlanNavigationResolutionError);
    expect(result.outcome.errors).toHaveLength(1);
    expect(result.outcome.results).toEqual([]);
    expect(result.commits.size).toBe(0);
  });
  it('keeps every replay attempt in a distinct monotonically numbered evidence directory and never reports discarded evidence', async () => {
    const base = createInMemoryStorage();
    const writeBinary = vi.fn<StorageAdapter['writeBinary']>(base.writeBinary);
    const replayDirectories: string[] = [];
    replayRunObserver.afterRun = (deps, _storage, replayOptions) => {
      replayDirectories.push(deps.layout.runsDirFor(replayOptions.files[0]!, deps.runId));
    };
    const stage2NoAdvance: GeneratedPlanResponse = {
      steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) }], ambiguities: [],
    };
    const stage3Pass: GeneratedPlanResponse = {
      steps: [{ id: 'regenerated-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    let generation = 0;
    const scenario = await createScenario({
      storage: { ...base, writeBinary },
      steps: CONFIRMED_SUBMIT_STEPS,
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
        return { data: generation++ === 0 ? stage2NoAdvance : stage3Pass, raw: '{}' };
      } }),
    });

    const result = await heal(scenario.deps, OPTIONS);
    const screenshotPaths = writeBinary.mock.calls.map(([path]) => path);

    expect(replayDirectories).toEqual([
      expect.stringMatching(/\/attempt-1$/),
      expect.stringMatching(/\/attempt-2$/),
      expect.stringMatching(/\/attempt-3$/),
      expect.stringMatching(/\/attempt-4$/),
      expect.stringMatching(/\/attempt-5$/),
    ]);
    expect(new Set(replayDirectories).size).toBe(replayDirectories.length);
    expect(new Set(screenshotPaths).size).toBe(screenshotPaths.length);
    expect(screenshotPaths).toEqual(expect.arrayContaining([
      expect.stringContaining('/attempt-1/'),
      expect.stringContaining('/attempt-2/'),
      expect.stringContaining('/attempt-3/'),
    ]));
    const finalEvidence = result.outcome.results[0]?.steps.flatMap((step) => step.screenshot === undefined ? [] : [step.screenshot]) ?? [];
    expect(finalEvidence.every((path) => !path.includes('/attempt-4/'))).toBe(true);
  });

  it('resets the evidence attempt ordinal for each case in a batch', async () => {
    const replayDirectories = new Map<string, string[]>();
    replayRunObserver.afterRun = (deps, _storage, replayOptions) => {
      const file = replayOptions.files[0]!;
      const entries = replayDirectories.get(file) ?? [];
      entries.push(deps.layout.runsDirFor(file, deps.runId));
      replayDirectories.set(file, entries);
    };
    const scenario = await createScenario({ assertOutcome: { passed: false, message: 'Dashboard is absent.' } });
    const second = '/workspace/tests/second.test.md';
    const secondPlan = PlanDocument.parse({ ...scenario.plan, steps: [Step.parse({ id: 'assert-dashboard', kind: 'assert', target: 'web', check: 'text-visible', text: 'Dashboard' })] });
    const secondGrounding: GroundingDocument = { schemaVersion: GROUNDING_SCHEMA_VERSION, planDigest: computePlanDigest(secondPlan), entries: {} };
    await scenario.storage.writeText(second, PROMPT);
    await scenario.storage.writeText(scenario.deps.layout.planPathFor(second), toCanonicalArtifactText(secondPlan as JsonValueT));
    await scenario.storage.writeText(scenario.deps.layout.groundingPathFor(second), toCanonicalArtifactText(secondGrounding as JsonValueT));

    await heal(scenario.deps, { ...OPTIONS, files: [OPTIONS.files[0]!, second] });

    expect(replayDirectories.get(OPTIONS.files[0]!)?.[0]).toMatch(/\/attempt-1$/);
    expect(replayDirectories.get(second)?.[0]).toMatch(/\/attempt-1$/);
  });
  it('owns list-mode discovery without opening artifacts or creating commits', async () => {
    const scenario = await createScenario();
    const result = await heal(scenario.deps, { ...OPTIONS, list: true });

    expect(result.outcome.results).toEqual([]);
    expect(result.outcome.listed).toEqual([{ file: OPTIONS.files[0] }]);
    expect(result.commits.size).toBe(0);
    expect(scenario.textWrites).not.toHaveBeenCalled();
  });

  it('reads each tracked artifact exactly once through snapshots during preflight and never uses legacy tracked reads', async () => {
    const base = createInMemoryStorage();
    const trackedReads: string[] = [];
    const snapshotReads = new Map<string, number>();
    const storage: StorageAdapter = {
      ...base,
      async readText(path) {
        if (isTrackedArtifact(path)) trackedReads.push(`readText:${path}`);
        return base.readText(path);
      },
      async readTextSnapshot(path) {
        if (isTrackedArtifact(path)) trackedReads.push(`readTextSnapshot:${path}`);
        const count = (snapshotReads.get(path) ?? 0) + 1;
        snapshotReads.set(path, count);
        if (isTrackedArtifact(path) && count > 1) return textSnapshot('{"changed":"between reads"}');
        return base.readTextSnapshot(path);
      },
      async readBinary(path) {
        if (isTrackedArtifact(path)) trackedReads.push(`readBinary:${path}`);
        return base.readBinary(path);
      },
    };
    const scenario = await createScenario({
      storage,
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]),
    });
    const derive = vi.spyOn(planInputProvenance, 'deriveCurrentPlanInputProvenance');
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results).toHaveLength(1);
    expect(result.outcome.results[0]).toMatchObject({
      repairOutcome: 'no-changes-needed', baselineFirstFailureIndex: scenario.plan.steps.length,
      finalFirstFailureIndex: scenario.plan.steps.length,
    });
    expect(result.commits.size).toBe(0);
    expect(derive).toHaveBeenCalled();
    expect(trackedReads).toEqual([
      `readTextSnapshot:${PLAN}`,
      `readTextSnapshot:${GROUNDING}`,
    ]);
  });

  it('classifies a plan snapshot rejection from the snapshot operation itself', async () => {
    const base = createInMemoryStorage();
    const snapshotFailure = new Error('snapshot read failed');
    const readTextSnapshot = vi.fn<StorageAdapter['readTextSnapshot']>(async (path) => {
      if (path === PLAN) throw snapshotFailure;
      return base.readTextSnapshot(path);
    });
    const scenario = await createScenario({ storage: {
      ...withTrackedLegacyReadTrap(base),
      readTextSnapshot,
    } });

    const result = await heal(scenario.deps, OPTIONS);

    expect(readTextSnapshot).toHaveBeenCalledOnce();
    expect(readTextSnapshot).toHaveBeenCalledWith(PLAN);
    expect(result.outcome.results).toEqual([]);
    expect(result.outcome.errors).toHaveLength(1);
    expect(result.outcome.errors[0]?.error).toBeInstanceOf(FsIoError);
    expect(result.outcome.errors[0]?.error.cause).toBe(snapshotFailure);
  });

  it('rejects legacy secret syntax before reading the plan, launching a browser, or resolving a provider', async () => {
    const base = createInMemoryStorage();
    const trackedReads: string[] = [];
    const scenario = await createScenario({ storage: {
      ...base,
      async readText(path) {
        if (isTrackedArtifact(path)) trackedReads.push(`readText:${path}`);
        return base.readText(path);
      },
      async readTextSnapshot(path) {
        if (isTrackedArtifact(path)) trackedReads.push(`readTextSnapshot:${path}`);
        return base.readTextSnapshot(path);
      },
      async readBinary(path) {
        if (isTrackedArtifact(path)) trackedReads.push(`readBinary:${path}`);
        return base.readBinary(path);
      },
    }, prompt: `${PROMPT}\n{{secrets.FOO}}\n` });

    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.errors[0]?.error).toBeInstanceOf(SecretSyntaxRejectedError);
    expect(result.outcome.errors[0]?.error).toMatchObject({
      details: { hint: 'Delete the offending line(s) and re-run `ambercast generate`.' },
    });
    expect(trackedReads).toEqual([]);
    expect(scenario.deps.uiExecutor).not.toHaveBeenCalled();
    expect(scenario.deps.resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('requires consent for committed secret uses before browser or provider work', async () => {
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'fill-password', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD), secretRef: '{{secrets.login_password}}' })],
    });

    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, secrets: { allow: [] } } }, OPTIONS);

    expect(result.outcome.errors[0]?.error).toBeInstanceOf(SecretConsentRequiredError);
    expect(scenario.deps.uiExecutor).not.toHaveBeenCalled();
    expect(scenario.deps.resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('denies committed secret uses when the optional consent dependency is absent', async () => {
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'fill-password', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD), secretRef: '{{secrets.login_password}}' })],
    });
    const { secrets: _secrets, ...configWithoutSecrets } = scenario.deps.config;

    const result = await heal({ ...scenario.deps, config: configWithoutSecrets }, OPTIONS);

    expect(result.outcome.errors[0]?.error).toBeInstanceOf(SecretConsentRequiredError);
    expect(scenario.deps.uiExecutor).not.toHaveBeenCalled();
    expect(scenario.deps.resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('accepts every committed secret use when consent allows all names', async () => {
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'fill-password', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD), secretRef: '{{secrets.login_password}}' })],
      sessionEntries: liveEntries(PASSWORD),
      secrets: new Map([['{{secrets.login_password}}', 'correct-horse-battery-staple']]),
    });

    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, secrets: { allow: '*' } } }, OPTIONS);

    expect(result.outcome.errors[0]?.error).not.toBeInstanceOf(SecretConsentRequiredError);
    expect(scenario.deps.uiExecutor).toHaveBeenCalled();
  });

  it('projects wildcard consent to an empty Stage-2 allowed-name context without exposing retained names', async () => {
    const stageTwoContexts: Stage2RequestContext[] = [];
    const replacement: GeneratedPlanResponse = {
      steps: [{ id: 'repair-secret', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-secret', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) })],
      grounding: {},
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (stage2Frontier(request) !== undefined) stageTwoContexts.push(request.context as Stage2RequestContext);
        return { data: replacement, raw: JSON.stringify(replacement) };
      } }),
    });

    await heal({ ...scenario.deps, config: { ...scenario.deps.config, secrets: { allow: '*' } } }, OPTIONS);

    expect(stageTwoContexts).toHaveLength(1);
    expect(stageTwoContexts[0]?.trustedInputs?.allowedSecretNames).toEqual([]);
    expect(stageTwoContexts[0]).not.toHaveProperty('secrets');
    expect(stageTwoContexts[0]?.trustedInputs).not.toHaveProperty('retainedSecretNames');
  });

  it('rejects committed secret refs that collide in environment-variable space before browser or provider work', async () => {
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'first', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD), secretRef: '{{secrets.foo_bar}}' }),
        Step.parse({ id: 'second', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD), secretRef: '{{secrets.foo.bar}}' }),
      ],
    });

    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, secrets: { allow: '*' } } }, OPTIONS);

    expect(result.outcome.errors[0]?.error).toBeInstanceOf(SecretEnvVarCollisionError);
    expect(scenario.deps.uiExecutor).not.toHaveBeenCalled();
    expect(scenario.deps.resolveAiExecutor).not.toHaveBeenCalled();
  });

  it.each([
    {
      title: 'a missing plan file',
      create: () => createScenario(),
      arrange: async (scenario: HealScenario): Promise<HealDeps> => ({
        ...scenario.deps,
        storage: { ...scenario.storage, exists: async (path) => path === PLAN ? false : scenario.storage.exists(path) },
      }),
      error: MissingPlanError,
    },
    {
      title: 'a rejected plan snapshot read',
      create: () => createScenario(),
      arrange: async (scenario: HealScenario): Promise<HealDeps> => ({
        ...scenario.deps,
        storage: {
          ...withTrackedLegacyReadTrap(scenario.storage),
          async readTextSnapshot(path) {
            if (path === PLAN) throw new Error('plan snapshot storage is unavailable');
            return scenario.storage.readTextSnapshot(path);
          },
        },
      }),
      error: FsIoError,
    },
    {
      title: 'a JSON-invalid plan snapshot',
      create: () => createScenario(),
      arrange: async (scenario: HealScenario): Promise<HealDeps> => {
        await scenario.storage.writeText(PLAN, '{');
        return { ...scenario.deps, storage: withTrackedLegacyReadTrap(scenario.storage) };
      },
      error: IntegrityViolationError,
    },
    {
      title: 'a schema-invalid plan snapshot',
      create: () => createScenario(),
      arrange: async (scenario: HealScenario): Promise<HealDeps> => {
        await scenario.storage.writeText(PLAN, toCanonicalArtifactText({}));
        return { ...scenario.deps, storage: withTrackedLegacyReadTrap(scenario.storage) };
      },
      error: IntegrityViolationError,
    },
    {
      title: 'a canonically invalid plan snapshot',
      create: () => createScenario(),
      arrange: async (scenario: HealScenario): Promise<HealDeps> => {
        const parsed = JSON.parse(await scenario.storage.readText(PLAN)) as JsonValueT;
        await scenario.storage.writeText(PLAN, JSON.stringify(parsed));
        return { ...scenario.deps, storage: withTrackedLegacyReadTrap(scenario.storage) };
      },
      error: IntegrityViolationError,
    },
    {
      title: 'an instruction-coverage-invalid plan snapshot',
      create: () => createScenario(),
      arrange: async (scenario: HealScenario): Promise<HealDeps> => {
        const coverageInvalid = {
          ...scenario.plan,
          steps: [{
            id: 'recorded-ai',
            kind: 'ai', target: 'web',
            instruction: 'Reach the dashboard.',
            instructionCoverage: [{
              id: 'outside-prompt',
              kind: 'success',
              sourceSpan: { startLine: 99, startColumn: 1, endLine: 99, endColumn: 2 },
            }],
          }],
        } as unknown as JsonValueT;
        await scenario.storage.writeText(PLAN, toCanonicalArtifactText(coverageInvalid));
        return { ...scenario.deps, storage: withTrackedLegacyReadTrap(scenario.storage) };
      },
      error: IntegrityViolationError,
    },
    {
      title: 'a stale plan',
      create: () => createScenario(),
      arrange: async (scenario: HealScenario): Promise<HealDeps> => {
        await scenario.storage.writeText(OPTIONS.files[0]!, '# Prompt changed after generation\n');
        return scenario.deps;
      },
      error: StaleIrError,
    },
    {
      title: 'a missing grounding artifact',
      create: () => createScenario(),
      arrange: async (scenario: HealScenario): Promise<HealDeps> => ({
        ...scenario.deps,
        storage: { ...scenario.storage, exists: async (path) => path === GROUNDING ? false : scenario.storage.exists(path) },
      }),
      error: FsIoError,
    },
    {
      title: 'a stale grounding artifact',
      create: () => createScenario(),
      arrange: async (scenario: HealScenario): Promise<HealDeps> => {
        const stale = JSON.parse(await scenario.storage.readText(GROUNDING)) as GroundingDocument;
        await scenario.storage.writeText(GROUNDING, toCanonicalArtifactText({ ...stale, planDigest: 'b'.repeat(64) } as JsonValueT));
        return scenario.deps;
      },
      error: FsIoError,
    },
    {
      title: 'a canonically invalid grounding artifact',
      create: () => createScenario(),
      arrange: async (scenario: HealScenario): Promise<HealDeps> => {
        await scenario.storage.writeText(GROUNDING, JSON.stringify({
          schemaVersion: GROUNDING_SCHEMA_VERSION,
          planDigest: computePlanDigest(scenario.plan),
          entries: {
            'click-submit': {
              kind: 'ai',
              trace: {
                events: [],
                verification: [{ type: 'assert', check: 'text-visible', text: 'Ready' }],
                verificationCoverage: { complete: 0 },
              },
            },
          },
        }, null, 2));
        return scenario.deps;
      },
      error: FsIoError,
    },
    {
      title: 'a grounding inspection I/O rejection',
      create: () => createScenario(),
      arrange: async (scenario: HealScenario): Promise<HealDeps> => ({
        ...scenario.deps,
        storage: {
          ...scenario.storage,
          exists: async (path) => {
            if (path === GROUNDING) throw new Error('grounding storage is unavailable');
            return scenario.storage.exists(path);
          },
        },
      }),
      error: FsIoError,
    },
  ])('reports $title as a case-scoped preflight error', async ({ create, arrange, error }) => {
    const scenario = await create();
    const deps = await arrange(scenario);
    const containWrites = vi.fn(deps.containWrites);
    const result = await heal({ ...deps, containWrites }, OPTIONS);

    expect(result.outcome.results).toEqual([]);
    expect(result.outcome.errors).toHaveLength(1);
    expect(result.outcome.errors[0]).toMatchObject({ file: OPTIONS.files[0] });
    expect(result.outcome.errors[0]?.error).toBeInstanceOf(error);
    expect(deps.uiExecutor).not.toHaveBeenCalled();
    expect(containWrites).not.toHaveBeenCalled();
  });

  it.each([2, 3])('TEST-7 rejects retired v%s grounding before launching a browser or writing', async (schemaVersion) => {
    const scenario = await createScenario();
    const grounding = JSON.parse(await scenario.storage.readText(GROUNDING));
    const retiredText = toCanonicalArtifactText({ ...grounding, schemaVersion });
    await scenario.storage.writeText(GROUNDING, retiredText);
    const containWrites = vi.fn(scenario.deps.containWrites);
    const result = await heal({ ...scenario.deps, containWrites }, OPTIONS);
    expect(result.outcome.results).toEqual([]);
    expect(result.outcome.errors).toHaveLength(1);
    expect(result.outcome.errors[0]?.error).toBeInstanceOf(FsIoError);
    expect(result.outcome.errors[0]?.error).toMatchObject({
      kind: 'fs-io-error', message: 'The grounding artifact is not valid and current.',
    });
    expect(scenario.deps.uiExecutor).not.toHaveBeenCalled();
    expect(containWrites).not.toHaveBeenCalled();
    expect(await scenario.storage.readText(GROUNDING)).toBe(retiredText);
  });

  it('keeps a cache-hit baseline replay browser-visible and persists failure evidence', async () => {
    const base = createInMemoryStorage();
    const writeBinary = vi.fn<StorageAdapter['writeBinary']>(base.writeBinary);
    const scenario = await createScenario({
      storage: { ...base, writeBinary },
      steps: [Step.parse({ id: 'assert-dashboard', kind: 'assert', target: 'web', check: 'text-visible', text: 'Dashboard' })],
      grounding: {},
      assertOutcome: { passed: false, message: 'Dashboard is absent.' },
      aiExecutor: createFakeAiExecutor({ execute: async () => { throw new AiExecutorUnavailableError('AI is unavailable.'); } }),
    });
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ baselineFirstFailureIndex: 0 });
    expect(scenario.deps.uiExecutor).toHaveBeenCalledTimes(3);
    expect(writeBinary).toHaveBeenCalledTimes(2);
  });

  it('keeps a deadline-time assert out of the cached-baseline repair frontier', async () => {
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'assert-dashboard', kind: 'assert', target: 'web', check: 'text-visible', text: 'Dashboard', timeoutMs: 100 })],
      grounding: {},
    });
    scenario.sessionFactory.mockImplementation(() => createFakeBrowserSession(new Map(), {
      baseUrl: TARGETS.web.baseUrl,
      currentUrl: TARGETS.web.baseUrl,
      assertOutcomes: [
        { passed: false, message: 'Dashboard is absent before the deadline.' },
        { passed: true },
      ],
    }));
    let baselineStepStatus: string | undefined;
    replayRunObserver.afterRun = (_deps, _storage, options, outcome) => {
      if (options.resolve === false) baselineStepStatus = outcome.results[0]?.result.steps[0]?.status;
    };

    const result = await heal(scenario.deps, OPTIONS);

    expect(baselineStepStatus).toBe('passed');
    expect(result.outcome.results[0]).toMatchObject({
      repairOutcome: 'no-changes-needed',
      baselineFirstFailureIndex: scenario.plan.steps.length,
    });
  });

  it('replays Stage 1 when an element-consuming failing step has no grounding entry', async () => {
    const scenario = await createScenario({
      steps: CONFIRMED_SUBMIT_STEPS,
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async () => { throw new AiExecutorUnavailableError('AI is unavailable.'); } }),
    });
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'unresolved' });
    expect(scenario.deps.uiExecutor).toHaveBeenCalledTimes(4);
    expect(scenario.deps.resolveAiExecutor).toHaveBeenCalledOnce();
  });

  it('replaces a wrong-kind AI grounding entry when Stage 1 re-resolves an element-consuming step', async () => {
    const sessionEntries = liveEntries(SUBMIT);
    const scenario = await createScenario({
      steps: CONFIRMED_SUBMIT_STEPS,
      sessionEntries,
      grounding: {
        'click-submit': {
          kind: 'ai',
          trace: {
            events: [],
            verification: [{ type: 'assert', check: 'text-visible', text: 'Dashboard' }],
          },
        },
      },
    });
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'healed', finalFirstFailureIndex: scenario.plan.steps.length });
    expect(scenario.deps.uiExecutor).toHaveBeenCalledTimes(3);
    const commit = result.commits.get(result.outcome.results[0]!.id);
    expect(commit).toBeDefined();
    await expect(commit!.commit()).resolves.toEqual({ outcome: 'committed' });
    const rewrittenGrounding = JSON.parse(await scenario.storage.readText(GROUNDING)) as GroundingDocument;
    expect(rewrittenGrounding.entries['click-submit']).toMatchObject({
      kind: 'element',
      fingerprint: freshFingerprint(sessionEntries),
    });
  });

  it.each([
    ['no entry', {} as GroundingDocument['entries'], undefined],
    ['a legacy AI trace', {
      'recorded-ai': { kind: 'ai', trace: { events: [], verification: [{ type: 'assert', check: 'text-visible', text: 'Dashboard' }] } },
    } as GroundingDocument['entries'], 'legacy'],
    ['a wrong-kind element entry', {
      'recorded-ai': { ...groundingEntry(SUBMIT, FINGERPRINT) },
    } as GroundingDocument['entries'], 'wrong-kind'],
  ] as const)('replays Stage 1 for an AI step with %s', async (_name, grounding, traceKind) => {
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'navigate', url: '/dashboard' });
        await request.controller.evaluateAssert({ type: 'assert', check: 'text-visible', text: 'Dashboard' }, 'dashboard-reached');
        return { outcome: 'success' };
      },
      execute: async () => ({ data: { confirmed: true }, raw: '{"confirmed":true}' }),
    });
    const scenario = await createScenario({
      steps: [Step.parse({
        id: 'recorded-ai', kind: 'ai', target: 'web', instruction: 'Verify the dashboard.',
        instructionCoverage: [{ id: 'dashboard-reached', kind: 'success', sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 56 } }],
      })],
      grounding,
      aiExecutor: executor,
    });

    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'healed', finalFirstFailureIndex: 1 });
    expect(scenario.deps.uiExecutor).toHaveBeenCalledTimes(3);
    expect(executor.agenticRequests).toHaveLength(1);
    const recordedEntry = grounding['recorded-ai'];
    if (traceKind === 'legacy' && recordedEntry?.kind === 'ai') {
      expect(executor.agenticRequests[0]).toMatchObject({ priorTrace: recordedEntry.trace });
    }
  });

  it('TEST-H4 skips Stage 1 for an AI step with a current covered trace, recording trace-current', async () => {
    const scenario = await createScenario({
      steps: [Step.parse({
        id: 'recorded-ai', kind: 'ai', target: 'web', instruction: 'Verify the dashboard.',
        instructionCoverage: [{ id: 'dashboard-reached', kind: 'success', sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 56 } }],
      })],
      grounding: {
        'recorded-ai': {
          kind: 'ai',
          trace: {
            events: [],
            verification: [{ type: 'assert', check: 'text-visible', text: 'Dashboard' }],
            verificationCoverage: { 'dashboard-reached': 0 },
          },
        },
      },
      assertOutcome: { passed: false, message: 'Dashboard is absent.' },
      aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: { confirmed: true }, raw: '{"confirmed":true}' }) }),
    });

    const result = await heal(scenario.deps, OPTIONS);

    expect(scenario.deps.uiExecutor).toHaveBeenCalledTimes(3);
    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage1', stepId: 'recorded-ai', outcome: 'not-eligible', reason: 'trace-current' }]));
  });

  describe('TEST-12 navigation with unreplaced braces', () => {
    const verification = [{ type: 'assert', check: 'text-visible', text: 'Dashboard' }] as const;
    const verificationCoverage = { 'dashboard-reached': 0 };
    function grounding(covered: boolean): GroundingDocument['entries'] {
      return { [AI_STEP.id]: { kind: 'ai', trace: {
        events: [{ type: 'navigate', url: '/{{address}}' }],
        verification: [...verification],
        ...(covered ? { verificationCoverage } : {}),
      } } };
    }

    it('re-records during the first resolving replay without passing the old trace or editing the plan', async () => {
      const executor = createFakeAiExecutor({
        async executeAgentic(request) {
          await request.controller.perform({ type: 'navigate', url: '/dashboard' });
          await request.controller.evaluateAssert(verification[0], 'dashboard-reached');
          return { outcome: 'success' };
        },
      });
      const scenario = await createScenario({ steps: [AI_STEP], grounding: grounding(true), aiExecutor: executor });
      const planBytes = await scenario.storage.readText(PLAN);
      const result = await heal(scenario.deps, OPTIONS);

      expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'healed', finalFirstFailureIndex: 1, repairTrace: [] });
      expect(executor.agenticRequests).toHaveLength(1);
      expect(Object.hasOwn(executor.agenticRequests[0]!, 'priorTrace')).toBe(false);
      expect(executor.structuredRequests).toEqual([]);
      await expect(result.commits.get(OPTIONS.files[0]!)?.commit()).resolves.toEqual({ outcome: 'committed' });
      expect(await scenario.storage.readText(PLAN)).toBe(planBytes);
      expect(JSON.parse(await scenario.storage.readText(GROUNDING)).entries[AI_STEP.id]).toEqual({
        kind: 'ai', trace: { events: [{ type: 'navigate', url: '/dashboard' }], verification, verificationCoverage },
      });
    });

    it('skips Stage 1 as trace-current and calls Stage 2 after resolution fails for a covered trace', async () => {
      const executor = createFakeAiExecutor({
        executeAgentic: async () => ({ outcome: 'failure' }),
        execute: async () => ({ data: { steps: [], ambiguities: [] }, raw: '{"steps":[],"ambiguities":[]}' }),
      });
      const scenario = await createScenario({ steps: [AI_STEP], grounding: grounding(true), aiExecutor: executor });
      const result = await heal(scenario.deps, OPTIONS);

      expect(executor.agenticRequests).toHaveLength(1);
      expect(result.outcome.results[0]?.repairTrace[0]).toEqual({
        stage: 'stage1', stepId: AI_STEP.id, outcome: 'not-eligible', reason: 'trace-current',
      });
      expect(executor.structuredRequests.map(stage2Frontier).filter(frontier => frontier !== undefined))
        .toEqual([expect.objectContaining({ index: 0, stepId: AI_STEP.id })]);
    });

    it('retries a legacy trace in Stage 1 after the first resolving replay fails', async () => {
      let attempts = 0;
      const executor = createFakeAiExecutor({
        async executeAgentic(request) {
          attempts += 1;
          if (attempts === 1) return { outcome: 'failure' };
          await request.controller.evaluateAssert(verification[0], 'dashboard-reached');
          return { outcome: 'success' };
        },
      });
      const scenario = await createScenario({ steps: [AI_STEP], grounding: grounding(false), aiExecutor: executor });
      const result = await heal(scenario.deps, OPTIONS);

      expect(executor.agenticRequests).toHaveLength(2);
      expect(Object.hasOwn(executor.agenticRequests[0]!, 'priorTrace')).toBe(false);
      expect(result.outcome.results[0]).toMatchObject({
        repairOutcome: 'healed',
        repairTrace: [{ stage: 'stage1', stepId: AI_STEP.id, outcome: 'accepted' }],
      });
      expect(executor.structuredRequests).toEqual([]);
      await expect(result.commits.get(OPTIONS.files[0]!)?.commit()).resolves.toEqual({ outcome: 'committed' });
      const persisted = GroundingDocument.parse(JSON.parse(await scenario.storage.readText(GROUNDING)));
      expect(persisted.entries[AI_STEP.id]).not.toEqual(grounding(false)[AI_STEP.id]);
      expect(measuredProposal(result)).toEqual([{
        kind: 'trace-update', targetArtifact: GROUNDING, stepId: AI_STEP.id, reasonCode: 'trace-mismatch',
        changeFacets: ['trace-mapping-changed'],
        before: { availability: 'omitted', reason: 'unavailable' }, after: { availability: 'omitted', reason: 'unavailable' },
      }]);
    });

    it('records no Stage 1 and calls no Stage 2 when failed resolution crosses the deadline', async () => {
      let elapsed = 0;
      const executor = createFakeAiExecutor({
        async executeAgentic() {
          elapsed = 2;
          return { outcome: 'failure' };
        },
      });
      const scenario = await createScenario({ steps: [AI_STEP], grounding: grounding(true), aiExecutor: executor });
      const result = await heal({
        ...scenario.deps,
        clock: { now: () => new Date(), monotonicMs: () => elapsed, sleep: async () => undefined },
        config: { ...scenario.deps.config, heal: { caseTimeoutMs: 1 } },
      }, OPTIONS);

      expect(executor.agenticRequests).toHaveLength(1);
      expect(result.outcome.results[0]).toMatchObject({ stopReason: 'deadline', repairTrace: [] });
      expect(executor.structuredRequests).toEqual([]);
    });
  });

  it('keeps none-classified navigate failures out of Stage 1 even with an element entry', async () => {
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'navigate-dashboard', kind: 'action', target: 'web', action: 'navigate', url: '/dashboard' })],
      grounding: { 'navigate-dashboard': { ...groundingEntry(SUBMIT, FINGERPRINT) } },
    });

    await heal(scenario.deps, OPTIONS);

    expect(scenario.deps.uiExecutor).toHaveBeenCalledTimes(2);
  });

  it('keeps the plan digest unchanged while Stage 1 re-resolves one changed element grounding entry', async () => {
    const sessionEntries = liveEntries(SUBMIT);
    const scenario = await createScenario({ steps: CONFIRMED_SUBMIT_STEPS, sessionEntries });
    const originalPlanDigest = computePlanDigest(scenario.plan);
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'healed', finalFirstFailureIndex: scenario.plan.steps.length });
    const commit = result.commits.get(result.outcome.results[0]!.id);
    expect(commit).toBeDefined();
    await expect(commit!.commit()).resolves.toEqual({ outcome: 'committed' });
    const rewrittenPlan = PlanDocument.parse(JSON.parse(await scenario.storage.readText(PLAN)));
    const rewrittenGrounding = JSON.parse(await scenario.storage.readText(GROUNDING)) as GroundingDocument;
    expect(computePlanDigest(rewrittenPlan)).toBe(originalPlanDigest);
    expect(rewrittenGrounding.planDigest).toBe(computePlanDigest(rewrittenPlan));
    const refreshedEntry = rewrittenGrounding.entries['click-submit'];
    expect(refreshedEntry).toMatchObject({ ...groundingEntry(SUBMIT, freshFingerprint(sessionEntries)) });
    if (refreshedEntry?.kind === 'element') {
      expect(refreshedEntry.fingerprint).not.toEqual(FINGERPRINT);
    }
  });

  it('discards Stage-1 grounding writes when replay does not advance the baseline frontier', async () => {
    let stageOneOverlay: { readonly readText: (path: string) => Promise<string> } | undefined;
    const scenario = await createScenario({
      steps: CONFIRMED_SUBMIT_STEPS,
      aiExecutor: createFakeAiExecutor({ execute: async () => { throw new AiExecutorUnavailableError('AI is unavailable.'); } }),
    });
    const originalGrounding = await scenario.storage.readText(GROUNDING);
    replayRunObserver.afterRun = async (_deps, storage, options) => {
      if (options.resolve === true) stageOneOverlay = storage;
    };

    try {
      await heal(scenario.deps, OPTIONS);

      expect(scenario.deps.uiExecutor).toHaveBeenCalledTimes(4);
      expect(stageOneOverlay).toBeDefined();
      await expect(stageOneOverlay!.readText(GROUNDING)).resolves.toBe(originalGrounding);
    } finally {
      replayRunObserver.afterRun = undefined;
    }
  });

  it('describes buffered repairs by their concrete path without exposing stage labels', async () => {
    const groundingOnly = await createScenario({ steps: CONFIRMED_SUBMIT_STEPS, sessionEntries: liveEntries(SUBMIT) });
    const regeneratedTail = await createScenario({
      steps: [
        Step.parse({ id: 'click-password', kind: 'action', target: 'web', action: 'click', intent: committedIntent(PASSWORD) }),
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
      ],
      grounding: {
        'click-password': { ...groundingEntry(PASSWORD, FINGERPRINT) },
        'click-submit': { ...groundingEntry(SUBMIT, FINGERPRINT) },
      },
      sessionEntries: new Map([
        [elementRefKey(PASSWORD), { exists: true, currentFingerprint: FINGERPRINT }],
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : {
          data: {
            steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }],
            ambiguities: [],
          },
          raw: '{}',
        } }),
    });

    const groundingCommit = (await heal(groundingOnly.deps, OPTIONS)).commits.get(OPTIONS.files[0]!);
    const regenerated = await heal(regeneratedTail.deps, OPTIONS);
    expect(regenerated.outcome.results).toEqual([expect.objectContaining({ repairOutcome: 'healed' })]);
    const regeneratedCommit = regenerated.commits.get(OPTIONS.files[0]!);

    expect(groundingCommit).toBeDefined();
    expect(regeneratedCommit).toBeDefined();
    expect(groundingCommit!.healingSummary).not.toBe(regeneratedCommit!.healingSummary);
    for (const summary of [groundingCommit!.healingSummary, regeneratedCommit!.healingSummary]) {
      expect(summary).not.toMatch(/stage/i);
      expect(summary).not.toMatch(/\d/);
    }
  });

  it('rejects an isolated Stage-2 naming violation and restores the pre-attempt overlay', async () => {
    const events = createRecordingEventSink();
    const response = { steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'fill-secret', intent: generatedIntent(PASSWORD), secret: { allowedName: 'not_projected' } }], ambiguities: [] };
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(SUBMIT), secretRef: '{{secrets.password}}' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: response, raw: JSON.stringify(response) }) }),
    });
    const before = await Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)]);

    await heal({ ...scenario.deps, events: events.sink }, OPTIONS);

    expect(events.emitted()).toContainEqual({ type: 'heal-stage2-rejected', stepId: 'repair-me', reason: 'secret-name-invalid' });
    await expect(Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)])).resolves.toEqual(before);
  });

  it('rejects a Stage-2 replacement whose secret is outside the allowlist', async () => {
    const events = createRecordingEventSink();
    const rejectedTarget = { strategy: 'accessibility' as const, role: 'textbox', name: 'Session Token' };
    const response = { steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'fill-secret', intent: generatedIntent(rejectedTarget) }], ambiguities: [] };
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD), secretRef: '{{secrets.password}}' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: response, raw: JSON.stringify(response) }) }),
    });

    obligationFingerprintObserver.forceMatch = true;

    await heal({ ...scenario.deps, config: { ...scenario.deps.config, secrets: { allow: ['password'] } }, events: events.sink }, OPTIONS);

    expect(events.emitted()).toContainEqual({ type: 'heal-stage2-rejected', stepId: 'repair-me', reason: 'secret-name-invalid' });
  });

  it('rejects a Stage-2 replacement whose secret collides in environment-variable space', async () => {
    const events = createRecordingEventSink();
    const secretTarget = { strategy: 'accessibility' as const, role: 'textbox', name: 'Foo Bar' };
    const response = { steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'fill-secret', intent: generatedIntent(secretTarget) }], ambiguities: [] };
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD), secretRef: '{{secrets.unrelated}}' }),
        Step.parse({ id: 'retained', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD), secretRef: '{{secrets.foo.bar}}' }),
      ],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: response, raw: JSON.stringify(response) }) }),
    });

    obligationFingerprintObserver.forceMatch = true;

    await heal({ ...scenario.deps, config: { ...scenario.deps.config, secrets: { allow: ['unrelated', 'foo.bar', 'foo_bar'] } }, events: events.sink }, OPTIONS);

    expect(events.emitted()).toContainEqual({ type: 'heal-stage2-rejected', stepId: 'repair-me', reason: 'secret-name-invalid' });
  });

  it('accepts an allowed, non-colliding Stage-2 secret replacement', async () => {
    const events = createRecordingEventSink();
    const response = { steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'fill-secret', intent: generatedIntent(REPAIRED_SUBMIT), secret: { allowedName: 'continue' } }], ambiguities: [] };
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(SUBMIT), secretRef: '{{secrets.continue}}' })],
      grounding: {},
      sessionEntries: liveEntries(REPAIRED_SUBMIT),
      secrets: new Map([['{{secrets.continue}}', 'correct-horse-battery-staple']]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: response, raw: JSON.stringify(response) } }),
    });
    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, secrets: { allow: ['continue'] } }, events: events.sink }, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'healed', finalFirstFailureIndex: 1 });
    expect(events.emitted()).not.toContainEqual(expect.objectContaining({ type: 'heal-stage2-rejected', reason: 'secret-name-invalid' }));
  });

  it('reuses one successfully resolved executor across tail repair and full regeneration', async () => {
    const executor = createFakeAiExecutor({ execute: async (request) => {
      if (isElementBindingProposalRequest(request)) {
        return elementBindingProposal(request);
      }
      return stage2Frontier(request) === undefined
        ? {
          data: { steps: [{ id: 'regenerated-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] },
          raw: '{}',
        }
        : {
          data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) }], ambiguities: [] },
          raw: '{}',
        };
    } });
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
    });
    const resolveAiExecutor = vi.fn(async () => executor);

    const result = await heal({ ...scenario.deps, resolveAiExecutor }, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'healed' });
    expect(resolveAiExecutor).toHaveBeenCalledTimes(1);
  });

  it('settles Stage-3 resolution before invoking nested generation', async () => {
    const order: string[] = [];
    const executor = createFakeAiExecutor({
      execute: async () => {
        order.push('generate-execute');
        return { data: { steps: [], ambiguities: [] }, raw: '{}' };
      },
    });
    const resolveAiExecutor = vi.fn(async () => {
      order.push('stage3-resolved');
      return executor;
    });
    generateRunObserver.beforeGenerate = () => { order.push('generate-invoked'); };
    const scenario = await createScenario({ launchFailure: true });

    await heal({ ...scenario.deps, resolveAiExecutor }, OPTIONS);

    expect(resolveAiExecutor).toHaveBeenCalledOnce();
    expect(order).toEqual(['stage3-resolved', 'generate-execute', 'generate-invoked', 'generate-execute']);
    expect(generateRunObserver.options).toMatchObject({ maxAttempts: 1 });
  });

  it('propagates an unclassified Stage-2 resolver failure as a case-scoped unexpected crash without Stage 3', async () => {
    const executor = createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
      ? elementBindingProposal(request)
      : {
        data: { steps: [{ id: 'regenerated-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] },
        raw: '{}',
      } });
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
    });
    const resolveAiExecutor = vi.fn(async () => {
      if (resolveAiExecutor.mock.calls.length === 1) throw new Error('Provider is temporarily unavailable.');
      return executor;
    });

    const result = await heal({ ...scenario.deps, resolveAiExecutor }, OPTIONS);

    expect(result.outcome.results).toEqual([]);
    expect(result.outcome.errors).toEqual([
      expect.objectContaining({ file: OPTIONS.files[0], error: expect.any(UnexpectedCrashError) }),
    ]);
    expect(resolveAiExecutor).toHaveBeenCalledOnce();
    expect(result.commits.size).toBe(0);
  });

  it('propagates an initial Stage-2 resolver failure as a case-scoped unexpected crash without Stage 3', async () => {
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
    });
    const resolveAiExecutor = vi.fn(async () => { throw new Error('Provider is temporarily unavailable.'); });

    const result = await heal({ ...scenario.deps, resolveAiExecutor }, OPTIONS);

    expect(result.outcome.results).toEqual([]);
    expect(result.outcome.errors).toEqual([
      expect.objectContaining({ file: OPTIONS.files[0], error: expect.any(UnexpectedCrashError) }),
    ]);
    expect(resolveAiExecutor).toHaveBeenCalledOnce();
    expect(result.commits.size).toBe(0);
  });

  it('propagates an unclassified Stage-2 executor failure as a case-scoped unexpected crash without Stage 3', async () => {
    const execute = vi.fn(async () => { throw new Error('Provider is temporarily unavailable.'); });
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });

    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results).toEqual([]);
    expect(result.outcome.errors).toEqual([
      expect.objectContaining({ file: OPTIONS.files[0], error: expect.any(UnexpectedCrashError) }),
    ]);
    expect(execute).toHaveBeenCalledOnce();
    expect(result.commits.size).toBe(0);
  });

  it('emits one typed Stage-2 provider rejection when executor resolution is classified unavailable', async () => {
    const events = createRecordingEventSink();
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
    });

    await heal({
      ...scenario.deps,
      events: events.sink,
      resolveAiExecutor: vi.fn(async () => { throw new AiExecutorUnavailableError('Unavailable.'); }),
    }, OPTIONS);

    expect(events.emitted().filter((event) => event.type === 'heal-stage2-rejected')).toEqual([
      { type: 'heal-stage2-rejected', stepId: 'repair-me', reason: 'provider-error' },
    ]);
  });

  it('classifies an executor-thrown invalid response as provider-error before local response validation', async () => {
    const events = createRecordingEventSink();
    const execute = vi.fn(async () => { throw new AiResponseInvalidError('The provider response is invalid.'); });
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute }),
    });

    await heal({ ...scenario.deps, events: events.sink }, OPTIONS);

    expect(execute).toHaveBeenCalled();
    expect(events.emitted()).toContainEqual({ type: 'heal-stage2-rejected', stepId: 'repair-me', reason: 'provider-error' });
  });

  it.each([
    {
      label: 'a local response shape mismatch after a successful executor call',
      response: { steps: [], ambiguities: [] },
      reason: 'response-shape',
    },
    {
      label: 'a schema-valid replacement with the wrong ID',
      response: { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/healed' }], ambiguities: [] },
      reason: 'id-mismatch',
    },
  ] as const)('emits $reason for $label', async ({ response, reason }) => {
    const events = createRecordingEventSink();
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: response, raw: JSON.stringify(response) }) }),
    });

    await heal({ ...scenario.deps, events: events.sink }, OPTIONS);

    expect(events.emitted()).toContainEqual({ type: 'heal-stage2-rejected', stepId: 'repair-me', reason });
  });

  it.each([
    { label: 'strict local parsing rejects non-object data', response: [] },
    { label: 'the replacement list is empty', response: { steps: [], ambiguities: [] } },
    {
      label: 'the replacement list contains two steps',
      response: {
        steps: [
          { id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: '/one' },
          { id: 'second', kind: 'action', target: 'web', action: 'navigate', url: '/two' },
        ],
        ambiguities: [],
      },
    },
  ])('independently reaches response-shape when $label', async ({ response }) => {
    const events = createRecordingEventSink();
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: response as JsonValueT, raw: JSON.stringify(response) }) }),
    });

    await heal({ ...scenario.deps, events: events.sink }, OPTIONS);

    expect(events.emitted()).toContainEqual({ type: 'heal-stage2-rejected', stepId: 'repair-me', reason: 'response-shape' });
  });

  it.each([
    {
      reason: 'coverage-invalid',
      prompt: PROMPT,
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      replacement: {
        id: 'repair-me',
        kind: 'ai', target: 'web',
        instruction: 'Reach the dashboard.',
        instructionCoverage: [{ id: 'dashboard', kind: 'success', startAnchor: 'L3', startColumn: 1, endAnchor: 'L3', endColumn: 2, [GENERATED_INSTRUCTION_TEXT_FIELD]: 'not present in the prompt' }],
        verificationIntent: [{ criterionId: 'dashboard', assertion: { type: 'assert', check: 'text-visible', text: 'Dashboard' } }],
      },
    },
    {
      reason: 'obligation-mismatch',
      prompt: PROMPT,
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      replacement: { id: 'repair-me', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) },
    },
    {
      reason: 'literal-secret',
      prompt: PROMPT,
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      replacement: { id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'sk-abcdefghijklmnopqrstuvwxyz0123456789' },
    },
    {
      reason: 'no-advance',
      prompt: PROMPT,
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      replacement: { id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' },
    },
  ] satisfies readonly {
    readonly reason: StageTwoRejectionReason;
    readonly prompt: string;
    readonly steps: readonly ReturnType<typeof Step.parse>[];
    readonly replacement: JsonValueT;
  }[])('independently reaches $reason after all preceding boundaries pass', async ({ reason, prompt, steps, replacement }) => {
    const events = createRecordingEventSink();
    const response = { steps: [replacement], ambiguities: [] };
    const parsedResponse = GeneratedPlanResponse.parse(response);
    expect(parsedResponse.steps).toHaveLength(1);
    expect(parsedResponse.steps[0]?.id).toBe('repair-me');
    const scenario = await createScenario({
      prompt,
      steps,
      grounding: {},
      secrets: new Map([['{{secrets.PASSWORD}}', 'correct-horse-battery-staple']]),
      sessionEntries: liveEntries(PASSWORD, REPAIRED_SUBMIT),
      aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: response, raw: JSON.stringify(response) }) }),
    });

    await heal({ ...scenario.deps, events: events.sink }, OPTIONS);

    expect(events.emitted().filter((event) => event.type === 'heal-stage2-rejected')).toContainEqual({
      type: 'heal-stage2-rejected',
      stepId: 'repair-me',
      reason,
    });
  });

  it('preserves a non-provider AmbercastError thrown by Stage-2 resolver resolution', async () => {
    const classified = new StaleIrError('A classified non-provider failure escaped Stage 2.');
    const resolveAiExecutor = vi.fn(async () => { throw classified; });
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
    });

    const result = await heal({ ...scenario.deps, resolveAiExecutor }, OPTIONS);

    expect(result.outcome.results).toEqual([]);
    expect(result.outcome.errors).toEqual([{ file: OPTIONS.files[0], error: classified }]);
    expect(resolveAiExecutor).toHaveBeenCalledOnce();
    expect(result.commits.size).toBe(0);
  });

  it.each([
    ['grounding readText', 'readText', GROUNDING],
    ['plan writeText', 'writeText', PLAN],
    ['grounding writeText', 'writeText', GROUNDING],
  ] as const)('classifies a Stage-2 %s rejection as FsIoError', async (_label, operation, rejectedPath) => {
    const storageFailure = new Error(`${operation} rejected for ${rejectedPath}`);
    let completedReplays = 0;
    replayRunObserver.afterRun = (_deps, storage) => {
      completedReplays += 1;
      if (completedReplays !== 2) return;
      const mutable = storage as StorageAdapter & {
        readText: StorageAdapter['readText'];
        writeText: StorageAdapter['writeText'];
      };
      if (operation === 'readText') {
        const original = mutable.readText;
        mutable.readText = async (path) => {
          if (path === rejectedPath) throw storageFailure;
          return original.call(storage, path);
        };
      } else {
        const original = mutable.writeText;
        mutable.writeText = async (path, content) => {
          if (path === rejectedPath) throw storageFailure;
          return original.call(storage, path, content);
        };
      }
    };
    const replacement = { steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: '/healed' }], ambiguities: [] };
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: replacement, raw: JSON.stringify(replacement) }) }),
    });

    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results).toEqual([]);
    expect(result.outcome.errors).toEqual([
      expect.objectContaining({ file: OPTIONS.files[0], error: expect.any(FsIoError) }),
    ]);
    expect(result.outcome.errors[0]?.error.cause).toBe(storageFailure);
    expect(result.commits.size).toBe(0);
  });

  it('orders a resolver-classified rejection without a Stage-2 ai-call', async () => {
    const events = createRecordingEventSink();
    const resolveAiExecutor = vi.fn(async () => { throw new AiExecutorUnavailableError('Unavailable.'); });
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
    });

    await heal({ ...scenario.deps, events: events.sink, resolveAiExecutor }, OPTIONS);

    expect(events.emitted().filter((event) => (
      (event.type === 'ai-call' && event.stepId === 'repair-me')
      || event.type === 'heal-stage2-rejected'
    ))).toEqual([
      { type: 'heal-stage2-rejected', stepId: 'repair-me', reason: 'provider-error' },
    ]);
    expect(events.emitted().some((event) => event.type === 'ai-call')).toBe(false);
  });

  it('orders Stage-2 ai-call before an executor-classified rejection', async () => {
    const recording = createRecordingEventSink();
    const order: string[] = [];
    const events: EventSink = {
      emit(event: RunEvent): void {
        if (event.type === 'ai-call' && event.stepId === 'repair-me') order.push('ai-call');
        if (event.type === 'heal-stage2-rejected' && event.stepId === 'repair-me') order.push('rejection');
        recording.sink.emit(event);
      },
    };
    const execute = vi.fn(async () => {
      order.push('execute');
      throw new AiResponseInvalidError('Invalid provider response.');
    });
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute }),
    });

    await heal({ ...scenario.deps, events }, OPTIONS);

    expect(recording.emitted().filter((event) => (
      (event.type === 'ai-call' && event.stepId === 'repair-me')
      || event.type === 'heal-stage2-rejected'
    ))).toEqual([
      expect.objectContaining({
        type: 'ai-call', callId: expect.stringMatching(/^ai-\d+$/), file: OPTIONS.files[0],
        attempt: 1, attemptLimit: 1, stepId: 'repair-me',
      }),
      { type: 'heal-stage2-rejected', stepId: 'repair-me', reason: 'provider-error' },
    ]);
    expect(recording.emitted().filter((event) => (
      event.type === 'ai-call' && event.stepId === undefined
    ))).toEqual([
      expect.objectContaining({
        type: 'ai-call', callId: expect.stringMatching(/^ai-\d+$/), file: OPTIONS.files[0],
        attempt: 1, attemptLimit: 1,
      }),
    ]);
    expect(recording.emitted().filter((event) => event.type === 'step-start')).toEqual([
      { type: 'step-start', stepId: 'repair-me' },
      { type: 'step-start', stepId: 'repair-me' },
    ]);
    expect(order.slice(0, 3)).toEqual(['ai-call', 'execute', 'rejection']);
  });

  it('does not resolve, execute, or emit Stage-2 events when deadline admission rejects the dispatch', async () => {
    const events = createRecordingEventSink();
    const execute = vi.fn(async () => { throw new Error('The executor must remain unreachable.'); });
    const resolveAiExecutor = vi.fn(async () => createFakeAiExecutor({ execute }));
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
    });

    await heal({
      ...scenario.deps,
      events: events.sink,
      resolveAiExecutor,
      config: { ...scenario.deps.config, heal: { caseTimeoutMs: 0 } },
    }, OPTIONS);

    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(events.emitted().filter((event) => event.type === 'heal-stage2-rejected' || (event.type === 'ai-call' && event.stepId === 'repair-me'))).toEqual([]);
  });

  it('restores both buffered artifacts before emitting a no-advance rejection', async () => {
    const recording = createRecordingEventSink();
    const candidateEntries = new Map([
      [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
      ...liveEntries(REPAIRED_SUBMIT),
    ]);
    let stageTwoStorage: StorageAdapter | undefined;
    let completedReplays = 0;
    let observedCandidateBytes = false;
    let observedCandidateGroundingBytes = false;
    let artifactsObservedAtRejection: Promise<readonly [string, string]> | undefined;
    replayRunObserver.beforeRun = async (_deps, storage, options) => {
      if (options.resolve !== true) return;
      const plan = PlanDocument.parse(JSON.parse(await storage.readText(PLAN)));
      const repairStep = plan.steps.find((step) => step.id === 'repair-me');
      if (repairStep?.kind !== 'action' || repairStep.action !== 'click' || repairStep.intent.description !== REPAIRED_SUBMIT.name) return;
      // Stage a speculative second artifact so the rejection must restore both overlay paths.
      await storage.writeText(GROUNDING, toCanonicalArtifactText({
        schemaVersion: GROUNDING_SCHEMA_VERSION,
        planDigest: computePlanDigest(plan),
        entries: { 'repair-me': groundingEntry(REPAIRED_SUBMIT, freshFingerprint(candidateEntries, REPAIRED_SUBMIT)) },
      } as JsonValueT));
    };
    replayRunObserver.afterRun = async (_deps, storage) => {
      completedReplays += 1;
      if (completedReplays === 2) stageTwoStorage = storage;
      const currentPlan = PlanDocument.parse(JSON.parse(await storage.readText(PLAN)));
      const repairStep = currentPlan.steps.find((step) => step.id === 'repair-me');
      if (repairStep?.kind !== 'action' || repairStep.action !== 'click' || repairStep.intent.description !== REPAIRED_SUBMIT.name) return;
      observedCandidateBytes = true;
      const candidateGrounding = GroundingDocument.parse(JSON.parse(await storage.readText(GROUNDING)));
      expect(candidateGrounding.entries['repair-me']).toMatchObject({
        kind: 'element',
        fingerprint: freshFingerprint(candidateEntries, REPAIRED_SUBMIT),
      });
      observedCandidateGroundingBytes = true;
    };
    const events: EventSink = {
      emit(event: RunEvent): void {
        if (event.type === 'heal-stage2-rejected') {
          const storage = stageTwoStorage;
          if (storage === undefined) throw new Error('Stage-2 storage was not observed before rejection.');
          artifactsObservedAtRejection = Promise.all([
            storage.readText(PLAN),
            storage.readText(GROUNDING),
          ]) as Promise<[string, string]>;
        }
        recording.sink.emit(event);
      },
    };
    const response = { steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] };
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'confirm-repair', kind: 'assert', target: 'web', check: 'text-visible', text: 'Dashboard', confirms: ['repair-me'] }),
      ],
      grounding: {},
      sessionEntries: candidateEntries,
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: response, raw: JSON.stringify(response) } }),
      uiExecutor: vi.fn<HealDeps['uiExecutor']>(() => createFakeUiExecutor(() => createFakeBrowserSession(candidateEntries, {
        baseUrl: TARGETS.web.baseUrl,
        currentUrl: TARGETS.web.baseUrl,
        snapshot: healSnapshot(candidateEntries),
        onPerform() { throw new Error('The Stage-2 click fixture must remain at its failing frontier.'); },
      }))),
    });
    const originalPlan = await scenario.storage.readText(PLAN);
    const originalGrounding = await scenario.storage.readText(GROUNDING);

    await heal({ ...scenario.deps, events }, OPTIONS);

    expect(observedCandidateBytes).toBe(true);
    expect(observedCandidateGroundingBytes).toBe(true);
    expect(recording.emitted()).toContainEqual({ type: 'heal-stage2-rejected', stepId: 'repair-me', reason: 'no-advance' });
    expect(artifactsObservedAtRejection).toBeDefined();
    const [restoredPlan, restoredGrounding] = await artifactsObservedAtRejection!;
    expect(restoredPlan).toBe(originalPlan);
    expect(restoredGrounding).toBe(originalGrounding);
  });

  it('passes only the first accepted replacement in the next Stage-2 repairHistory', async () => {
    const replacementRequests: { readonly context?: JsonValueT }[] = [];
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: JsonValueT }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      const frontier = stage2Frontier(request);
      if (frontier !== undefined) {
        replacementRequests.push({ context: structuredClone(request.context!) });
        const response = frontier.index === 0
          ? { steps: [{ id: 'first', kind: 'action', target: 'web', action: 'navigate', url: '/first-healed' }], ambiguities: [] }
          : { steps: [{ id: 'second', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }], ambiguities: [] };
        return { data: response, raw: JSON.stringify(response) };
      }
      return {
        data: { steps: [{ id: 'full', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }], ambiguities: [] },
        raw: '{}',
      };
    });
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'first', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }),
        Step.parse({ id: 'second', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }),
      ],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute }),
    });

    await heal(scenario.deps, OPTIONS);

    expect(replacementRequests).toHaveLength(2);
    expect(replacementRequests[0]?.context).toMatchObject({ trustedInputs: { repairHistory: [] } });
    expect(replacementRequests[1]?.context).toMatchObject({
      trustedInputs: { repairHistory: [{
        stepId: 'first',
        before: { id: 'first', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' },
        after: { id: 'first', kind: 'action', target: 'web', action: 'navigate', url: '/first-healed' },
        fromFirstFailureIndex: 0,
        toFirstFailureIndex: 1,
        failureCategory: 'action',
      }] },
    });
  });

  it('treats a launch failure with failed-step evidence as unresolved at index 0', async () => {
    const scenario = await createScenario({ launchFailure: true });
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'unresolved', baselineFirstFailureIndex: 0, finalFirstFailureIndex: 0 });
    expect(scenario.deps.resolveAiExecutor).toHaveBeenCalledTimes(1);
  });

  it('uses Stage 3 binary success against its regenerated plan when Stage 2 cannot produce a usable tail', async () => {
    const stage2Invalid: GeneratedPlanResponse = {
      steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const stage3Replacement: GeneratedPlanResponse = {
      steps: [{ id: 'regenerated-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    let call = 0;
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (isElementBindingProposalRequest(request)) {
          return elementBindingProposal(request);
        }
        const response = call++ === 0 ? stage2Invalid : stage3Replacement;
        return { data: response, raw: JSON.stringify(response) };
      } }),
    });
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'healed', finalFirstFailureIndex: 1 });
    const commit = result.commits.get(OPTIONS.files[0]!);
    await expect(commit?.commit()).resolves.toEqual({ outcome: 'committed' });
    const rewrittenPlan = PlanDocument.parse(JSON.parse(await scenario.storage.readText(PLAN)));
    expect(rewrittenPlan.steps).toHaveLength(1);
    expect(rewrittenPlan.steps[0]?.id).toBe('regenerated-submit');
  });

  it.each([
    ['adds names', ['alpha', 'zeta'], ['beta', 'alpha', 'same'], ['beta', 'same'], ['zeta']],
    ['removes names', ['beta', 'alpha', 'same'], ['alpha', 'same'], [], ['beta']],
    ['renames names with duplicated logical uses', ['zeta', 'zeta', 'omega', 'same'], ['same', 'beta', 'alpha'], ['alpha', 'beta'], ['omega', 'zeta']],
  ] as const)('rejects a Stage-3 candidate that %s without replaying or retaining artifacts', async (_title, beforeNames, afterNames, added, removed) => {
    const stage2Invalid: GeneratedPlanResponse = { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/ignored' }], ambiguities: [] };
    const candidate: GeneratedPlanResponse = {
      steps: afterNames.map((name, index) => ({
        id: `candidate-${index}`, kind: 'action', target: 'web' as const, action: 'fill-secret' as const,
        intent: generatedIntent({ strategy: 'accessibility', role: 'textbox', name: `Candidate ${index}` }), secret: { allowedName: name },
      })),
      ambiguities: [],
    };
    const retained = beforeNames.map((name, index) => Step.parse({
      id: `retained-${index}`, kind: 'action', target: 'web', action: 'fill-secret',
      intent: committedIntent({ strategy: 'accessibility', role: 'textbox', name: `Committed ${index}` }), secretRef: `{{secrets.${name}}}`,
    }));
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'broken', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }), ...retained], grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async (request) => ({
        data: stage2Frontier(request) === undefined ? candidate : stage2Invalid, raw: '{}',
      }) }),
    });
    const original = await Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)]);
    let candidateReplay = false;
    replayRunObserver.afterRun = async (_deps, storage, options) => {
      if (options.resolve === true && (await storage.readText(PLAN)).includes('candidate-0')) candidateReplay = true;
    };

    const result = await heal({
      ...scenario.deps,
      config: { ...scenario.deps.config, secrets: { allow: ['alpha', 'beta', 'omega', 'same', 'zeta'] } },
    }, OPTIONS);

    expect(candidateReplay).toBe(false);
    expect(result.outcome.results[0]).toMatchObject({
      repairOutcome: 'unresolved', stage3Rejection: { reason: 'secret-set-changed', added, removed },
    });
    expect(result.commits.size).toBe(0);
    expect(scenario.textWrites).not.toHaveBeenCalled();
    await expect(Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)])).resolves.toEqual(original);
  });

  it('allows a same-name Stage-3 move and buffers a distinct candidate plan with fresh grounding before replay', async () => {
    const stage2Invalid: GeneratedPlanResponse = { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/ignored' }], ambiguities: [] };
    const candidate: GeneratedPlanResponse = { steps: [{
      id: 'candidate-secret', kind: 'action', target: 'web', action: 'fill-secret',
      intent: generatedIntent(REPAIRED_PASSWORD), secret: { allowedName: 'password' },
    }], ambiguities: [] };
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'broken', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }), Step.parse({
        id: 'committed-secret', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD), secretRef: '{{secrets.password}}',
      })], grounding: {}, secrets: new Map([['{{secrets.password}}', 'value']]),
      sessionEntries: liveEntries(REPAIRED_PASSWORD),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: stage2Frontier(request) === undefined ? candidate : stage2Invalid, raw: '{}' } }),
    });
    let staged: { readonly plan: string; readonly grounding: string } | undefined;
    let candidateReplay = false;
    replayRunObserver.beforeRun = async (_deps, storage, options) => {
      if (options.resolve === true && (await storage.readText(PLAN)).includes('candidate-secret')) {
        staged = { plan: await storage.readText(PLAN), grounding: await storage.readText(GROUNDING) };
      }
    };
    replayRunObserver.afterRun = async (_deps, storage, options) => {
      if (options.resolve === true && (await storage.readText(PLAN)).includes('candidate-secret')) {
        candidateReplay = true;
      }
    };
    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, secrets: { allow: ['password'] } } }, OPTIONS);

    expect(generateRunObserver.options).toMatchObject({ force: true, dryRun: false, consentMode: 'forbid' });
    expect(candidateReplay).toBe(true);
    expect(staged).toBeDefined();
    const candidatePlan = PlanDocument.parse(JSON.parse(staged!.plan));
    expect(candidatePlan.steps[0]?.id).toBe('candidate-secret');
    expect(staged!.plan).toBe(toCanonicalArtifactText(candidatePlan as JsonValueT));
    expect(staged!.grounding).toBe(toCanonicalArtifactText({
      schemaVersion: GROUNDING_SCHEMA_VERSION,
      planDigest: computePlanDigest(candidatePlan),
      entries: {},
    } as JsonValueT));
    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'healed' });
    expect(result.commits.has(OPTIONS.files[0]!)).toBe(true);
  });

  it('preserves every retained secret ref while Stage 2 repairs a middle step', async () => {
    const replacement: GeneratedPlanResponse = {
      steps: [{ id: 'repair-middle', kind: 'action', target: 'web', action: 'fill-secret', intent: generatedIntent(PASSWORD) }], ambiguities: [],
    };
    const retainedBefore = Step.parse({
      id: 'retained-fill', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD),
      secretRef: '{{secrets.persisted.fill.ref}}',
    });
    const retainedAfter = Step.parse({
      id: 'retained-ai', kind: 'ai', target: 'web', instruction: 'Confirm the dashboard is visible.',
      instructionCoverage: [{ id: 'dashboard', kind: 'success', sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 56 } }],
      secrets: [{ ref: '{{secrets.persisted.ai.ref}}' }],
    });
    const executor = createFakeAiExecutor({
      execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : stage2Frontier(request) === undefined
          ? { data: { steps: [], ambiguities: [] }, raw: '{}' }
          : { data: replacement, raw: JSON.stringify(replacement) },
      async executeAgentic(request) {
        await request.controller.evaluateAssert({ type: 'assert', check: 'text-visible', text: 'Dashboard' }, 'dashboard');
        return { outcome: 'success' };
      },
    });
    const scenario = await createScenario({
      steps: [
        retainedBefore,
        Step.parse({
          id: 'repair-middle', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(SUBMIT),
          secretRef: '{{secrets.persisted.repair.ref}}',
        }),
        retainedAfter,
      ],
      grounding: {},
      sessionEntries: liveEntries(PASSWORD),
      secrets: new Map([
        ['{{secrets.persisted.fill.ref}}', 'fill-value'],
        ['{{secrets.persisted.ai.ref}}', 'ai-value'],
      ]),
      aiExecutor: executor,
    });
    let candidateRefs: readonly string[] | undefined;
    replayRunObserver.afterRun = async (_deps, storage, options) => {
      if (options.resolve !== true || candidateRefs !== undefined) return;
      const candidate = PlanDocument.parse(JSON.parse(await storage.readText(PLAN)));
      if (candidate.steps[1]?.kind !== 'action' || candidate.steps[1].action !== 'fill-secret') return;
      if (candidate.steps[1].secretRef !== '{{secrets.persisted.fill.ref}}') return;
      candidateRefs = candidate.steps.flatMap((step) => step.kind === 'action' && step.action === 'fill-secret'
        ? [step.secretRef]
        : step.kind === 'ai'
          ? (step.secrets ?? []).map(({ ref }) => ref)
          : []);
    };

    obligationFingerprintObserver.forceMatch = true;
    const result = await heal(scenario.deps, OPTIONS);

    expect(candidateRefs).toEqual([
      '{{secrets.persisted.fill.ref}}',
      '{{secrets.persisted.fill.ref}}',
      '{{secrets.persisted.ai.ref}}',
    ]);
    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'healed' });
    const commit = result.commits.get(OPTIONS.files[0]!);
    await expect(commit?.commit()).resolves.toEqual({ outcome: 'committed' });
    const committed = PlanDocument.parse(JSON.parse(await scenario.storage.readText(PLAN)));
    expect(committed.steps.flatMap((step) => step.kind === 'action' && step.action === 'fill-secret'
      ? [step.secretRef]
      : step.kind === 'ai'
        ? (step.secrets ?? []).map(({ ref }) => ref)
        : [])).toEqual([
      '{{secrets.persisted.fill.ref}}',
      '{{secrets.persisted.fill.ref}}',
      '{{secrets.persisted.ai.ref}}',
    ]);
  });

  it('discards an advancing Stage-2 candidate when Stage 3 rejects a changed secret set', async () => {
    const stage2Repair: GeneratedPlanResponse = {
      steps: [{ id: 'repair-first', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const stage2Invalid: GeneratedPlanResponse = {
      steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(AFTER_SUBMIT) }], ambiguities: [],
    };
    const stage3ChangedSet: GeneratedPlanResponse = {
      steps: [{
        id: 'stage3-secret', kind: 'action', target: 'web', action: 'fill-secret', intent: generatedIntent({ ...PASSWORD, name: '秘密' }),
        secret: { nameHint: 'newly_added_secret' },
      }], ambiguities: [],
    };
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'repair-first', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'still-broken', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      grounding: {},
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
        const frontier = stage2Frontier(request);
        const data = frontier === undefined
          ? stage3ChangedSet
          : frontier.index === 0
            ? stage2Repair
            : stage2Invalid;
        return { data, raw: JSON.stringify(data) };
      } }),
    });
    const original = await Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)]);
    const consent = {
      request: vi.fn(),
      commitAllowlist: vi.fn(),
    };
    generateRunObserver.extraDeps = { consent };
    let stage3CandidateReplay = false;
    replayRunObserver.afterRun = async (_deps, storage, options) => {
      if (options.resolve === true && (await storage.readText(PLAN)).includes('stage3-secret')) {
        stage3CandidateReplay = true;
      }
    };

    obligationFingerprintObserver.forceMatch = true;
    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, secrets: { allow: [] } } }, OPTIONS);

    expect(generateRunObserver.options).toMatchObject({ force: true, dryRun: false, consentMode: 'forbid' });
    expect(consent.request).not.toHaveBeenCalled();
    expect(consent.commitAllowlist).not.toHaveBeenCalled();
    expect(stage3CandidateReplay).toBe(false);
    expect(scenario.textWrites).not.toHaveBeenCalled();
    expect(result.outcome.results[0]).toMatchObject({
      repairOutcome: 'unresolved',
      baselineFirstFailureIndex: 0,
      finalFirstFailureIndex: 1,
      steps: [
        expect.objectContaining({ id: 'repair-first', status: 'passed' }),
        expect.objectContaining({ id: 'still-broken', status: 'error', kind: 'environment' }),
      ],
      stage3Rejection: { reason: 'secret-set-changed', added: ['newly_added_secret'], removed: [] },
    });
    expect(result.commits.size).toBe(0);
    await expect(Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)])).resolves.toEqual(original);
  });

  it('writes no base or config artifact before confirmation, then commits exactly the staged Stage-3 pair', async () => {
    const stage2Invalid: GeneratedPlanResponse = {
      steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/ignored' }], ambiguities: [],
    };
    const candidate: GeneratedPlanResponse = { steps: [{
      id: 'candidate-secret', kind: 'action', target: 'web', action: 'fill-secret',
      intent: generatedIntent(REPAIRED_PASSWORD), secret: { allowedName: 'password' },
    }], ambiguities: [] };
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'broken', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }), Step.parse({
        id: 'committed-secret', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD), secretRef: '{{secrets.password}}',
      })],
      grounding: {},
      secrets: new Map([['{{secrets.password}}', 'value']]),
      sessionEntries: liveEntries(REPAIRED_PASSWORD),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: stage2Frontier(request) === undefined ? candidate : stage2Invalid, raw: '{}' } }),
    });
    const updateTextExclusive = vi.fn(scenario.storage.updateTextExclusive);
    let staged: { readonly plan: string; readonly grounding: string } | undefined;
    replayRunObserver.afterRun = async (_deps, storage, options) => {
      if (options.resolve === true && (await storage.readText(PLAN)).includes('candidate-secret')) {
        staged = { plan: await storage.readText(PLAN), grounding: await storage.readText(GROUNDING) };
      }
    };

    const result = await heal({ ...scenario.deps, storage: { ...scenario.storage, updateTextExclusive }, config: { ...scenario.deps.config, secrets: { allow: ['password'] } } }, OPTIONS);

    expect(scenario.textWrites).not.toHaveBeenCalled();
    expect(updateTextExclusive).not.toHaveBeenCalled();
    expect(staged).toBeDefined();
    const commit = result.commits.get(OPTIONS.files[0]!);
    await expect(commit?.commit()).resolves.toEqual({ outcome: 'committed' });
    expect(scenario.textWrites.mock.calls).toEqual([
      [PLAN, staged!.plan],
      [GROUNDING, staged!.grounding],
    ]);
  });

  it('treats Stage-3 candidate replay cancellation as interruption rather than retaining pre-Stage-3 progress', async () => {
    const controller = new AbortController();
    const stage2Repair: GeneratedPlanResponse = {
      steps: [{ id: 'repair-first', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const stage2Invalid: GeneratedPlanResponse = {
      steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(AFTER_SUBMIT) }], ambiguities: [],
    };
    const stage3Candidate: GeneratedPlanResponse = {
      steps: [{ id: 'stage3-candidate', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const scenario = await createScenario({
      signal: controller.signal,
      steps: [
        Step.parse({ id: 'repair-first', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'still-broken', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      grounding: {},
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
        const frontier = stage2Frontier(request);
        const data = frontier === undefined ? stage3Candidate : frontier.index === 0 ? stage2Repair : stage2Invalid;
        return { data, raw: JSON.stringify(data) };
      } }),
    });
    replayRunObserver.afterRun = async (_deps, storage, options) => {
      if (options.resolve !== true) return;
      const candidate = await storage.readText(PLAN);
      if (candidate.includes('stage3-candidate')) controller.abort();
    };

    obligationFingerprintObserver.forceMatch = true;
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome).toMatchObject({ interrupted: true, results: [], errors: [], skipped: [{ file: OPTIONS.files[0] }] });
    expect(result.commits.size).toBe(0);
  });

  it.each([
    {
      title: 'marks the generation batch interrupted',
      mutate(outcome: Awaited<ReturnType<typeof import('#usecases/generate.js').generate>>): void {
        (outcome as { interrupted: boolean }).interrupted = true;
      },
    },
    {
      title: 'omits the generated item',
      mutate(outcome: Awaited<ReturnType<typeof import('#usecases/generate.js').generate>>): void {
        (outcome as unknown as { results: unknown[] }).results = [];
      },
    },
  ])('preserves Stage-3 interruption when generation $title', async ({ mutate }) => {
    const invalidStage2: GeneratedPlanResponse = {
      steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/ignored' }], ambiguities: [],
    };
    const candidate: GeneratedPlanResponse = {
      steps: [{ id: 'stage3-candidate', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const scenario = await createScenario({
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async (request) => ({
        data: stage2Frontier(request) === undefined ? candidate : invalidStage2,
        raw: '{}',
      }) }),
    });
    generateRunObserver.afterGenerate = mutate;

    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome).toMatchObject({ interrupted: true, results: [], errors: [], skipped: [{ file: OPTIONS.files[0] }] });
    expect(result.commits.size).toBe(0);
  });

  it('preserves a non-candidate Stage-3 item error, including its absent optional error value', async () => {
    const invalidStage2: GeneratedPlanResponse = {
      steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/ignored' }], ambiguities: [],
    };
    const candidate: GeneratedPlanResponse = {
      steps: [{ id: 'stage3-candidate', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const scenario = await createScenario({
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async (request) => ({
        data: stage2Frontier(request) === undefined ? candidate : invalidStage2,
        raw: '{}',
      }) }),
    });
    generateRunObserver.afterGenerate = (outcome) => {
      const mutable = outcome as unknown as { results: Array<{ status: string; error?: Error }> };
      mutable.results[0] = { status: 'failed' };
    };

    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'unresolved', stage3Error: undefined });
    expect(result.commits.size).toBe(0);
  });

  it.each(['plan', 'secrets'] as const)('classifies a Stage-3 candidate missing %s evidence without replaying, staging, or committing', async (missing) => {
    const invalidStage2: GeneratedPlanResponse = {
      steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/ignored' }], ambiguities: [],
    };
    const candidate: GeneratedPlanResponse = {
      steps: [{ id: 'stage3-candidate', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const scenario = await createScenario({
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async (request) => ({
        data: stage2Frontier(request) === undefined ? candidate : invalidStage2,
        raw: '{}',
      }) }),
    });
    const original = await Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)]);
    let candidateReplay = false;
    replayRunObserver.afterRun = async (_deps, storage, options) => {
      if (options.resolve === true && (await storage.readText(PLAN)).includes('stage3-candidate')) candidateReplay = true;
    };
    generateRunObserver.afterGenerate = (outcome) => {
      const item = (outcome as unknown as { results: Array<{ plan?: unknown; secrets?: unknown }> }).results[0]!;
      delete item[missing];
    };

    const result = await heal(scenario.deps, OPTIONS);

    expect(candidateReplay).toBe(false);
    expect(scenario.textWrites).not.toHaveBeenCalled();
    expect(result.commits.size).toBe(0);
    expect(result.outcome.results[0]).toMatchObject({
      repairOutcome: 'unresolved',
      stage3Error: expect.any(UnexpectedCrashError),
    });
    await expect(Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)])).resolves.toEqual(original);
  });

  it('lets cancellation win over a non-integrity Stage-3 generation failure', async () => {
    const controller = new AbortController();
    const scenario = await createScenario({ signal: controller.signal, grounding: {} });
    generateRunObserver.beforeGenerate = () => {
      controller.abort();
      throw new Error('Stage-3 generation failed while cancellation was observed.');
    };

    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome).toMatchObject({ interrupted: true, results: [], errors: [], skipped: [{ file: OPTIONS.files[0] }] });
    expect(result.commits.size).toBe(0);
  });

  it('keeps a no-changes-needed sibling artifacts write-isolated from a Stage-3 regeneration', async () => {
    const first = OPTIONS.files[0]!;
    const second = '/workspace/tests/second.test.md';
    const stage2Invalid: GeneratedPlanResponse = {
      steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const stage3Replacement: GeneratedPlanResponse = {
      steps: [{ id: 'regenerated-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    let repairCall = 0;
    const sessionEntries = new Map([
      [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
      ...liveEntries(REPAIRED_SUBMIT),
    ]);
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      sessionEntries,
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (isElementBindingProposalRequest(request)) {
          return elementBindingProposal(request);
        }
        const response = repairCall++ === 0 ? stage2Invalid : stage3Replacement;
        return { data: response, raw: JSON.stringify(response) };
      } }),
    });
    const secondPlan = PlanDocument.parse({
      schemaVersion: PLAN_SCHEMA_VERSION,
      source: scenario.plan.source,
      targets: TARGETS,
      steps: [Step.parse({ id: 'click-continue', kind: 'action', target: 'web', action: 'click', intent: committedIntent(REPAIRED_SUBMIT) })],
    });
    const secondGrounding: GroundingDocument = {
      schemaVersion: GROUNDING_SCHEMA_VERSION,
      planDigest: computePlanDigest(secondPlan),
      entries: {
        'click-continue': { ...groundingEntry(REPAIRED_SUBMIT, freshFingerprint(sessionEntries, REPAIRED_SUBMIT)) },
      },
    };
    const secondPlanPath = scenario.deps.layout.planPathFor(second);
    const secondGroundingPath = scenario.deps.layout.groundingPathFor(second);
    await scenario.storage.writeText(second, PROMPT);
    await scenario.storage.writeText(secondPlanPath, toCanonicalArtifactText(secondPlan as JsonValueT));
    await scenario.storage.writeText(secondGroundingPath, toCanonicalArtifactText(secondGrounding as JsonValueT));
    const [planBefore, groundingBefore] = await Promise.all([
      scenario.storage.readText(secondPlanPath),
      scenario.storage.readText(secondGroundingPath),
    ]);
    scenario.textWrites.mockClear();

    const result = await heal(scenario.deps, { ...OPTIONS, files: [first, second] });

    expect(repairCall).toBe(2);
    expect(result.outcome.results).toEqual([
      expect.objectContaining({ file: first, repairOutcome: 'healed' }),
      expect.objectContaining({ file: second, repairOutcome: 'no-changes-needed' }),
    ]);
    await expect(Promise.all([
      scenario.storage.readText(secondPlanPath),
      scenario.storage.readText(secondGroundingPath),
    ])).resolves.toEqual([planBefore, groundingBefore]);
    expect(scenario.textWrites).not.toHaveBeenCalledWith(secondPlanPath, expect.any(String));
    expect(scenario.textWrites).not.toHaveBeenCalledWith(secondGroundingPath, expect.any(String));
  });

  it('classifies a non-passing Stage-3 regeneration as unresolved even when it advances beyond the baseline', async () => {
    const stage2Invalid: GeneratedPlanResponse = {
      steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const stage3Replacement: GeneratedPlanResponse = {
      steps: [
        { id: 'regenerated-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) },
        { id: 'regenerated-after', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(AFTER_SUBMIT) },
      ],
      ambiguities: [],
    };
    let call = 0;
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
        [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (isElementBindingProposalRequest(request)) {
          return elementBindingProposal(request);
        }
        const response = call++ === 0 ? stage2Invalid : stage3Replacement;
        return { data: response, raw: JSON.stringify(response) };
      } }),
    });
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({
      repairOutcome: 'unresolved', baselineFirstFailureIndex: 0, finalFirstFailureIndex: 0,
    });
    expect(result.commits.size).toBe(0);
  });

  it.each([
    {
      title: 'an unavailable executor rejection',
      createDeps: async (scenario: HealScenario): Promise<HealDeps> => ({
        ...scenario.deps,
        resolveAiExecutor: vi.fn(async () => { throw new AiExecutorUnavailableError('The executor is unavailable.'); }),
      }),
      error: AiExecutorUnavailableError,
    },
    {
      title: 'an invalid generated response',
      createDeps: async (scenario: HealScenario): Promise<HealDeps> => ({
        ...scenario.deps,
        resolveAiExecutor: vi.fn(async () => createFakeAiExecutor({ execute: async (request) => request.prompt.startsWith('Repair the requested')
          ? { data: { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' }
          : { data: { steps: 'not-an-array', ambiguities: [] }, raw: '{"steps":"not-an-array"}' } })),
      }),
      error: AiResponseInvalidError,
    },
  ])('preserves Stage 3 classification for $title', async ({ createDeps, error }) => {
    const scenario = await createScenario({ grounding: {} });
    const result = await heal(await createDeps(scenario), OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'unresolved' });
    expect(result.outcome.results[0]?.stage3Error).toBeInstanceOf(error);
  });

  it('reports two Stage 3 ambiguities without a crash or artifact commit', async () => {
    const executor = createFakeAiExecutor({ execute: async (request) => ({
      data: request.prompt.startsWith('Repair the requested')
        ? { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }
        : { steps: [], ambiguities: ['Unclear target Alpha', 'Unclear target Beta'] },
      raw: '{}',
    }) });
    const scenario = await createScenario({
      grounding: {},
      targets: { ...TARGETS, shop: { surface: 'web', baseUrl: 'https://shop.example.test' } },
      defaultTarget: undefined,
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'shop', kind: 'action', target: 'shop', action: 'navigate', url: '/' }),
      ],
      aiExecutor: executor,
    });
    const planBefore = await scenario.storage.readText(PLAN);
    const groundingBefore = await scenario.storage.readText(GROUNDING);
    const result = await heal(scenario.deps, OPTIONS);
    const row = result.outcome.results[0];
    expect(row).toBeDefined();
    expect(row?.repairTrace).toContainEqual(expect.objectContaining({ stage: 'stage3' }));
    const requests = executor.structuredRequests.filter((request) => request.prompt.includes('Assign a target name'));
    expect(requests).toHaveLength(1);
    expect(Object.keys((requests[0]?.context as { targets: object }).targets)).toEqual(['web', 'shop']);
    expect(requests[0]?.context).not.toHaveProperty('defaultTarget');
    const report = buildHealReport({
      startedAt: '2026-08-09T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false },
      outcome: { ...result.outcome, results: result.outcome.results.map((entry) => ({ ...entry, application: 'no-artifact-change' as const })) },
    });
    expect(report.envelope.errors).toContainEqual(expect.objectContaining({
      scope: 'case', caseId: OPTIONS.files[0], code: 'PROMPT_AMBIGUOUS', details: { ambiguities: 2 },
    }));
    expect(report.exitCode).toBe(2);
    expect(report.envelope.errors).not.toContainEqual(expect.objectContaining({
      code: 'UNEXPECTED_CRASH', message: 'Healing failed for this case.',
    }));
    expect(row?.repairTrace).toContainEqual(expect.objectContaining({
      stage: 'stage3', outcome: 'failed', code: 'PROMPT_AMBIGUOUS',
    }));
    expect(result.commits.size).toBe(0);
    expect(await scenario.storage.readText(PLAN)).toBe(planBefore);
    expect(await scenario.storage.readText(GROUNDING)).toBe(groundingBefore);
    expect(scenario.textWrites).not.toHaveBeenCalled();
  });

  it('reports an empty plan as no-changes-needed without treating it as a pre-launch failure', async () => {
    // SPEC-2 rejects unused target definitions, including an empty plan with a retained target.
    const scenario = await createScenario({ steps: [], grounding: {}, targets: {} });
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results).toEqual([expect.objectContaining({
      repairOutcome: 'no-changes-needed', baselineFirstFailureIndex: 0, finalFirstFailureIndex: 0,
    })]);
    expect(result.commits.size).toBe(0);
  });

  it('rejects a fail-fast Stage-3 regression and never offers its candidate for commit', async () => {
    const stage2Invalid: GeneratedPlanResponse = {
      steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const regressedPlan: GeneratedPlanResponse = {
      steps: [{ id: 'regressed-first-step', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) }], ambiguities: [],
    };
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-password', kind: 'action', target: 'web', action: 'click', intent: committedIntent(PASSWORD) }),
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
      ],
      grounding: {
        'click-password': { ...groundingEntry(PASSWORD, FINGERPRINT) },
        'click-submit': { ...groundingEntry(SUBMIT, FINGERPRINT) },
      },
      sessionEntries: new Map([
        [elementRefKey(PASSWORD), { exists: true, currentFingerprint: FINGERPRINT }],
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => ({
        data: request.prompt.startsWith('Repair the requested') ? stage2Invalid : regressedPlan,
        raw: '{}',
      }) }),
    });
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({
      repairOutcome: 'unresolved', baselineFirstFailureIndex: 1, finalFirstFailureIndex: 1,
    });
    expect(result.commits.size).toBe(0);
    expect(scenario.textWrites).not.toHaveBeenCalled();
  });

  // @ts-expect-error Integrity failures expose no partially written artifacts because their pre-write comparison is fail-closed.
  const invalidIntegrityCommitOutcome: HealCommitOutcome = {
    outcome: 'failed',
    error: new IntegrityViolationError('artifacts changed before commit'),
    partiallyWritten: ['plan'],
  };
  void invalidIntegrityCommitOutcome;

  it('returns a commit capability only for healed or partially-healed candidates and never flushes during heal()', async () => {
    const scenario = await createScenario({
      steps: CONFIRMED_SUBMIT_STEPS,
      sessionEntries: liveEntries(SUBMIT),
    });
    const result = await heal(scenario.deps, { ...OPTIONS, dryRun: false });

    expect(scenario.textWrites).not.toHaveBeenCalled();
    expect(result.outcome.results).toHaveLength(1);
    expect(result.outcome.results[0]?.repairOutcome).toBe('healed');
    expect([...result.commits.keys()]).toEqual([OPTIONS.files[0]]);
  });

  it('returns an integration-level zero-write integrity failure when the plan changes between heal preflight and commit', async () => {
    const scenario = await createScenario({ steps: CONFIRMED_SUBMIT_STEPS, sessionEntries: liveEntries(SUBMIT) });
    const result = await heal(scenario.deps, { ...OPTIONS, dryRun: false });
    const commit = result.commits.get(OPTIONS.files[0]!);
    expect(commit).toBeDefined();
    await scenario.storage.writeText(PLAN, 'externally-mutated-after-preflight');
    scenario.textWrites.mockClear();

    const settled = await commit!.commit();
    expect(settled).toMatchObject({ outcome: 'failed', error: expect.any(IntegrityViolationError), partiallyWritten: [] });
    expect(scenario.textWrites).not.toHaveBeenCalled();
  });

  it('keeps another case committable when one plan preimage changes after a two-case preview', async () => {
    const scenario = await createBothArtifactRepairScenario();
    const first = OPTIONS.files[0]!;
    const second = '/workspace/tests/second.test.md';
    const secondPlan = scenario.deps.layout.planPathFor(second);
    const secondGrounding = scenario.deps.layout.groundingPathFor(second);
    const originalPlan = await scenario.storage.readText(PLAN);
    const originalGrounding = await scenario.storage.readText(GROUNDING);
    await scenario.storage.writeText(second, await scenario.storage.readText(first));
    await scenario.storage.writeText(secondPlan, originalPlan);
    await scenario.storage.writeText(secondGrounding, originalGrounding);
    scenario.textWrites.mockClear();

    const preview = await heal(scenario.deps, { ...OPTIONS, files: [first, second], dryRun: true });
    expect(preview.outcome.results.map(({ file, repairOutcome }) => ({ file, repairOutcome }))).toEqual([
      { file: first, repairOutcome: 'healed' },
      { file: second, repairOutcome: 'healed' },
    ]);
    expect([...preview.commits.keys()]).toEqual([first, second]);
    expect(scenario.textWrites).not.toHaveBeenCalled();

    await scenario.storage.writeText(PLAN, 'externally-mutated-after-preview');
    scenario.textWrites.mockClear();
    const failed = await preview.commits.get(first)!.commit();
    expect(failed).toMatchObject({ outcome: 'failed', error: expect.any(IntegrityViolationError), partiallyWritten: [] });
    expect(scenario.textWrites).not.toHaveBeenCalled();

    const applied = await preview.commits.get(second)!.commit();
    expect(applied).toEqual({ outcome: 'committed' });
    expect(scenario.textWrites.mock.calls.map(([path]) => path)).toEqual([secondPlan, secondGrounding]);
    expect(await scenario.storage.readText(PLAN)).toBe('externally-mutated-after-preview');
    expect(await scenario.storage.readText(GROUNDING)).toBe(originalGrounding);
    expect(await scenario.storage.readText(secondPlan)).not.toBe(originalPlan);
    expect(await scenario.storage.readText(secondGrounding)).not.toBe(originalGrounding);
  });

  it('returns an integration-level zero-write integrity failure when the plan is deleted between heal preflight and commit', async () => {
    const deletable = createDeletableStorage();
    const scenario = await createScenario({ steps: CONFIRMED_SUBMIT_STEPS, storage: deletable.storage, sessionEntries: liveEntries(SUBMIT) });
    const result = await heal(scenario.deps, { ...OPTIONS, dryRun: false });
    const commit = result.commits.get(OPTIONS.files[0]!);
    expect(commit).toBeDefined();
    deletable.deleteFile(PLAN);
    await expect(scenario.storage.exists(PLAN)).resolves.toBe(false);
    scenario.textWrites.mockClear();

    const settled = await commit!.commit();
    expect(settled).toMatchObject({ outcome: 'failed', error: expect.any(IntegrityViolationError), partiallyWritten: [] });
    expect(scenario.textWrites).not.toHaveBeenCalled();
  });

  it('compares plan then grounding before committing both buffered artifacts in that order', async () => {
    const base = createInMemoryStorage();
    const comparisons: string[] = [];
    let commitStarted = false;
    const storage: StorageAdapter = {
      ...base,
      async readBinary(path) {
        if (commitStarted && isTrackedArtifact(path)) comparisons.push(path);
        return base.readBinary(path);
      },
    };
    const scenario = await createBothArtifactRepairScenario(storage);
    const result = await heal(scenario.deps, OPTIONS);
    const commit = result.commits.get(OPTIONS.files[0]!);
    expect(commit).toBeDefined();
    scenario.textWrites.mockClear();
    commitStarted = true;

    await expect(commit!.commit()).resolves.toEqual({ outcome: 'committed' });

    expect(comparisons).toEqual([PLAN, GROUNDING]);
    expect(scenario.textWrites.mock.calls.map(([path]) => path)).toEqual([PLAN, GROUNDING]);
  });

  it.each([
    ['plan mismatch, grounding ok', 'mismatch', 'ok', ['plan']],
    ['plan missing, grounding ok', 'missing', 'ok', ['plan']],
    ['plan ok, grounding mismatch', 'ok', 'mismatch', ['grounding']],
    ['plan ok, grounding missing', 'ok', 'missing', ['grounding']],
    ['plan mismatch, grounding read error', 'mismatch', 'error', ['plan']],
    ['plan read error, grounding missing', 'error', 'missing', ['grounding']],
  ] as const)('gives integrity precedence with zero writes for %s while still comparing both sides', async (_label, planBehavior, groundingBehavior, mismatched) => {
    const base = createInMemoryStorage();
    const baseWriteText = vi.spyOn(base, 'writeText');
    const comparisons: string[] = [];
    let commitStarted = false;
    const storage: StorageAdapter = {
      ...base,
      async readBinary(path) {
        if (!commitStarted || !isTrackedArtifact(path)) return base.readBinary(path);
        comparisons.push(path);
        const behavior = path === PLAN ? planBehavior : groundingBehavior;
        if (behavior === 'missing') throw Object.assign(new Error(`${path} missing`), { code: 'ENOENT' });
        if (behavior === 'error') throw new Error(`${path} read failed`);
        const bytes = await base.readBinary(path);
        return behavior === 'mismatch' ? new Uint8Array([...bytes, 0]) : bytes;
      },
    };
    const scenario = await createBothArtifactRepairScenario(storage);
    baseWriteText.mockClear();
    const commit = (await heal(scenario.deps, OPTIONS)).commits.get(OPTIONS.files[0]!);
    expect(commit).toBeDefined();
    scenario.textWrites.mockClear();
    commitStarted = true;

    const outcome = await commit!.commit();

    expect(outcome).toMatchObject({
      outcome: 'failed',
      error: expect.any(IntegrityViolationError),
      partiallyWritten: [],
    });
    if (outcome.outcome === 'failed') {
      expect(outcome.error).toMatchObject({ details: { mismatched } });
    }
    expect(comparisons).toEqual([PLAN, GROUNDING]);
    expect(baseWriteText).not.toHaveBeenCalled();
    expect(scenario.textWrites).not.toHaveBeenCalled();
  });

  it.each([
    ['plan read error, grounding ok', 'plan'],
    ['plan ok, grounding read error', 'grounding'],
  ] as const)('wraps %s as FsIoError only after both comparisons have been attempted', async (_label, failedSide) => {
    const base = createInMemoryStorage();
    const readFailure = new Error(`${failedSide} comparison failed`);
    const comparisons: string[] = [];
    let commitStarted = false;
    const storage: StorageAdapter = {
      ...base,
      async readBinary(path) {
        if (commitStarted && isTrackedArtifact(path)) {
          comparisons.push(path);
          if ((failedSide === 'plan' && path === PLAN) || (failedSide === 'grounding' && path === GROUNDING)) {
            throw readFailure;
          }
        }
        return base.readBinary(path);
      },
    };
    const scenario = await createBothArtifactRepairScenario(storage);
    const commit = (await heal(scenario.deps, OPTIONS)).commits.get(OPTIONS.files[0]!);
    expect(commit).toBeDefined();
    scenario.textWrites.mockClear();
    commitStarted = true;

    const outcome = await commit!.commit();

    expect(outcome).toMatchObject({ outcome: 'failed', error: expect.any(FsIoError), partiallyWritten: [] });
    if (outcome.outcome === 'failed') expect(outcome.error.cause).toBe(readFailure);
    expect(comparisons).toEqual([PLAN, GROUNDING]);
    expect(scenario.textWrites).not.toHaveBeenCalled();
  });

  it('preserves the plan read error when both comparisons fail without short-circuiting grounding', async () => {
    const base = createInMemoryStorage();
    const planFailure = new Error('plan comparison failed first');
    const groundingFailure = new Error('grounding comparison also failed');
    const comparisons: string[] = [];
    let commitStarted = false;
    const storage: StorageAdapter = {
      ...base,
      async readBinary(path) {
        if (!commitStarted || !isTrackedArtifact(path)) return base.readBinary(path);
        comparisons.push(path);
        throw path === PLAN ? planFailure : groundingFailure;
      },
    };
    const scenario = await createBothArtifactRepairScenario(storage);
    const commit = (await heal(scenario.deps, OPTIONS)).commits.get(OPTIONS.files[0]!);
    expect(commit).toBeDefined();
    scenario.textWrites.mockClear();
    commitStarted = true;

    const outcome = await commit!.commit();

    expect(outcome).toMatchObject({ outcome: 'failed', error: expect.any(FsIoError), partiallyWritten: [] });
    if (outcome.outcome === 'failed') expect(outcome.error.cause).toBe(planFailure);
    expect(comparisons).toEqual([PLAN, GROUNDING]);
    expect(scenario.textWrites).not.toHaveBeenCalled();
  });

  it('uses malformed UTF-8 bytes from the real validated snapshot as the commit preimage', async () => {
    const base = createInMemoryStorage();
    let commitStarted = false;
    const commitPreimage = { bytes: undefined as Uint8Array | undefined };
    const storage: StorageAdapter = {
      ...base,
      async readBinary(path) {
        if (commitStarted && path === PLAN && commitPreimage.bytes !== undefined) return new Uint8Array(commitPreimage.bytes);
        return base.readBinary(path);
      },
    };
    const repaired: GeneratedPlanResponse = {
      steps: [{ id: 'navigate-dashboard', kind: 'action', target: 'web', action: 'navigate', url: '/dashboard' }],
      ambiguities: [],
    };
    const scenario = await createScenario({
      storage,
      steps: [Step.parse({ id: 'navigate-dashboard', kind: 'action', target: 'web', action: 'navigate', url: 'http://[�' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: repaired, raw: JSON.stringify(repaired) }) }),
    });
    const canonicalBytes = await base.readBinary(PLAN);
    const replacementOffset = canonicalBytes.findIndex((byte, index) => byte === 0xef && canonicalBytes[index + 1] === 0xbf && canonicalBytes[index + 2] === 0xbd);
    expect(replacementOffset).toBeGreaterThanOrEqual(0);
    const malformedPreimage = new Uint8Array([
      ...canonicalBytes.slice(0, replacementOffset),
      0x80,
      ...canonicalBytes.slice(replacementOffset + 3),
    ]);
    commitPreimage.bytes = new Uint8Array([
      ...canonicalBytes.slice(0, replacementOffset),
      0x81,
      ...canonicalBytes.slice(replacementOffset + 3),
    ]);
    expect(new TextDecoder().decode(malformedPreimage)).toBe(new TextDecoder().decode(commitPreimage.bytes));
    await base.writeBinary(PLAN, malformedPreimage);

    const result = await heal(scenario.deps, OPTIONS);
    const commit = result.commits.get(OPTIONS.files[0]!);
    expect(commit).toBeDefined();
    scenario.textWrites.mockClear();
    commitStarted = true;

    const outcome = await commit!.commit();

    expect(outcome).toMatchObject({
      outcome: 'failed',
      error: expect.any(IntegrityViolationError),
      partiallyWritten: [],
    });
    if (outcome.outcome === 'failed') expect(outcome.error).toMatchObject({ details: { mismatched: ['plan'] } });
    expect(scenario.textWrites).not.toHaveBeenCalled();
  });

  it.each([
    ['an Error rejection', new Error('grounding storage is unavailable')],
    ['a non-Error rejection', 'grounding storage is unavailable'],
  ])('keeps the deliberate mid-write I/O contrast: %s still reports FsIoError with plan partially written', async (_label, rejection) => {
    const base = createInMemoryStorage();
    let rejectGroundingWrite = false;
    const storage: StorageAdapter = {
      ...base,
      async writeText(path, text) {
        if (rejectGroundingWrite && path === GROUNDING) {
          throw rejection;
        }
        return base.writeText(path, text);
      },
    };
    const scenario = await createScenario({
      storage,
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT, AFTER_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (isElementBindingProposalRequest(request)) {
          return elementBindingProposal(request);
        }
        const repair: GeneratedPlanResponse = {
          steps: [
            { id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) },
            { id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(AFTER_SUBMIT) },
          ],
          ambiguities: [],
        };
        return { data: repair, raw: JSON.stringify(repair) };
      } }),
    });
    const result = await heal(scenario.deps, OPTIONS);
    const commit = result.commits.get(OPTIONS.files[0]!);

    expect(commit).toBeDefined();
    rejectGroundingWrite = true;
    const outcome = await commit!.commit();
    expect(outcome.outcome).toBe('failed');
    if (outcome.outcome === 'failed') {
      expect(outcome.error).toBeInstanceOf(FsIoError);
      expect(outcome.partiallyWritten).toEqual(['plan']);
    }
  });

  it('adopts two advancing frontier replacements and settles healed without a Stage 3 request', async () => {
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      const frontier = stage2Frontier(request);
      return {
        data: {
          steps: frontier?.index === 0
            ? [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }]
            : [{ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_AFTER_SUBMIT) }],
          ambiguities: [],
        },
        raw: '{}',
      };
    });
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT, REPAIRED_AFTER_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    const before = GroundingDocument.parse(JSON.parse(await scenario.storage.readText(GROUNDING)));
    expect(before.entries).toEqual({ 'click-submit': groundingEntry(SUBMIT, FINGERPRINT) });
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'healed', stopReason: 'settled', finalFirstFailureIndex: 2 });
    expect(execute.mock.calls.filter(([request]) => stage2Frontier(request) !== undefined)).toHaveLength(2);
    expect(execute.mock.calls.filter(([request]) => !isElementBindingProposalRequest(request) && stage2Frontier(request) === undefined)).toHaveLength(0);
    await expect(result.commits.get(OPTIONS.files[0]!)?.commit()).resolves.toEqual({ outcome: 'committed' });
    const persisted = PlanDocument.parse(JSON.parse(await scenario.storage.readText(PLAN)));
    expect(persisted.steps.map(step => step.id)).toEqual(['click-submit', 'click-after']);
    expect(persisted.steps).toMatchObject([
      { action: 'click', intent: { description: REPAIRED_SUBMIT.name } },
      { action: 'click', intent: { description: REPAIRED_AFTER_SUBMIT.name } },
    ]);
    const after = GroundingDocument.parse(JSON.parse(await scenario.storage.readText(GROUNDING)));
    expect(Object.keys(after.entries).sort()).toEqual(['click-after', 'click-submit']);
    expect(after.entries).toMatchObject({
      'click-submit': { kind: 'element', locator: REPAIRED_SUBMIT },
      'click-after': { kind: 'element', locator: REPAIRED_AFTER_SUBMIT },
    });
    const unchangedSummary = { availability: 'omitted', reason: 'unavailable' };
    expect(measuredProposal(result)).toEqual([
      ...['click-submit', 'click-after'].map(stepId => ({
        kind: 'step-replacement', stepId, targetArtifact: PLAN, reasonCode: 'step-failure',
        changeFacets: ['action-argument-changed'], before: unchangedSummary, after: unchangedSummary,
      })),
      { kind: 'grounding-update', targetArtifact: GROUNDING, reasonCode: 'grounding-mismatch',
        changeFacets: ['entry-added', 'entry-value-changed', 'target-mapping-changed'],
        before: { availability: 'available', summary: { changedEntryCount: 1 } },
        after: { availability: 'available', summary: { changedEntryCount: 2 } } },
    ]);
  });

  it('discards a non-advancing candidate then makes exactly one Stage 3 request and no further Stage 2 request', async () => {
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => isElementBindingProposalRequest(request)
      ? elementBindingProposal(request)
      : { data: stage2Frontier(request) === undefined ? { steps: [{ id: 'full', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] } : { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) }], ambiguities: [] }, raw: '{}' });
    const scenario = await createScenario({ sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], ...liveEntries(REPAIRED_SUBMIT)]), aiExecutor: createFakeAiExecutor({ execute }) });
    await heal(scenario.deps, OPTIONS);
    expect(execute.mock.calls.filter(([request]) => stage2Frontier(request) !== undefined)).toHaveLength(1);
    expect(execute.mock.calls.filter(([request]) => !isElementBindingProposalRequest(request) && stage2Frontier(request) === undefined)).toHaveLength(1);
  });

  it('routes a replay revisit of a visited frontier to Stage 3 without a second dispatch at that index', async () => {
    const sessionEntries = new Map([
      ...liveEntries(SUBMIT),
      [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
    ]);
    let replayCount = 0;
    replayRunObserver.afterRun = () => {
      replayCount += 1;
      if (replayCount === 2) sessionEntries.get(elementRefKey(SUBMIT))!.exists = false;
    };
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      const frontier = stage2Frontier(request);
      return {
        data: {
          steps: frontier === undefined
            ? [
              { id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) },
              { id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(AFTER_SUBMIT) },
            ]
            : [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(SUBMIT) }],
          ambiguities: [],
        },
        raw: '{}',
      };
    });
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      grounding: {
        'click-submit': { ...groundingEntry(SUBMIT, FINGERPRINT) },
        'click-after': { ...groundingEntry(AFTER_SUBMIT, FINGERPRINT) },
      },
      sessionEntries,
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    await heal(scenario.deps, OPTIONS);
    expect(execute.mock.calls.filter(([request]) => stage2Frontier(request) !== undefined)).toHaveLength(1);
    expect(execute.mock.calls.filter(([request]) => !isElementBindingProposalRequest(request) && stage2Frontier(request) === undefined)).toHaveLength(1);
  });

  it('dispatches Stage 2 and Stage 3 for launch failure evidence at index 0', async () => {
    const execute = vi.fn(async () => ({ data: { steps: [], ambiguities: [] }, raw: '{}' }));
    const scenario = await createScenario({ launchFailure: true, aiExecutor: createFakeAiExecutor({ execute }) });
    await heal(scenario.deps, OPTIONS);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('reports attempt-limit before progress when the initial live measurement consumes the allowance', async () => {
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      if (stage2Frontier(request)?.index === 0) return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' };
      throw new Error('Stage 3 remains unresolved.');
    });
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, heal: { caseTimeoutMs: 300_000, maxStepRepairs: 1 } } }, OPTIONS);
    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'unresolved', stopReason: 'attempt-limit' });
  });

  it('keeps attempt-limit precedence when the initial live measurement embeds a repairable navigation error', async () => {
    const violation = new PlanNavigationResolutionError('The initial live measurement retained a repairable navigation error.');
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      if (stage2Frontier(request)?.index === 0) return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' };
      throw new Error('Stage 3 remains unresolved.');
    });
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    let replayCalls = 0;
    replayRunObserver.afterRun = (_deps, _storage, options, outcome) => {
      replayCalls += 1;
      if (replayCalls === 2 && options.resolve === true) {
        (outcome.results[0] as { error?: IntegrityViolationError } | undefined)!.error = violation;
      }
    };

    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, heal: { caseTimeoutMs: 300_000, maxStepRepairs: 1 } } }, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ stopReason: 'attempt-limit' });
    expect(result.outcome.errors).toEqual([]);
  });

  it('reports partially-healed when a first Stage 2 advance exhausts the next frontier allowance', async () => {
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      const frontier = stage2Frontier(request);
      if (frontier?.index === 0) return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' };
      return { data: { steps: [{ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_AFTER_SUBMIT) }], ambiguities: [] }, raw: '{}' };
    });
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });

    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, heal: { caseTimeoutMs: 300_000, maxStepRepairs: 5 } } }, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'partially-healed', stopReason: 'attempt-limit' });
  });

  it('reports settled when an attempt-limit Stage 3 replay fully heals the plan', async () => {
    const repairedFirstStep = {
      id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT),
    } as const;
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      const frontier = stage2Frontier(request);
      return {
        data: {
          steps: frontier === undefined
            ? [
              repairedFirstStep,
              { id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_AFTER_SUBMIT) },
            ]
            : [repairedFirstStep],
          ambiguities: [],
        },
        raw: '{}',
      };
    });
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT, REPAIRED_AFTER_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    const before = GroundingDocument.parse(JSON.parse(await scenario.storage.readText(GROUNDING)));
    expect(before.entries).toEqual({ 'click-submit': groundingEntry(SUBMIT, FINGERPRINT) });
    const stage2Snapshots: GroundingDocument[] = [];
    replayRunObserver.afterRun = async (_deps, storage) => {
      const replayPlan = PlanDocument.parse(JSON.parse(await storage.readText(PLAN)));
      const [first, second] = replayPlan.steps;
      if (first?.kind === 'action' && first.action === 'click' && first.intent.description === REPAIRED_SUBMIT.name
        && second?.kind === 'action' && second.action === 'click' && second.intent.description === AFTER_SUBMIT.name) {
        stage2Snapshots.push(GroundingDocument.parse(JSON.parse(await storage.readText(GROUNDING))));
      }
    };
    const result = await heal({
      ...scenario.deps,
      config: { ...scenario.deps.config, heal: { caseTimeoutMs: 300_000, maxStepRepairs: 4 } },
    }, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({
      repairOutcome: 'healed', stopReason: 'settled', finalFirstFailureIndex: scenario.plan.steps.length,
      repairTrace: expect.arrayContaining([
        { stage: 'stage2', stepId: 'click-submit', outcome: 'accepted' },
        { stage: 'stage3', outcome: 'accepted' },
      ]),
    });
    await expect(result.commits.get(OPTIONS.files[0]!)?.commit()).resolves.toEqual({ outcome: 'committed' });
    const persisted = PlanDocument.parse(JSON.parse(await scenario.storage.readText(PLAN)));
    expect(persisted.steps.map(step => step.id)).toEqual(['click-submit', 'click-after']);
    expect(persisted.steps).toMatchObject([
      { action: 'click', intent: { description: REPAIRED_SUBMIT.name } },
      { action: 'click', intent: { description: REPAIRED_AFTER_SUBMIT.name } },
    ]);
    expect(execute.mock.calls.filter(([request]) => stage2Frontier(request) !== undefined)).toHaveLength(1);
    const after = GroundingDocument.parse(JSON.parse(await scenario.storage.readText(GROUNDING)));
    expect(Object.keys(after.entries).sort()).toEqual(['click-after', 'click-submit']);
    expect(after.entries).toMatchObject({
      'click-submit': { kind: 'element', locator: REPAIRED_SUBMIT },
      'click-after': { kind: 'element', locator: REPAIRED_AFTER_SUBMIT },
    });
    // Stage 2 cleared the first binding, and its failing replay saved no entries.
    // Comparing from there would count two additions and miss the changed locator.
    expect(stage2Snapshots.at(-1)?.entries).toEqual({});
    expect(measuredProposal(result)).toEqual([
      { kind: 'plan-regeneration', targetArtifact: PLAN, reasonCode: 'plan-unusable', changeFacets: ['step-content-changed'],
        before: { availability: 'omitted', reason: 'unavailable' }, after: { availability: 'omitted', reason: 'unavailable' } },
      { kind: 'grounding-update', targetArtifact: GROUNDING, reasonCode: 'grounding-mismatch',
        changeFacets: ['entry-added', 'entry-value-changed', 'target-mapping-changed'],
        before: { availability: 'available', summary: { changedEntryCount: 1 } },
        after: { availability: 'available', summary: { changedEntryCount: 2 } } },
    ]);
  });

  it('reports attempt-limit with no prior advance and enters Stage 3', async () => {
    const scenario = await createScenario({
      steps: [AI_STEP],
      grounding: {},
      aiExecutor: createFakeAiExecutor({
        execute: async () => { throw new Error('Stage 3 remains unresolved.'); },
        executeAgentic: async () => ({ outcome: 'failure' }),
      }),
    });
    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, heal: { caseTimeoutMs: 300_000, maxStepRepairs: 1 } } }, OPTIONS);
    expect(result.outcome.results[0]).toMatchObject({ stopReason: 'attempt-limit' });
  });

  it('returns unresolved at a deadline before progress without entering Stage 3', async () => {
    let expired = false;
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      expired = true;
      return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' };
    });
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    const result = await heal({ ...scenario.deps, clock: { now: () => new Date(), monotonicMs: () => expired ? 2 : 0, sleep: async () => undefined }, config: { ...withSingleVerification(scenario.deps.config), heal: { caseTimeoutMs: 1 } } }, OPTIONS);
    const outcome = result.outcome.results[0]!;
    expect({ repairOutcome: outcome.repairOutcome, stopReason: outcome.stopReason, finalFirstFailureIndex: outcome.finalFirstFailureIndex }).toEqual({ repairOutcome: 'unresolved', stopReason: 'deadline', finalFirstFailureIndex: 0 });
    expect(result.commits.has(OPTIONS.files[0]!)).toBe(false);
  });

  it('keeps a progressed candidate committable after the next phase is deadline-denied', async () => {
    let stageTwoGenerationCompleted = false;
    let stageTwoCandidateReplayed = false;
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) {
        expect(stageTwoGenerationCompleted).toBe(true);
        return elementBindingProposal(request);
      }
      if (stage2Frontier(request) !== undefined) stageTwoGenerationCompleted = true;
      return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' };
    });
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    replayRunObserver.afterRun = (_deps, _storage, options) => {
      if (options.resolve === true && stageTwoGenerationCompleted) stageTwoCandidateReplayed = true;
    };
    const clock = { now: () => new Date(), monotonicMs: () => stageTwoCandidateReplayed ? 2 : 0, sleep: async () => undefined };

    const result = await heal({ ...scenario.deps, clock, config: { ...withSingleVerification(scenario.deps.config), heal: { caseTimeoutMs: 1 } } }, OPTIONS);
    const outcome = result.outcome.results[0]!;
    expect(outcome).toMatchObject({ repairOutcome: 'partially-healed', stopReason: 'deadline' });
    expect(stageTwoGenerationCompleted).toBe(true);
    expect(stageTwoCandidateReplayed).toBe(true);
    expect(execute.mock.calls.some(([request]) => isElementBindingProposalRequest(request))).toBe(true);
    const commit = result.commits.get(OPTIONS.files[0]!);
    await expect(commit?.commit()).resolves.toEqual({ outcome: 'committed' });
  });

  it('returns unresolved at a deadline before progress without entering Stage 3', async () => {
    const scenario = await createScenario();
    const result = await heal({ ...scenario.deps, clock: { now: () => new Date(), monotonicMs: vi.fn().mockReturnValueOnce(0).mockReturnValue(2), sleep: async () => undefined }, config: { ...withSingleVerification(scenario.deps.config), heal: { caseTimeoutMs: 1 } } }, OPTIONS);
    const outcome = result.outcome.results[0]!;
    expect({ repairOutcome: outcome.repairOutcome, stopReason: outcome.stopReason, finalFirstFailureIndex: outcome.finalFirstFailureIndex }).toEqual({ repairOutcome: 'unresolved', stopReason: 'deadline', finalFirstFailureIndex: 0 });
    expect(result.commits.has(OPTIONS.files[0]!)).toBe(false);
  });

  it('lets ai-retrace consume the final budget unit before any Stage 2 replacement dispatch', async () => {
    const execute = vi.fn(async (_request: { readonly context?: unknown }) => { throw new Error('Stage 3 remains unresolved.'); });
    const scenario = await createScenario({ steps: [AI_STEP], grounding: {}, aiExecutor: createFakeAiExecutor({ execute, executeAgentic: async () => ({ outcome: 'failure' }) }) });
    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, heal: { caseTimeoutMs: 300_000, maxStepRepairs: 1 } } }, OPTIONS);
    expect(result.outcome.results[0]).toMatchObject({ stopReason: 'attempt-limit' });
    expect(execute.mock.calls.filter(([request]) => stage2Frontier(request) !== undefined)).toHaveLength(0);
  });

  it('retains only the initial step-scoped ai-retrace event when the exhausted Stage 1 dispatch is denied', async () => {
    const recording = createRecordingEventSink();
    const execute = vi.fn(async (_request: { readonly context?: unknown }) => { throw new Error('Stage 3 remains unresolved.'); });
    const executeAgentic = vi.fn(async () => ({ outcome: 'failure' as const }));
    const scenario = await createScenario({ steps: [AI_STEP], grounding: {}, aiExecutor: createFakeAiExecutor({ execute, executeAgentic }) });

    const result = await heal({
      ...scenario.deps,
      events: recording.sink,
      config: { ...scenario.deps.config, heal: { caseTimeoutMs: 300_000, maxStepRepairs: 1 } },
    }, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ stopReason: 'attempt-limit' });
    expect(recording.emitted().filter((event) => event.type === 'ai-call' && event.stepId === 'ai-step')).toEqual([
      expect.objectContaining({
        type: 'ai-call', callId: expect.stringMatching(/^ai-\d+$/), file: OPTIONS.files[0],
        attempt: 1, attemptLimit: 1, stepId: 'ai-step',
      }),
    ]);
    expect(executeAgentic).toHaveBeenCalledOnce();
  });

  it('restores the best incremental candidate when Stage 3 replay does not fully pass', async () => {
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      if (stage2Frontier(request) !== undefined) {
        return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' };
      }
      return { data: { steps: [{ id: 'regenerated-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }, { id: 'regenerated-after', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(AFTER_SUBMIT) }], ambiguities: [] }, raw: '{}' };
    });
    const scenario = await createScenario({ steps: [Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }), Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) })], sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], ...liveEntries(REPAIRED_SUBMIT)]), aiExecutor: createFakeAiExecutor({ execute }) });
    const result = await heal(scenario.deps, OPTIONS);
    const outcome = result.outcome.results[0]!;
    expect({ repairOutcome: outcome.repairOutcome, stopReason: outcome.stopReason, finalFirstFailureIndex: outcome.finalFirstFailureIndex }).toEqual({ repairOutcome: 'partially-healed', stopReason: 'settled', finalFirstFailureIndex: 1 });
    expect(outcome.stage3Rejection).toBeUndefined();
    expect(result.commits.has(OPTIONS.files[0]!)).toBe(true);
  });

  it('restores the pre-Stage-3 best replay when the Stage-3 candidate has a repairable navigation failure', async () => {
    const violation = new PlanNavigationResolutionError('The regenerated candidate could not resolve its navigation.');
    const stage2Invalid: GeneratedPlanResponse = {
      steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [],
    };
    const stage3Candidate: GeneratedPlanResponse = {
      steps: [
        { id: 'stage3-candidate-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) },
        { id: 'stage3-candidate-after', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(AFTER_SUBMIT) },
      ],
      ambiguities: [],
    };
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'best-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'best-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => {
        if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
        const response = stage2Frontier(request) === undefined ? stage3Candidate : stage2Invalid;
        return { data: response, raw: JSON.stringify(response) };
      } }),
    });
    let injectedStage3CandidateReplay = false;
    replayRunObserver.afterRun = (_deps, _storage, options, outcome) => {
      const replay = outcome.results[0];
      if (options.resolve === false || replay?.result.steps[0]?.id !== 'stage3-candidate-submit') return;
      (replay as { error?: IntegrityViolationError } | undefined)!.error = violation;
      injectedStage3CandidateReplay = true;
    };

    const result = await heal(scenario.deps, OPTIONS);
    const outcome = result.outcome.results[0]!;

    expect(injectedStage3CandidateReplay).toBe(true);
    expect({
      repairOutcome: outcome.repairOutcome,
      baselineFirstFailureIndex: outcome.baselineFirstFailureIndex,
      finalFirstFailureIndex: outcome.finalFirstFailureIndex,
      stage3Error: outcome.stage3Error,
    }).toEqual({
      repairOutcome: 'unresolved',
      baselineFirstFailureIndex: 0,
      finalFirstFailureIndex: 0,
      stage3Error: undefined,
    });
    expect(outcome.steps.map(({ id }) => id)).toEqual(['best-submit', 'best-after']);
    expect(result.commits.size).toBe(0);
  });

  it('classifies an unchanged no-Stage-3 measurement as no-changes-needed under R11', async () => {
    const scenario = await createScenario({ sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]) });
    const result = await heal(scenario.deps, OPTIONS);
    const outcome = result.outcome.results[0]!;
    expect({ repairOutcome: outcome.repairOutcome, stopReason: outcome.stopReason, baselineFirstFailureIndex: outcome.baselineFirstFailureIndex, finalFirstFailureIndex: outcome.finalFirstFailureIndex, stage3Error: outcome.stage3Error }).toEqual({ repairOutcome: 'no-changes-needed', stopReason: 'settled', baselineFirstFailureIndex: 1, finalFirstFailureIndex: 1, stage3Error: undefined });
    expect(result.commits.has(OPTIONS.files[0]!)).toBe(false);
  });

  it('classifies a no-Stage-3 measurement that reaches plan length as healed under R11', async () => {
    const scenario = await createScenario({
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], ...liveEntries(REPAIRED_SUBMIT)]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request) ? elementBindingProposal(request) : { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' } }),
    });
    const result = await heal(scenario.deps, OPTIONS);
    const outcome = result.outcome.results[0]!;
    expect({ repairOutcome: outcome.repairOutcome, stopReason: outcome.stopReason, baselineFirstFailureIndex: outcome.baselineFirstFailureIndex, finalFirstFailureIndex: outcome.finalFirstFailureIndex, stage3Error: outcome.stage3Error }).toEqual({ repairOutcome: 'healed', stopReason: 'settled', baselineFirstFailureIndex: 0, finalFirstFailureIndex: 1, stage3Error: undefined });
    expect(result.commits.has(OPTIONS.files[0]!)).toBe(true);
  });

  it('classifies a no-Stage-3 measurement that advances but still fails as partially-healed under R11', async () => {
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      if (stage2Frontier(request)?.index === 0) {
        return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' };
      }
      throw new AiResponseInvalidError('No further candidate is available.');
    });
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }), Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) })],
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], ...liveEntries(REPAIRED_SUBMIT)]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    const result = await heal(scenario.deps, OPTIONS);
    const outcome = result.outcome.results[0]!;
    // This fixture's frontier-0 Stage 2 candidate is admissible and succeeds,
    // strictly advancing the frontier to 1 before Stage 3 fails. Per F5h/G2, a
    // verified candidate that strictly advanced past baseline is retained rather
    // than discarded when a later phase fails, so the case settles as
    // partially-healed at the advanced index, matching this test's own title.
    expect({ repairOutcome: outcome.repairOutcome, stopReason: outcome.stopReason, baselineFirstFailureIndex: outcome.baselineFirstFailureIndex, finalFirstFailureIndex: outcome.finalFirstFailureIndex, stage3Error: outcome.stage3Error }).toEqual({ repairOutcome: 'partially-healed', stopReason: 'settled', baselineFirstFailureIndex: 0, finalFirstFailureIndex: 1, stage3Error: expect.any(Error) });
    expect(result.commits.has(OPTIONS.files[0]!)).toBe(true);
  });

  it('classifies a no-Stage-3 measurement without advance as unresolved under R11', async () => {
    const scenario = await createScenario({ launchFailure: true });
    const result = await heal(scenario.deps, OPTIONS);
    const outcome = result.outcome.results[0]!;
    expect({ repairOutcome: outcome.repairOutcome, stopReason: outcome.stopReason, baselineFirstFailureIndex: outcome.baselineFirstFailureIndex, finalFirstFailureIndex: outcome.finalFirstFailureIndex, stage3Error: outcome.stage3Error }).toEqual({ repairOutcome: 'unresolved', stopReason: 'settled', baselineFirstFailureIndex: 0, finalFirstFailureIndex: 0, stage3Error: expect.any(Error) });
    expect(result.commits.has(OPTIONS.files[0]!)).toBe(false);
  });

  it.each(['none', 'ai-retrace', 'element-reground'] as const)('varies provider dispatches by %s grounding recovery mode', async (mode) => {
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (mode !== 'element-reground') throw new AiExecutorUnavailableError('No replacement candidate is available.');
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      if (stage2Frontier(request) !== undefined) return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' };
      throw new AiExecutorUnavailableError('No full-plan candidate is available.');
    });
    const executeAgentic = vi.fn(async () => ({ outcome: 'failure' as const }));
    const step = mode === 'none'
      ? Step.parse({ id: 'navigate', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })
      : mode === 'ai-retrace'
        ? AI_STEP
        : Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) });
    const scenario = await createScenario({ steps: mode === 'element-reground' ? CONFIRMED_SUBMIT_STEPS : [step], grounding: {}, ...(mode === 'element-reground' ? { sessionEntries: liveEntries(REPAIRED_SUBMIT) } : {}), aiExecutor: createFakeAiExecutor({ execute, executeAgentic }) });
    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, heal: { caseTimeoutMs: 300_000, maxStepRepairs: mode === 'element-reground' ? 4 : 1 } } }, OPTIONS);
    const replacementDispatches = execute.mock.calls.filter(([request]) => stage2Frontier(request) !== undefined);
    const nonReplacementDispatches = execute.mock.calls.filter(([request]) => stage2Frontier(request) === undefined);
    const expected = mode === 'none'
      ? { replacement: 1, nonReplacement: 1, aiRetrace: 0 }
      : mode === 'ai-retrace'
        ? { replacement: 0, nonReplacement: 1, aiRetrace: 1 }
        : { replacement: 1, nonReplacement: 3, aiRetrace: 0 };
    expect({ replacement: replacementDispatches.length, nonReplacement: nonReplacementDispatches.length, aiRetrace: executeAgentic.mock.calls.length }).toEqual(expected);
    expect(result.outcome.results[0]?.aiCalls).toBe(expected.replacement + expected.nonReplacement + expected.aiRetrace);
  });

  it('reports zero AI calls for a fully cached case that needs no repair', async () => {
    const sessionEntries = liveEntries(SUBMIT);
    const fingerprint = sessionEntries.get(elementRefKey(SUBMIT))?.currentFingerprint;
    if (fingerprint === undefined) throw new Error('The cache-hit fixture requires a live fingerprint.');
    const scenario = await createScenario({
      sessionEntries,
      grounding: { 'click-submit': groundingEntry(SUBMIT, fingerprint) },
    });

    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({
      repairOutcome: 'no-changes-needed',
      aiCalls: 0,
    });
    expect(scenario.deps.resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('applies ai.timeoutMs to Stage 2 and classifies its own timeout as a provider rejection', async () => {
    let stage2Signal: AbortSignal | undefined;
    const execute = vi.fn(async (request: { readonly context?: unknown; readonly signal?: AbortSignal }) => {
      if (stage2Frontier(request) !== undefined) {
        stage2Signal = request.signal;
        if (request.signal === undefined) throw new Error('Stage 2 must pass a composed deadline signal.');
        await new Promise<never>((_resolve, reject) => {
          if (request.signal!.aborted) {
            reject(request.signal!.reason);
            return;
          }
          request.signal!.addEventListener('abort', () => reject(request.signal!.reason), { once: true });
        });
      }
      return { data: { steps: [], ambiguities: [] }, raw: '{}' };
    });
    const recording = createRecordingEventSink();
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute }),
    });

    const result = await heal({
      ...scenario.deps,
      events: recording.sink,
      config: { ...scenario.deps.config, ai: { ...scenario.deps.config.ai, timeoutMs: 5 } },
    }, OPTIONS);

    expect(stage2Signal?.aborted).toBe(true);
    expect(stage2Signal?.reason).toMatchObject({ name: 'TimeoutError' });
    expect(recording.emitted()).toContainEqual({
      type: 'heal-stage2-rejected', stepId: 'repair-me', reason: 'provider-error',
    });
    const stage2Call = recording.emitted().find((event) => event.type === 'ai-call' && event.stepId === 'repair-me');
    expect(stage2Call).toMatchObject({ type: 'ai-call', callId: 'ai-1', stepId: 'repair-me' });
    if (stage2Call?.type !== 'ai-call') throw new Error('Expected one admitted Stage 2 dispatch.');
    expect(recording.emitted().filter((event) => event.type === 'ai-result' && event.callId === stage2Call.callId)).toEqual([
      { type: 'ai-result', callId: stage2Call.callId, durationMs: 0, outcome: 'error' },
    ]);
    expect(aiExecutorUnavailableObserver.messages.filter((message) => (
      message === 'The AI provider did not respond within the configured timeout.'
    ))).toHaveLength(1);
    expect(execute.mock.calls.filter(([request]) => stage2Frontier(request) !== undefined)).toHaveLength(1);
    expect(result.outcome.results[0]?.aiCalls).toBe(2);
  });

  it('counts a discarded Stage 2 repair and Stage 3 generation once each and emits one result per admission', async () => {
    const recording = createRecordingEventSink();
    const execute = vi.fn(async (request: { readonly context?: unknown }) => ({
      data: stage2Frontier(request) === undefined
        ? { steps: [{ id: 'regenerated', kind: 'action', target: 'web', action: 'navigate', url: '/healed' }], ambiguities: [] }
        : { steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }], ambiguities: [] },
      raw: '{}',
    }));
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute }),
    });

    const result = await heal({ ...scenario.deps, events: recording.sink }, OPTIONS);
    const aiCalls = recording.emitted().filter((event) => event.type === 'ai-call');
    const aiResults = recording.emitted().filter((event) => event.type === 'ai-result');

    expect(result.outcome.results[0]?.aiCalls).toBe(2);
    expect(aiCalls).toEqual([
      expect.objectContaining({ type: 'ai-call', callId: 'ai-1', file: OPTIONS.files[0], attempt: 1, attemptLimit: 1, stepId: 'repair-me' }),
      expect.objectContaining({ type: 'ai-call', callId: 'ai-2', file: OPTIONS.files[0], attempt: 1, attemptLimit: 1 }),
    ]);
    expect(aiResults.map(({ callId }) => callId)).toEqual(['ai-1', 'ai-2']);
    expect(aiResults.filter(({ callId }) => callId === 'ai-1')).toHaveLength(1);
    expect(aiResults.filter(({ callId }) => callId === 'ai-2')).toHaveLength(1);
    expect(recording.emitted()).toContainEqual({
      type: 'heal-stage2-rejected', stepId: 'repair-me', reason: 'no-advance',
    });
  });

  it('shares one unbroken call-id sequence across nested replay, Stage 2, and Stage 3 without double-counting', async () => {
    const recording = createRecordingEventSink();
    const execute = vi.fn(async () => ({ data: { confirmed: false }, raw: '{}' }));
    const executeAgentic = vi.fn(async () => ({ outcome: 'failure' as const }));
    const scenario = await createScenario({
      steps: [AI_STEP],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute, executeAgentic }),
    });

    const result = await heal({
      ...scenario.deps,
      events: recording.sink,
      config: { ...scenario.deps.config, heal: { caseTimeoutMs: 300_000, maxStepRepairs: 3 } },
    }, OPTIONS);
    const aiCalls = recording.emitted().filter((event) => event.type === 'ai-call');
    const aiResults = recording.emitted().filter((event) => event.type === 'ai-result');
    const actualProviderCalls = execute.mock.calls.length + executeAgentic.mock.calls.length;

    expect(aiCalls.map(({ callId }) => callId)).toEqual(['ai-1', 'ai-2', 'ai-3', 'ai-4']);
    expect(aiCalls.map(({ stepId }) => stepId)).toEqual(['ai-step', 'ai-step', 'ai-step', undefined]);
    expect(aiCalls).toEqual(aiCalls.map((event) => expect.objectContaining({
      type: 'ai-call', callId: event.callId, file: OPTIONS.files[0], attempt: 1, attemptLimit: 1,
    })));
    expect(aiResults.map(({ callId }) => callId)).toEqual(['ai-1', 'ai-2', 'ai-3', 'ai-4']);
    for (const call of aiCalls) {
      expect(aiResults.filter((event) => event.callId === call.callId)).toHaveLength(1);
    }
    expect(result.outcome.results[0]?.aiCalls).toBe(actualProviderCalls);
    expect(result.outcome.results[0]?.aiCalls).toBe(4);
  });

  it('deduplicates explicitly selected files before creating cases', async () => {
    const scenario = await createScenario({
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]),
    });

    const result = await heal(scenario.deps, { ...OPTIONS, files: [OPTIONS.files[0]!, OPTIONS.files[0]!] });

    expect(result.outcome.results).toHaveLength(1);
    expect(result.outcome.results.map((outcome) => outcome.file)).toEqual([OPTIONS.files[0]]);
  });

  it('does not perform a live replay or resolve AI when the cache-only baseline fully passes', async () => {
    const resolveAiExecutor = vi.fn(async () => createFakeAiExecutor());
    const replayModes: boolean[] = [];
    const scenario = await createScenario({
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]),
    });

    replayRunObserver.afterRun = (_deps, _storage, options) => { replayModes.push(options.resolve === false); };

    const result = await heal({ ...scenario.deps, resolveAiExecutor }, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'no-changes-needed', stopReason: 'settled' });
    expect(replayModes).toEqual([true]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('heals an element-reground frontier through Stage 2 and retains the proposed replacement', async () => {
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' };
    });
    const scenario = await createScenario({
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });

    const result = await heal(scenario.deps, OPTIONS);
    const commit = result.commits.get(OPTIONS.files[0]!);

    expect(execute.mock.calls.some(([request]) => stage2Frontier(request) !== undefined)).toBe(true);
    await expect(commit?.commit()).resolves.toEqual({ outcome: 'committed' });
    const plan = PlanDocument.parse(JSON.parse(await scenario.storage.readText(PLAN)));
    expect(plan.steps[0]).toMatchObject({ id: 'click-submit', action: 'click', intent: { description: REPAIRED_SUBMIT.name, roleHint: REPAIRED_SUBMIT.role } });
  });

  it.each([
    ['accepts a locator-only replacement', 'click', true],
    ['rejects an obligation-changing replacement', 'navigate', false],
  ] as const)('%s for an element-reground Stage 2 candidate', async (_name, action, shouldCommit) => {
    const events = createRecordingEventSink();
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      if (stage2Frontier(request) === undefined) throw new AiResponseInvalidError('No full-plan candidate is available.');
      return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action, ...(action === 'click' ? { intent: generatedIntent(REPAIRED_SUBMIT) } : { url: '/different-obligation' }) }], ambiguities: [] }, raw: '{}' };
    });
    const scenario = await createScenario({
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });

    const result = await heal({ ...scenario.deps, events: events.sink }, OPTIONS);

    expect(execute.mock.calls.some(([request]) => stage2Frontier(request) !== undefined)).toBe(true);
    expect(result.commits.has(OPTIONS.files[0]!)).toBe(shouldCommit);
    if (!shouldCommit) {
      expect(events.emitted()).toContainEqual({
        type: 'heal-stage2-rejected',
        stepId: 'click-submit',
        reason: 'obligation-mismatch',
      });
    }
  });

  it('restores the pre-phase snapshot when the deadline expires between Stage 2 dispatches', async () => {
    let expired = false;
    let deniedPhaseStorage: StorageAdapter | undefined;
    const events = createRecordingEventSink();
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (stage2Frontier(request) !== undefined) {
        expired = true;
        return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' };
      }
      return elementBindingProposal(request);
    });
    const scenario = await createScenario({
      steps: CONFIRMED_SUBMIT_STEPS,
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    const originalPlan = await scenario.storage.readText(PLAN);
    const originalGrounding = await scenario.storage.readText(GROUNDING);
    replayRunObserver.afterRun = (_deps, storage, options) => {
      if (options.resolve === true && expired) deniedPhaseStorage = storage;
    };

    const result = await heal({
      ...scenario.deps,
      events: events.sink,
      clock: { now: () => new Date(), monotonicMs: () => expired ? 2 : 0, sleep: async () => undefined },
      config: { ...withSingleVerification(scenario.deps.config), heal: { caseTimeoutMs: 1 } },
    }, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'unresolved', stopReason: 'deadline', finalFirstFailureIndex: 0 });
    expect(result.commits.size).toBe(0);
    expect(deniedPhaseStorage).toBeDefined();
    await expect(Promise.all([
      deniedPhaseStorage!.readText(PLAN),
      deniedPhaseStorage!.readText(GROUNDING),
    ])).resolves.toEqual([originalPlan, originalGrounding]);
    expect(execute.mock.calls.map(([request]) => stage2Frontier(request) !== undefined)).toEqual([false, false, true]);
    expect(events.emitted().filter((event) => event.type === 'ai-call' && event.stepId === 'click-submit')).toEqual([
      expect.objectContaining({
        type: 'ai-call', callId: expect.stringMatching(/^ai-\d+$/), file: OPTIONS.files[0],
        attempt: 1, attemptLimit: 1, stepId: 'click-submit',
      }),
      expect.objectContaining({
        type: 'ai-call', callId: expect.stringMatching(/^ai-\d+$/), file: OPTIONS.files[0],
        attempt: 1, attemptLimit: 1, stepId: 'click-submit',
      }),
      expect.objectContaining({
        type: 'ai-call', callId: expect.stringMatching(/^ai-\d+$/), file: OPTIONS.files[0],
        attempt: 1, attemptLimit: 1, stepId: 'click-submit',
      }),
    ]);
    expect(events.emitted().filter((event) => event.type === 'heal-stage2-rejected')).toEqual([]);
  });

  it('starts the case deadline after preflight and does not charge preflight elapsed time', async () => {
    let preflightFinished = false;
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' };
    });
    const resolveAiExecutor = vi.fn(async () => createFakeAiExecutor({ execute }));
    const scenario = await createScenario({
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
    });
    const storage: StorageAdapter = {
      ...scenario.storage,
      async readTextSnapshot(path) {
        const snapshot = await scenario.storage.readTextSnapshot(path);
        if (path === GROUNDING) preflightFinished = true;
        return snapshot;
      },
    };
    const monotonicMs = vi.fn(() => preflightFinished ? 50_000 : 0);

    const result = await heal({
      ...scenario.deps,
      storage,
      resolveAiExecutor,
      clock: { now: () => new Date(), monotonicMs, sleep: async () => undefined },
      config: { ...withSingleVerification(scenario.deps.config), heal: { caseTimeoutMs: 1 } },
    }, OPTIONS);

    expect(preflightFinished).toBe(true);
    expect(result.outcome.results[0]).toMatchObject({ repairOutcome: 'healed', stopReason: 'settled' });
    expect(execute.mock.calls.some(([request]) => stage2Frontier(request) !== undefined)).toBe(true);
    expect(resolveAiExecutor).toHaveBeenCalled();
    expect(monotonicMs.mock.calls.length).toBeGreaterThan(0);
  });

  it('gives the second file an independent deadline and commit capability after the first expires', async () => {
    const first = OPTIONS.files[0]!;
    const second = '/workspace/tests/second.test.md';
    const firstPlan = PLAN;
    const firstGrounding = GROUNDING;
    let activeFile = first;
    const clockCalls = new Map<string, number>();
    const scenario = await createScenario({
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' } }),
    });
    const secondPlan = scenario.deps.layout.planPathFor(second);
    const secondGrounding = scenario.deps.layout.groundingPathFor(second);
    await scenario.storage.writeText(second, await scenario.storage.readText(first));
    await scenario.storage.writeText(secondPlan, await scenario.storage.readText(PLAN));
    await scenario.storage.writeText(secondGrounding, await scenario.storage.readText(GROUNDING));
    const storage: StorageAdapter = {
      ...scenario.storage,
      async readTextSnapshot(path) {
        if (path === first || path === firstPlan || path === firstGrounding) activeFile = first;
        if (path === second || path === secondPlan || path === secondGrounding) activeFile = second;
        return scenario.storage.readTextSnapshot(path);
      },
    };
    const monotonicMs = vi.fn(() => {
      const calls = (clockCalls.get(activeFile) ?? 0) + 1;
      clockCalls.set(activeFile, calls);
      if (activeFile === first) return calls === 1 ? 0 : 2;
      return 100;
    });

    const result = await heal({
      ...scenario.deps,
      storage,
      clock: { now: () => new Date(), monotonicMs, sleep: async () => undefined },
      config: { ...withSingleVerification(scenario.deps.config), heal: { caseTimeoutMs: 1, maxStepRepairs: 2 } },
    }, { ...OPTIONS, files: [first, second] });

    expect(result.outcome.results).toHaveLength(2);
    expect(result.outcome.results[0]).toMatchObject({ file: first, repairOutcome: 'unresolved', stopReason: 'deadline' });
    expect(result.outcome.results[1]).toMatchObject({ file: second, repairOutcome: 'healed', stopReason: 'settled' });
    expect(result.commits.has(first)).toBe(false);
    expect(result.commits.has(second)).toBe(true);
    expect(clockCalls.get(second)).toBeGreaterThan(0);
  });

  it('keeps the F5j dispatch-budget wording byte-identical across public surfaces', async () => {
    const sentence = 'Hard limit on real provider dispatches started during incremental repair. Charged at dispatch time regardless of outcome. Includes element confirmation dispatches. Excludes the cache-only baseline and Stage 3.';
    const [schema, cli, docs] = await Promise.all([
      readFile(new URL('../../../src/core/config/schema.ts', import.meta.url), 'utf8'),
      readFile(new URL('../../../src/core/cli/manifest.ts', import.meta.url), 'utf8'),
      readFile(new URL('../../../docs/configuration.md', import.meta.url), 'utf8'),
    ]);

    expect(schema).toContain(sentence);
    expect(cli).toContain(sentence);
    expect(docs).toContain(sentence);
  });
});

describe('heal interruption contract', () => {
  it('turns a pre-aborted batch into ordered pending identities without starting case work', async () => {
    const controller = new AbortController();
    controller.abort();
    const scenario = await createScenario({ signal: controller.signal });
    const first = OPTIONS.files[0]!;
    const second = '/workspace/tests/second.test.md';

    const result = await heal(scenario.deps, { ...OPTIONS, files: [first, second] });

    expect(result.outcome).toMatchObject({ interrupted: true, results: [], errors: [] });
    expect(result.outcome.skipped).toEqual([{ file: first }, { file: second }]);
    expect(scenario.deps.uiExecutor).not.toHaveBeenCalled();
    expect(scenario.deps.resolveAiExecutor).not.toHaveBeenCalled();
    expect(scenario.textWrites).not.toHaveBeenCalled();
  });

  it('retains a completed first result and skips the remaining suffix after cancellation', async () => {
    const controller = new AbortController();
    const scenario = await createScenario({
      signal: controller.signal,
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]),
    });
    const first = OPTIONS.files[0]!;
    const second = '/workspace/tests/second.test.md';
    const originalPlan = await scenario.storage.readText(PLAN);
    const originalGrounding = await scenario.storage.readText(GROUNDING);
    await scenario.storage.writeText(second, PROMPT);
    await scenario.storage.writeText(scenario.deps.layout.planPathFor(second), originalPlan);
    await scenario.storage.writeText(scenario.deps.layout.groundingPathFor(second), originalGrounding);
    scenario.textWrites.mockClear();

    const originalMarkTerminal = BatchInterruptionTracker.prototype.markTerminal;
    let firstTerminalMarks = 0;
    const markTerminal = vi.spyOn(BatchInterruptionTracker.prototype, 'markTerminal').mockImplementation(function markTerminalAfterFirstCase(this: BatchInterruptionTracker, workKey) {
      originalMarkTerminal.call(this, workKey);
      if (workKey === first && ++firstTerminalMarks === 2) controller.abort();
    });

    try {
      const result = await heal(scenario.deps, { ...OPTIONS, files: [first, second] });

      expect(result.outcome).toMatchObject({ interrupted: true, errors: [] });
      expect(result.outcome.results).toHaveLength(1);
      expect(result.outcome.results[0]).toMatchObject({ file: first, repairOutcome: 'no-changes-needed' });
      expect(result.outcome.skipped).toEqual([{ file: second }]);
      expect(scenario.deps.uiExecutor).toHaveBeenCalledTimes(2);
      expect(scenario.textWrites).not.toHaveBeenCalled();
    } finally {
      markTerminal.mockRestore();
    }
  });

  it('reports a case interrupted inside its own replay instead of dropping its identity', async () => {
    const controller = new AbortController();
    const entries = new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]);
    let releaseLaunch: ((session: BrowserSession) => void) | undefined;
    let notifyLaunchStarted: (() => void) | undefined;
    const launchStarted = new Promise<void>((resolve) => { notifyLaunchStarted = resolve; });
    const uiExecutor = vi.fn<HealDeps['uiExecutor']>(() => ({
      kind: 'playwright', surface: 'web', capabilities: new Set(UI_CAPABILITIES),
      launch: () => new Promise<BrowserSession>((resolve) => {
        releaseLaunch = resolve;
        notifyLaunchStarted?.();
      }),
    }));
    const scenario = await createScenario({ signal: controller.signal, sessionEntries: entries, uiExecutor });
    const first = OPTIONS.files[0]!;
    const second = '/workspace/tests/second.test.md';

    const running = heal(scenario.deps, { ...OPTIONS, files: [first, second] });
    await launchStarted;
    controller.abort();
    releaseLaunch?.(createFakeBrowserSession(entries, {
      baseUrl: TARGETS.web.baseUrl,
      currentUrl: TARGETS.web.baseUrl,
      snapshot: healSnapshot(entries),
    }));

    await expect(running).resolves.toMatchObject({
      outcome: {
        interrupted: true,
        results: [],
        errors: [],
        skipped: [{ file: first }, { file: second }],
      },
    });
    expect(uiExecutor).toHaveBeenCalledTimes(2);
  });

  it('restores the Stage-1 snapshot when its replay is interrupted', async () => {
    const controller = new AbortController();
    let stageOneOverlay: { readonly readText: (path: string) => Promise<string> } | undefined;
    let releaseStageOne: ((session: BrowserSession) => void) | undefined;
    let markStageOneStarted: (() => void) | undefined;
    const stageOneStarted = new Promise<void>((resolve) => { markStageOneStarted = resolve; });
    let launches = 0;
    const uiExecutor = vi.fn<HealDeps['uiExecutor']>(() => ({
      kind: 'playwright', surface: 'web', capabilities: new Set(UI_CAPABILITIES),
      launch: () => {
        launches += 1;
        if (launches !== 2) {
          return Promise.resolve(createFakeBrowserSession(new Map(), {
            baseUrl: TARGETS.web.baseUrl,
            currentUrl: TARGETS.web.baseUrl,
            snapshot: healSnapshot(new Map()),
          }));
        }
        return new Promise<BrowserSession>((resolve) => {
          releaseStageOne = resolve;
          markStageOneStarted?.();
        });
      },
    }));
    const scenario = await createScenario({ signal: controller.signal, uiExecutor });
    const originalGrounding = await scenario.storage.readText(GROUNDING);
    replayRunObserver.afterRun = async (_deps, storage, options) => {
      if (options.resolve === true) stageOneOverlay = storage;
    };

    try {
      const running = heal(scenario.deps, OPTIONS);
      await stageOneStarted;
      controller.abort();
      releaseStageOne?.(createFakeBrowserSession(new Map(), {
        baseUrl: TARGETS.web.baseUrl,
        currentUrl: TARGETS.web.baseUrl,
        snapshot: healSnapshot(new Map()),
      }));

      await expect(running).resolves.toMatchObject({
        outcome: { interrupted: true, results: [], errors: [], skipped: [{ file: OPTIONS.files[0] }] },
      });
      expect(uiExecutor).toHaveBeenCalledTimes(3);
      expect(stageOneOverlay).toBeDefined();
      await expect(stageOneOverlay!.readText(GROUNDING)).resolves.toBe(originalGrounding);
    } finally {
      replayRunObserver.afterRun = undefined;
    }
  });

  it('lets cancellation win over a simultaneous classifiable Stage-2 delegate failure without rejection, Stage 3, or retained writes', async () => {
    const controller = new AbortController();
    const events = createRecordingEventSink();
    const replacementRequests: Stage2RequestContext[] = [];
    const execute = vi.fn(async (request: { readonly context?: unknown }) => {
      replacementRequests.push(structuredClone(request.context as Stage2RequestContext));
      controller.abort();
      throw new AiResponseInvalidError('Provider response became invalid at cancellation.');
    });
    const scenario = await createScenario({
      signal: controller.signal,
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    const originalPlan = await scenario.storage.readText(PLAN);
    const originalGrounding = await scenario.storage.readText(GROUNDING);

    const result = await heal({ ...scenario.deps, events: events.sink }, OPTIONS);

    expect(result.outcome).toMatchObject({
      interrupted: true,
      results: [],
      errors: [],
      skipped: [{ file: OPTIONS.files[0] }],
    });
    expect(replacementRequests).toHaveLength(1);
    expect(replacementRequests[0]).toMatchObject({ trustedInputs: { frontier: { stepId: 'repair-me', index: 0 }, repairHistory: [] } });
    expect(events.emitted().filter((event) => event.type === 'ai-call' && event.stepId === 'repair-me')).toEqual([
      expect.objectContaining({
        type: 'ai-call', callId: expect.stringMatching(/^ai-\d+$/), file: OPTIONS.files[0],
        attempt: 1, attemptLimit: 1, stepId: 'repair-me',
      }),
    ]);
    expect(events.emitted().filter((event) => event.type === 'heal-stage2-rejected')).toEqual([]);
    expect(result.commits.size).toBe(0);
    await expect(Promise.all([scenario.storage.readText(PLAN), scenario.storage.readText(GROUNDING)])).resolves.toEqual([originalPlan, originalGrounding]);
  });

  it('restores the Stage-2 snapshot when cancellation arrives during candidate replay', async () => {
    const controller = new AbortController();
    const events = createRecordingEventSink();
    const replacementRequests: Stage2RequestContext[] = [];
    let stageTwoOverlay: StorageAdapter | undefined;
    replayRunObserver.afterRun = (_deps, storage, options) => {
      if (options.resolve === true && stageTwoOverlay === undefined) stageTwoOverlay = storage;
    };
    let launchCount = 0;
    let releaseCandidateReplay: ((session: BrowserSession) => void) | undefined;
    let markCandidateReplayStarted: (() => void) | undefined;
    const candidateReplayStarted = new Promise<void>((resolve) => { markCandidateReplayStarted = resolve; });
    const uiExecutor = vi.fn<HealDeps['uiExecutor']>(() => ({
      kind: 'playwright', surface: 'web', capabilities: new Set(UI_CAPABILITIES),
      launch: () => {
        launchCount += 1;
        if (launchCount !== 3) {
          return Promise.resolve(createFakeBrowserSession(new Map(), {
            baseUrl: TARGETS.web.baseUrl,
            currentUrl: TARGETS.web.baseUrl,
            snapshot: healSnapshot(new Map()),
          }));
        }
        return new Promise<BrowserSession>((resolve) => {
          releaseCandidateReplay = resolve;
          markCandidateReplayStarted?.();
        });
      },
    }));
    const response = { steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: '/healed' }], ambiguities: [] };
    const execute = vi.fn(async (request: { readonly context?: unknown }) => {
      replacementRequests.push(structuredClone(request.context as Stage2RequestContext));
      return { data: response, raw: JSON.stringify(response) };
    });
    const scenario = await createScenario({
      signal: controller.signal,
      uiExecutor,
      steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    const originalPlan = await scenario.storage.readText(PLAN);
    const originalGrounding = await scenario.storage.readText(GROUNDING);

    const running = heal({ ...scenario.deps, events: events.sink }, OPTIONS);
    await candidateReplayStarted;
    controller.abort();
    releaseCandidateReplay?.(createFakeBrowserSession(new Map(), {
      baseUrl: TARGETS.web.baseUrl,
      currentUrl: TARGETS.web.baseUrl,
      snapshot: healSnapshot(new Map()),
    }));
    const result = await running;

    expect(result.outcome).toMatchObject({
      interrupted: true,
      results: [],
      errors: [],
      skipped: [{ file: OPTIONS.files[0] }],
    });
    expect(replacementRequests).toHaveLength(1);
    expect(replacementRequests[0]).toMatchObject({ trustedInputs: { frontier: { stepId: 'repair-me', index: 0 }, repairHistory: [] } });
    expect(events.emitted().filter((event) => event.type === 'ai-call' && event.stepId === 'repair-me')).toEqual([
      expect.objectContaining({
        type: 'ai-call', callId: expect.stringMatching(/^ai-\d+$/), file: OPTIONS.files[0],
        attempt: 1, attemptLimit: 1, stepId: 'repair-me',
      }),
    ]);
    expect(events.emitted().filter((event) => event.type === 'heal-stage2-rejected')).toEqual([]);
    expect(result.commits.size).toBe(0);
    expect(stageTwoOverlay).toBeDefined();
    await expect(Promise.all([stageTwoOverlay!.readText(PLAN), stageTwoOverlay!.readText(GROUNDING)])).resolves.toEqual([originalPlan, originalGrounding]);
  });

  it.each(['normal return', 'thrown preflight error'] as const)('disposes the interruption tracker after %s', async (mode) => {
    const dispose = vi.spyOn(BatchInterruptionTracker.prototype, 'dispose');
    const scenario = await createScenario();
    const deps = mode === 'normal return'
      ? scenario.deps
      : {
        ...scenario.deps,
        layout: { ...scenario.deps.layout, planPathFor: () => { throw new Error('preflight failed'); } },
      };

    try {
      if (mode === 'normal return') {
        await expect(heal(deps, { ...OPTIONS, files: [] , list: true })).resolves.toBeDefined();
      } else {
        await expect(heal(deps, OPTIONS)).resolves.toMatchObject({
          outcome: { errors: [expect.objectContaining({ file: OPTIONS.files[0] })] },
        });
      }
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      dispose.mockRestore();
    }
  });
});

describe('TEST-H1 through TEST-H6 Stage 1 grounding repair', () => {
  it.each([
    ['click', 'element-reground'],
    ['press', 'element-reground'],
    ['fill', 'element-reground'],
    ['fill-secret', 'element-reground'],
    ['navigate', 'none'],
  ] as const)('TEST-H1 classifies action %s as %s', (action, expected) => {
    const step = Step.parse({
      id: 'action-step', kind: 'action', target: 'web', action,
      ...(action === 'navigate' ? { url: '/next' } : { intent: committedIntent(SUBMIT) }),
      ...(action === 'fill' ? { value: 'text' } : {}),
      ...(action === 'fill-secret' ? { secretRef: '{{secrets.PASSWORD}}' } : {}),
      ...(action === 'press' ? { key: 'Enter' } : {}),
    });
    expect(groundingRecoveryModeForStep(step)).toBe(expected);
  });

  it.each([
    ['element-visible', 'confirms-reground'],
    ['text-equals', 'confirms-reground'],
    ['text-visible', 'confirms-reground'],
    ['url-matches', 'confirms-reground'],
    ['element-count', 'confirms-reground'],
  ] as const)('TEST-H1 classifies assert %s as %s', (check, expected) => {
    const step = Step.parse({
      id: 'assert-step', kind: 'assert', target: 'web', check,
      ...(check === 'element-visible' || check === 'text-equals' || check === 'element-count' ? { intent: { ...committedIntent(SUBMIT), quote: { text: 'submit', sourceSpan: FIXTURE_SPAN } } } : {}),
      ...(check === 'text-equals' || check === 'text-visible' ? { text: 'Dashboard' } : {}),
      ...(check === 'url-matches' ? { pattern: '/dashboard' } : {}),
      ...(check === 'element-count' ? { count: 1 } : {}),
    });
    expect(groundingRecoveryModeForStep(step)).toBe(expected);
  });

  it('TEST-H1 classifies capture and ai', () => {
    expect(groundingRecoveryModeForStep(Step.parse({ id: 'capture-step', kind: 'capture', target: 'web', variable: 'dashboard', intent: committedIntent(SUBMIT) }))).toBe('element-reground');
    expect(groundingRecoveryModeForStep(AI_STEP)).toBe('ai-retrace');
  });

  it('TEST-H2 sends an unconfirmed click to Stage 2 with no-confirming-step', async () => {
    const scenario = await createScenario({ grounding: {}, aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: { steps: [], ambiguities: [] }, raw: '{}' }) }) });
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([
      { stage: 'stage1', stepId: 'click-submit', outcome: 'not-eligible', reason: 'no-confirming-step' },
      expect.objectContaining({ stage: 'stage2', stepId: 'click-submit' }),
    ]));
  });

  it('TEST-H2 rebinds a confirmed click and records its new provenance without changing the plan', async () => {
    const steps = [
      Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
      Step.parse({ id: 'confirm-submit', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard', confirms: ['click-submit'] }),
    ];
    let bindings = 0;
    const scenario = await createScenario({
      steps, grounding: { 'click-submit': groundingEntry(SUBMIT, FINGERPRINT) }, sessionEntries: liveEntries(SUBMIT),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request) && bindings++ === 0
        ? { data: { proposal: { outcome: 'none' } }, raw: '{"proposal":{"outcome":"none"}}' }
        : elementBindingProposal(request) }),
    });
    const beforePlan = await scenario.storage.readText(PLAN);
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage1', stepId: 'click-submit', outcome: 'accepted' }]));
    expect(result.outcome.results[0]?.steps).toContainEqual(expect.objectContaining({ id: 'confirm-submit', status: 'passed' }));
    expect(await scenario.storage.readText(PLAN)).toBe(beforePlan);
    const grounding = GroundingDocument.parse(JSON.parse(await scenario.storage.readText(GROUNDING)));
    expect(grounding.entries['click-submit']).toEqual(expect.objectContaining({ kind: 'element', provenance: 'ai-proposed' }));
    expect(measuredProposal(result)).toEqual([{
      kind: 'grounding-update', targetArtifact: GROUNDING, reasonCode: 'grounding-mismatch',
      changeFacets: ['entry-value-changed'],
      before: { availability: 'omitted', reason: 'unavailable' }, after: { availability: 'omitted', reason: 'unavailable' },
    }]);
  });

  it('TEST-H3 skips confirms-reground when the failed assert lists no confirms', async () => {
    const prompt = '# Sign in\n\nWhen I click "submit", I reach the dashboard.\n';
    const sourceSpan = { startLine: 3, startColumn: 15, endLine: 3, endColumn: 21 } as const;
    const scenario = await createScenario({ prompt, steps: [Step.parse({ id: 'visible', kind: 'assert', target: 'web', check: 'element-visible', intent: { ...committedIntent(SUBMIT), sourceSpan, quote: { text: 'submit', sourceSpan } } })], grounding: {} });
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage1', stepId: 'visible', outcome: 'not-eligible', reason: 'no-confirms' }]));
  });

  it('TEST-H3 clears the confirmed click entry before replaying a failed url-matches assert', async () => {
    let launch = 0;
    const scenario = await createScenario({
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'url-check', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard', confirms: ['click-submit'] }),
      ],
      grounding: { 'click-submit': groundingEntry(SUBMIT, FINGERPRINT) },
      sessionEntries: liveEntries(SUBMIT),
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => {
        const entries = liveEntries(SUBMIT);
        return createFakeBrowserSession(entries, {
          baseUrl: TARGETS.web.baseUrl, currentUrl: TARGETS.web.baseUrl, snapshot: healSnapshot(entries),
          assertOutcome: launch++ >= 2 ? { passed: true } : { passed: false, message: 'Dashboard is absent.' },
        });
      })),
    });
    let resolvedReplays = 0;
    replayRunObserver.beforeRun = async (_deps, storage, options) => {
      if (options.resolve && ++resolvedReplays === 2) {
        const grounding = GroundingDocument.parse(JSON.parse(await storage.readText(GROUNDING)));
        expect(grounding.entries['click-submit']).toBeUndefined();
      }
    };
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage1', stepId: 'url-check', outcome: 'accepted' }]));
    expect(result.outcome.results[0]?.steps).toContainEqual(expect.objectContaining({ id: 'url-check', status: 'passed' }));
  });

  it('TEST-H5 rejects a Stage 2 replacement that changes confirms', async () => {
    const scenario = await createScenario({
      steps: [CONFIRMED_SUBMIT_STEPS[0]!, Step.parse({ id: 'repair-me', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard', confirms: ['click-submit'] })],
      grounding: { 'click-submit': groundingEntry(SUBMIT, FINGERPRINT) },
      sessionEntries: liveEntries(SUBMIT),
      assertOutcome: { passed: false, message: 'Dashboard is absent.' },
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: { steps: [{ id: 'repair-me', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard' }], ambiguities: [] }, raw: '{}' } }),
    });
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage2', stepId: 'repair-me', outcome: 'rejected', reason: 'obligation-mismatch' }]));
  });

  it.each([
    ['one click', ['click-submit'], ['visit', 'click-submit']],
    ['two clicks in reverse provider order', ['click-submit', 'click-after'], ['click-after', 'visit', 'click-submit']],
  ] as const)('TEST-A8 accepts Stage 2 confirms with %s and retains original action order', async (_name, originalConfirms, confirms) => {
    const secondClick = Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) });
    let launch = 0;
    const scenario = await createScenario({
      steps: [
        CONFIRMED_SUBMIT_STEPS[0]!,
        ...(originalConfirms.length === 2 ? [secondClick] : []),
        Step.parse({ id: 'repair-me', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard', confirms: [...originalConfirms] }),
        Step.parse({ id: 'visit', kind: 'action', target: 'web', action: 'navigate', url: 'https://example.test' }),
      ],
      grounding: { 'click-submit': groundingEntry(SUBMIT, FINGERPRINT), ...(originalConfirms.length === 2 ? { 'click-after': groundingEntry(AFTER_SUBMIT, FINGERPRINT) } : {}) },
      sessionEntries: liveEntries(SUBMIT, AFTER_SUBMIT),
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => {
        const entries = liveEntries(SUBMIT, AFTER_SUBMIT);
        return createFakeBrowserSession(entries, {
          baseUrl: TARGETS.web.baseUrl, currentUrl: TARGETS.web.baseUrl, snapshot: healSnapshot(entries),
          assertOutcome: launch++ >= 3 ? { passed: true } : { passed: false, message: 'Dashboard is absent.' },
        });
      })),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: { steps: [{ id: 'repair-me', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard', confirms: [...confirms] }], ambiguities: [] }, raw: '{}' } }),
    });
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([
      { stage: 'stage2', stepId: 'repair-me', outcome: 'accepted' },
    ]));
    await expect(result.commits.get(OPTIONS.files[0]!)?.commit()).resolves.toEqual({ outcome: 'committed' });
    const accepted = PlanDocument.parse(JSON.parse(await scenario.storage.readText(PLAN)));
    expect(accepted.steps.find((step) => step.id === 'repair-me')).toHaveProperty('confirms', originalConfirms);
  });

  it('TEST-A9 maps a surviving unknown Stage 2 confirms reference to obligation-mismatch', async () => {
    const scenario = await createScenario({
      steps: [CONFIRMED_SUBMIT_STEPS[0]!, Step.parse({ id: 'repair-me', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard', confirms: ['click-submit'] })],
      grounding: { 'click-submit': groundingEntry(SUBMIT, FINGERPRINT) },
      sessionEntries: liveEntries(SUBMIT),
      assertOutcome: { passed: false, message: 'Dashboard is absent.' },
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: { steps: [{ id: 'repair-me', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard', confirms: ['click-submit', 'unknown-action'] }], ambiguities: [] }, raw: '{}' } }),
    });
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([
      { stage: 'stage2', stepId: 'repair-me', outcome: 'rejected', reason: 'obligation-mismatch' },
    ]));
  });

  it('TEST-A8 rejects a new known click confirmation as obligation-mismatch', async () => {
    const secondClick = Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) });
    const scenario = await createScenario({
      steps: [CONFIRMED_SUBMIT_STEPS[0]!, secondClick,
        Step.parse({ id: 'repair-me', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard', confirms: ['click-submit'] })],
      grounding: { 'click-submit': groundingEntry(SUBMIT, FINGERPRINT), 'click-after': groundingEntry(AFTER_SUBMIT, FINGERPRINT) },
      sessionEntries: liveEntries(SUBMIT, AFTER_SUBMIT),
      assertOutcome: { passed: false, message: 'Dashboard is absent.' },
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: { steps: [{ id: 'repair-me', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard', confirms: ['click-submit', 'click-after'] }], ambiguities: [] }, raw: '{}' } }),
    });
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([
      { stage: 'stage2', stepId: 'repair-me', outcome: 'rejected', reason: 'obligation-mismatch' },
    ]));
  });

  it('TEST-H5 rejects invalid replacement intent with intent-invalid', async () => {
    const scenario = await createScenario({
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: { ...generatedIntent(REPAIRED_SUBMIT), citation: 'not in prompt' } }], ambiguities: [] }, raw: '{}' }) }),
    });
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage2', stepId: 'click-submit', outcome: 'rejected', reason: 'intent-invalid' }]));
  });

  it.each(['frontier-out-of-range', 'mode-none', 'trace-current', 'no-confirming-step', 'no-confirms'] as const)('TEST-H4 requires not-eligible reason %s in the report schema', (reason) => {
    const entry = { stage: 'stage1', stepId: 'repair-me', outcome: 'not-eligible', reason };
    expect(RepairTraceEntry.parse(entry)).toEqual(entry);
    expect(RepairTraceEntry.safeParse({ stage: 'stage1', stepId: 'repair-me', outcome: 'not-eligible' }).success).toBe(false);
  });

  it.each(['accepted', 'no-advance'] as const)('TEST-H4 forbids reason on %s', (outcome) => {
    expect(RepairTraceEntry.parse({ stage: 'stage1', stepId: 'repair-me', outcome })).toEqual({ stage: 'stage1', stepId: 'repair-me', outcome });
    expect(RepairTraceEntry.safeParse({ stage: 'stage1', stepId: 'repair-me', outcome, reason: 'mode-none' }).success).toBe(false);
  });

  it('TEST-1 rejects a plan made with the old producer fingerprints', async () => {
    const scenario = await createScenario();
    const plan = scenario.plan;
    const inputsDigest = computeInputsDigest({
      normalizedTestMd: normalizeTestMd(PROMPT),
      schemaVersion: plan.schemaVersion,
      generatorPromptTemplateFingerprint: '90af9b1b05b4b37057cdf8b2c52e24998474bc79c6c402482f7d137248f8e535',
      planProducerBundleFingerprint: '2813562340845d7d78a8c46b0417ed2fac4571f88d2b270c388983c77af15020',
      targetDefinitions: plan.targets,
    });
    await scenario.storage.writeText(PLAN, toCanonicalArtifactText({ ...plan, source: { inputsDigest } } as JsonValueT));
    const result = await heal(scenario.deps, OPTIONS);
    const error = result.outcome.errors[0]?.error;
    expect(error && reportError(error, { scope: 'case', caseId: OPTIONS.files[0]! }).code).toBe('STALE_PLAN');
  });

  it('TEST-H6 rejects a v4 plan as stale before replay', async () => {
    const scenario = await createScenario();
    const oldPlan = { ...scenario.plan, schemaVersion: 4 };
    await scenario.storage.writeText(PLAN, toCanonicalArtifactText(oldPlan as JsonValueT));
    const result = await heal(scenario.deps, OPTIONS);
    expect(result.outcome.errors[0]?.error).toBeInstanceOf(StaleIrError);
    expect(scenario.sessionFactory).not.toHaveBeenCalled();
  });

  it('TEST-H6 asks Stage 3 generation to write a v5 plan', async () => {
    const scenario = await createScenario({ steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })], grounding: {} });
    generateRunObserver.afterGenerate = async () => {
      const plan = PlanDocument.parse(JSON.parse(await scenario.storage.readText(PLAN)));
      expect(plan.schemaVersion).toBe(PLAN_SCHEMA_VERSION);
    };
    await heal(scenario.deps, OPTIONS);
    expect(generateRunObserver.options).toBeDefined();
  });
});

describe('heal repairTrace contract (SPEC-9 and SPEC-10)', () => {
  it('keeps every measured HealCaseOutcome field except durationMs mode-independent across fresh dry-run and apply fixtures', async () => {
    const buildFixture = () => ({
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], ...liveEntries(REPAIRED_SUBMIT)]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' } }),
    });
    const dryRunScenario = await createScenario(buildFixture());
    const applyScenario = await createScenario(buildFixture());

    const [dryRun, apply] = await Promise.all([
      heal(dryRunScenario.deps, { ...OPTIONS, dryRun: true }),
      heal(applyScenario.deps, { ...OPTIONS, dryRun: false, yes: true }),
    ]);
    const withoutDuration = ({ durationMs: _durationMs, ...result }: typeof dryRun.outcome.results[number]) => result;

    const dryRunTrace = dryRun.outcome.results[0]?.repairTrace;
    expect(dryRunTrace).toBeDefined();
    expect(dryRunTrace!.length).toBeGreaterThan(0);
    expect(dryRun.outcome.results.map(withoutDuration)).toEqual(apply.outcome.results.map(withoutDuration));
  });

  it.each([
    ['accepted', async () => {
      let replay = 0;
      return createScenario({
        steps: CONFIRMED_SUBMIT_STEPS,
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => {
          const entries = replay++ === 2 ? liveEntries(SUBMIT) : new Map();
          return createFakeBrowserSession(entries, {
            baseUrl: TARGETS.web.baseUrl,
            currentUrl: TARGETS.web.baseUrl,
            snapshot: healSnapshot(entries),
          });
        })),
      });
    }, { stage: 'stage1', stepId: 'click-submit', outcome: 'accepted' }],
    ['no-advance', async () => createScenario({ steps: CONFIRMED_SUBMIT_STEPS }), { stage: 'stage1', stepId: 'click-submit', outcome: 'no-advance' }],
    ['not-eligible', async () => createScenario({ steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })], grounding: {} }), { stage: 'stage1', stepId: 'repair-me', outcome: 'not-eligible', reason: 'mode-none' }],
  ] as const)('records Stage 1 %s from its return-site outcome', async (_outcome, create, entry) => {
    const scenario = await create();
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([entry]));
  });

  it.each([
    ['provider-error', async () => createScenario({ steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })], grounding: {} }), (scenario: HealScenario) => ({ ...scenario.deps, resolveAiExecutor: vi.fn(async () => { throw new AiExecutorUnavailableError('Unavailable.'); }) })],
    ['response-shape', async () => createScenario({ steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })], grounding: {}, aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: { steps: [], ambiguities: [] }, raw: '{}' }) }) }), (scenario: HealScenario) => scenario.deps],
    ['id-mismatch', async () => createScenario({ steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })], grounding: {}, aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/healed' }], ambiguities: [] }, raw: '{}' }) }) }), (scenario: HealScenario) => scenario.deps],
    ['secret-name-invalid', async () => createScenario({ steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(SUBMIT), secretRef: '{{secrets.password}}' })], grounding: {}, aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: { steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'fill-secret', intent: generatedIntent(PASSWORD), secret: { allowedName: 'not_projected' } }], ambiguities: [] }, raw: '{}' }) }) }), (scenario: HealScenario) => scenario.deps],
    ['coverage-invalid', async () => createScenario({ prompt: PROMPT, steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })], grounding: {}, aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: { steps: [{ id: 'repair-me', kind: 'ai', target: 'web', instruction: 'Reach the dashboard.', instructionCoverage: [{ id: 'dashboard', kind: 'success', startAnchor: 'L3', startColumn: 1, endAnchor: 'L3', endColumn: 2, [GENERATED_INSTRUCTION_TEXT_FIELD]: 'not present in the prompt' }], verificationIntent: [{ criterionId: 'dashboard', assertion: { type: 'assert', check: 'text-visible', text: 'Dashboard' } }] }], ambiguities: [] }, raw: '{}' }) }) }), (scenario: HealScenario) => scenario.deps],
    ['obligation-mismatch', async () => createScenario({ steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })], grounding: {}, aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: { steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' }) }) }), (scenario: HealScenario) => scenario.deps],
    ['literal-secret', async () => createScenario({ steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })], grounding: {}, aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: { steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'sk-abcdefghijklmnopqrstuvwxyz0123456789' }], ambiguities: [] }, raw: '{}' }) }) }), (scenario: HealScenario) => scenario.deps],
    ['no-advance', async () => createScenario({ steps: [Step.parse({ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })], grounding: {}, aiExecutor: createFakeAiExecutor({ execute: async () => ({ data: { steps: [{ id: 'repair-me', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }], ambiguities: [] }, raw: '{}' }) }) }), (scenario: HealScenario) => scenario.deps],
  ] satisfies readonly [StageTwoRejectionReason, () => Promise<HealScenario>, (scenario: HealScenario) => HealDeps][])('records rejected Stage 2 reason %s', async (reason, create, depsFor) => {
    const scenario = await create();
    const result = await heal(depsFor(scenario), OPTIONS);

    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage2', stepId: 'repair-me', outcome: 'rejected', reason }]));
  });

  it('does not reject a readable-slug step id as Stage 2 literal-secret', async () => {
    const stepId = 'verify-uploaded-xlsx-backup-json-download-works';
    const scenario = await createScenario({
      steps: [Step.parse({ id: stepId, kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async () => ({
        data: { steps: [{ id: stepId, kind: 'action', target: 'web', action: 'navigate', url: '/dashboard' }], ambiguities: [] },
        raw: '{}',
      }) }),
    });

    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([
      { stage: 'stage2', stepId: 'verify-uploaded-xlsx-backup-json-download-works', outcome: 'accepted' },
    ]));
    expect(result.outcome.results[0]?.repairTrace).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'stage2', outcome: 'rejected', reason: 'literal-secret' }),
    ]));
  });

  it('still rejects a credential-prefixed value as Stage 2 literal-secret for a readable-slug step id', async () => {
    const stepId = 'verify-uploaded-xlsx-backup-json-download-works';
    const scenario = await createScenario({
      steps: [Step.parse({ id: stepId, kind: 'action', target: 'web', action: 'navigate', url: 'http://[' })],
      grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async () => ({
        data: { steps: [{ id: stepId, kind: 'action', target: 'web', action: 'navigate', url: 'sk-abcdefghijklmnopqrstuvwxyz0123456789' }], ambiguities: [] },
        raw: '{}',
      }) }),
    });
    const planBefore = await scenario.storage.readBinary(PLAN);

    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'stage2', stepId, outcome: 'rejected', reason: 'literal-secret' }),
    ]));
    expect(await scenario.storage.readBinary(PLAN)).toEqual(planBefore);
  });

  it('records an accepted Stage 2 repair before proceeding', async () => {
    const scenario = await createScenario({
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], ...liveEntries(REPAIRED_SUBMIT)]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => isElementBindingProposalRequest(request)
        ? elementBindingProposal(request)
        : { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' } }),
    });
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage2', stepId: 'click-submit', outcome: 'accepted' }]));
  });

  it('records Stage 3 accepted, not-passing, failed with and without a code, and secret-set-rejected outcomes', async () => {
    const accepted = await createScenario({
      steps: [
        Step.parse({ id: 'broken', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }),
        Step.parse({ id: 'still-broken', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
      ],
      grounding: {},
      sessionEntries: new Map([
        [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
        ...liveEntries(REPAIRED_SUBMIT),
      ]),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => ({ data: isElementBindingProposalRequest(request)
        ? elementBindingProposal(request).data
        : stage2Frontier(request) === undefined
          ? { steps: [{ id: 'regenerated-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }
          : { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/ignored' }], ambiguities: [] }, raw: '{}' }) }),
    });
    const failedWithoutCode = await createScenario({ grounding: {} });
    const failedWithCode = await createScenario({ grounding: {} });
    const secretSetRejected = await createScenario({
      steps: [Step.parse({ id: 'broken', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }), Step.parse({ id: 'retained', kind: 'action', target: 'web', action: 'fill-secret', intent: committedIntent(PASSWORD), secretRef: '{{secrets.password}}' })], grounding: {},
      aiExecutor: createFakeAiExecutor({ execute: async (request) => ({ data: stage2Frontier(request) === undefined
        ? { steps: [{ id: 'candidate', kind: 'action', target: 'web', action: 'fill-secret', intent: generatedIntent(PASSWORD), secret: { allowedName: 'other' } }], ambiguities: [] }
        : { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'navigate', url: '/ignored' }], ambiguities: [] }, raw: '{}' }) }),
    });
    generateRunObserver.afterGenerate = (outcome) => { (outcome as unknown as { results: Array<{ status: string; error?: Error }> }).results[0] = { status: 'failed' }; };
    const withoutCodeResult = await heal(failedWithoutCode.deps, OPTIONS);
    generateRunObserver.afterGenerate = (outcome) => { (outcome as unknown as { results: Array<{ status: string; error?: Error }> }).results[0] = { status: 'failed', error: new AiExecutorUnavailableError('offline') }; };
    const withCodeResult = await heal(failedWithCode.deps, OPTIONS);
    generateRunObserver.afterGenerate = undefined;
    const [acceptedResult, secretSetRejectedResult] = await Promise.all([heal(accepted.deps, OPTIONS), heal({ ...secretSetRejected.deps, config: { ...secretSetRejected.deps.config, secrets: { allow: ['other', 'password'] } } }, OPTIONS)]);
    const withoutCode = withoutCodeResult.outcome.results[0]?.repairTrace?.find((entry) => entry.stage === 'stage3' && entry.outcome === 'failed');
    const withCode = withCodeResult.outcome.results[0]?.repairTrace?.find((entry) => entry.stage === 'stage3' && entry.outcome === 'failed');

    expect(withCode).toEqual({ stage: 'stage3', outcome: 'failed', code: 'AI_EXECUTOR_UNAVAILABLE' });
    expect(acceptedResult.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage3', outcome: 'accepted' }]));
    expect(withoutCode).toEqual({ stage: 'stage3', outcome: 'failed' });
    expect(secretSetRejectedResult.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage3', outcome: 'secret-set-rejected' }]));
  });

  it('records a Stage 3 not-passing replay index, including the -1 boundary', async () => {
    const scenario = await createScenario({
      grounding: {},
      sessionEntries: liveEntries(REPAIRED_SUBMIT),
      aiExecutor: createFakeAiExecutor({ execute: async (request) => ({
        data: stage2Frontier(request) === undefined
          ? { steps: [{ id: 'regenerated-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }
          : { steps: [{ id: 'wrong-id', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] },
        raw: '{}',
      }) }),
    });
    replayRunObserver.afterRun = (_deps, _storage, options, outcome) => {
      if (options.resolve === true && outcome.results[0] !== undefined) {
        (outcome.results[0] as { result: { steps: Array<{ status: string }> } }).result.steps.splice(0);
      }
    };
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]?.repairTrace).toEqual(expect.arrayContaining([{ stage: 'stage3', outcome: 'not-passing', firstFailureIndex: -1 }]));
  });

  it('uses an empty trace for no-changes-needed and deadline admission denial', async () => {
    const noChanges = await createScenario({ sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: true, currentFingerprint: FINGERPRINT }]]) });
    const denied = await createScenario();
    const [noChangesResult, deniedResult] = await Promise.all([
      heal(noChanges.deps, OPTIONS),
      heal({ ...denied.deps, clock: { now: () => new Date(), monotonicMs: vi.fn().mockReturnValueOnce(0).mockReturnValue(2), sleep: async () => undefined }, config: { ...withSingleVerification(denied.deps.config), heal: { caseTimeoutMs: 1 } } }, OPTIONS),
    ]);

    expect(noChangesResult.outcome.results[0]?.repairTrace).toEqual([]);
    expect(deniedResult.outcome.results[0]).toMatchObject({ stopReason: 'deadline' });
    expect(deniedResult.outcome.results[0]?.repairTrace).toEqual([]);
  });

  it('interrupts after the first completed repair without attempting the second frontier', async () => {
    const controller = new AbortController();
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => isElementBindingProposalRequest(request)
      ? elementBindingProposal(request)
      : { data: { steps: stage2Frontier(request)?.index === 0
        ? [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }]
        : [{ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_AFTER_SUBMIT) }], ambiguities: [] }, raw: '{}' });
    const scenario = await createScenario({
      signal: controller.signal,
      steps: [
        Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
        Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) }),
        Step.parse({ id: 'confirm-after', kind: 'assert', target: 'web', check: 'text-visible', text: 'Dashboard', confirms: ['click-after'] }),
      ],
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], ...liveEntries(REPAIRED_SUBMIT, REPAIRED_AFTER_SUBMIT)]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    let resolvedReplays = 0;
    replayRunObserver.afterRun = (_deps, _storage, options) => {
      if (options.resolve !== true) return;
      resolvedReplays += 1;
      if (resolvedReplays === 3) controller.abort();
    };

    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome).toMatchObject({ interrupted: true, results: [], skipped: [{ file: OPTIONS.files[0] }] });
    expect(execute.mock.calls.filter(([request]) => stage2Frontier(request)?.index === 0)).toHaveLength(1);
    expect(execute.mock.calls.filter(([request]) => stage2Frontier(request)?.index === 1)).toHaveLength(0);
  });

  it('omits only the attempt-limit-denied Stage 2 entry while retaining non-chargeable and Stage 3 entries', async () => {
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => {
      if (isElementBindingProposalRequest(request)) return elementBindingProposal(request);
      if (stage2Frontier(request)?.index === 0) return { data: { steps: [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }], ambiguities: [] }, raw: '{}' };
      throw new Error('Stage 3 remains unresolved.');
    });
    const candidateEntries = new Map([
      [elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
      [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }],
      ...liveEntries(REPAIRED_SUBMIT),
    ]);
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }), Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) })],
      sessionEntries: candidateEntries,
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    replayRunObserver.beforeRun = async (_deps, storage, options) => {
      if (options.resolve !== true) return;
      const plan = PlanDocument.parse(JSON.parse(await storage.readText(PLAN)));
      const repaired = plan.steps[0];
      if (repaired?.kind !== 'action' || repaired.action !== 'click' || repaired.intent.description !== REPAIRED_SUBMIT.name) return;
      await storage.writeText(GROUNDING, toCanonicalArtifactText({
        schemaVersion: GROUNDING_SCHEMA_VERSION,
        planDigest: computePlanDigest(plan),
        entries: { 'click-submit': groundingEntry(REPAIRED_SUBMIT, freshFingerprint(candidateEntries, REPAIRED_SUBMIT)) },
      } as JsonValueT));
    };

    const result = await heal({ ...scenario.deps, config: { ...scenario.deps.config, heal: { caseTimeoutMs: 300_000, maxStepRepairs: 3 } } }, OPTIONS);

    expect(result.outcome.results[0]).toMatchObject({ stopReason: 'attempt-limit' });
    expect(result.outcome.results[0]?.repairTrace).toEqual([
      { stage: 'stage1', stepId: 'click-submit', outcome: 'not-eligible', reason: 'no-confirming-step' },
      { stage: 'stage2', stepId: 'click-submit', outcome: 'accepted' },
      { stage: 'stage1', stepId: 'click-after', outcome: 'not-eligible', reason: 'no-confirming-step' },
      { stage: 'stage3', outcome: 'failed', code: 'AI_EXECUTOR_UNAVAILABLE' },
    ]);
  });

  it('preserves repair trace emission order across multiple frontiers', async () => {
    const execute = vi.fn(async (request: { readonly prompt: string; readonly context?: unknown }) => isElementBindingProposalRequest(request)
      ? elementBindingProposal(request)
      : { data: { steps: stage2Frontier(request)?.index === 0
        ? [{ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_SUBMIT) }]
        : [{ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: generatedIntent(REPAIRED_AFTER_SUBMIT) }], ambiguities: [] }, raw: '{}' });
    const scenario = await createScenario({
      steps: [Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }), Step.parse({ id: 'click-after', kind: 'action', target: 'web', action: 'click', intent: committedIntent(AFTER_SUBMIT) })],
      sessionEntries: new Map([[elementRefKey(SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], [elementRefKey(AFTER_SUBMIT), { exists: false, currentFingerprint: FINGERPRINT }], ...liveEntries(REPAIRED_SUBMIT, REPAIRED_AFTER_SUBMIT)]),
      aiExecutor: createFakeAiExecutor({ execute }),
    });
    const result = await heal(scenario.deps, OPTIONS);

    expect(result.outcome.results[0]?.repairTrace).toEqual([
      { stage: 'stage1', stepId: 'click-submit', outcome: 'not-eligible', reason: 'no-confirming-step' },
      { stage: 'stage2', stepId: 'click-submit', outcome: 'accepted' },
      { stage: 'stage1', stepId: 'click-after', outcome: 'not-eligible', reason: 'no-confirming-step' },
      { stage: 'stage2', stepId: 'click-after', outcome: 'accepted' },
    ]);
  });
});
