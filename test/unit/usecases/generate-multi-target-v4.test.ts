import { describe, expect, it, vi } from 'vitest';
import { createCallIdAllocator } from '#core/ai/call-id-allocator.js';
import { UnexpectedCrashError } from '#core/errors/unexpected-crash-error.js';
import { TargetUnresolvedError } from '#core/errors/target-unresolved-error.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { PromptAmbiguousError } from '#core/errors/prompt-ambiguous-error.js';
import { deriveCurrentPlanInputProvenance } from '#core/ai/plan-input-provenance.js';
import { normalizeTestMd } from '#core/ir/normalize.js';
import { createLayoutResolver } from '#core/layout/resolve.js';
import type { AiExecuteRequest } from '#ports/ai.js';
import { generate, type GenerateDeps, type GenerateOptions } from '#usecases/generate.js';
import { createFakeAiExecutor } from '../../doubles/fake-ai-executor.js';
import { createInMemoryStorage } from '../../doubles/create-in-memory-storage.js';
import { createRecordingEventSink } from '../../doubles/create-recording-event-sink.js';

const prompt = '# Visit B\n\nOpen the dashboard.\n';
const file = '/workspace/tests/dashboard.test.md';
const targetA = { baseUrl: 'https://a.example.test', executor: { kind: 'playwright', browser: 'chromium' } as const, surface: 'web' as const, description: 'Admin app', healReplayIsolation: 'stateful' as const, resolveTimeoutMs: 5000 };
const targetB = { baseUrl: 'https://b.example.test', executor: { kind: 'playwright', browser: 'chromium' } as const, surface: 'web' as const, healReplayIsolation: 'stateful' as const, resolveTimeoutMs: 5000 };
const stepB = { id: 'visit-b', kind: 'action', action: 'navigate', target: 'B', url: 'https://b.example.test/dashboard' };
const options: GenerateOptions = { files: [file], force: false, maxAttempts: 1, dryRun: false, allowEmpty: false, list: false };

async function scenario(response: unknown) {
  const storage = createInMemoryStorage();
  const layout = createLayoutResolver({ testDir: '/workspace/tests', runsDir: '/workspace/tests/.runs' });
  await storage.writeText(file, prompt);
  const execute = vi.fn(async (_request: AiExecuteRequest<unknown>) => ({ data: response, raw: JSON.stringify(response) }));
  const deps: GenerateDeps = {
    storage,
    layout,
    resolveAiExecutor: async () => createFakeAiExecutor({ execute }),
    events: createRecordingEventSink().sink,
    clock: { now: () => new Date(0), monotonicMs: () => 0, sleep: async () => {} },
    allocateCallId: createCallIdAllocator(),
    discoverTestFiles: async () => [file],
    config: {
      testDir: '/workspace/tests', testMatch: ['**/*.test.md'], testIgnore: [],
      targets: { A: targetA, B: targetB }, defaultTarget: 'A',
      ai: { provider: 'codex', timeoutMs: 1000, maxGenerateAttempts: 1 },
    },
  };
  return { storage, layout, execute, deps };
}

describe('TEST-10: v4 generation Target selection and Plan projection', () => {
  it('sends both Target descriptions and the separate default, then writes only the referenced Target and its digest', async () => {
    const { storage, layout, execute, deps } = await scenario({ steps: [stepB], ambiguities: [] });
    const outcome = await generate(deps, options);
    expect(outcome.results).toMatchObject([{ status: 'generated' }]);
    const request = execute.mock.calls[0]?.[0];
    const context = request?.context as Record<string, unknown>;
    expect(context.targets).toEqual({
      A: { surface: 'web', baseUrl: targetA.baseUrl, description: targetA.description },
      B: { surface: 'web', baseUrl: targetB.baseUrl },
    });
    expect(context.defaultTarget).toBe('A');
    expect(JSON.stringify(context.targets)).not.toContain('browser');
    const plan = JSON.parse(await storage.readText(layout.planPathFor(file))) as { targets: unknown; source: { inputsDigest: string } };
    const referenced = { B: { surface: 'web' as const, baseUrl: targetB.baseUrl } };
    expect(plan.targets).toEqual(referenced);
    expect(plan.source.inputsDigest).toBe(deriveCurrentPlanInputProvenance({
      normalizedTestMd: normalizeTestMd(prompt), targetDefinitions: referenced,
    }).inputsDigest);
  });

  it('restricts --target B, instructs assignment on every step, and accepts an explicitly targeted response without ambiguity', async () => {
    const { storage, layout, execute, deps } = await scenario({ steps: [stepB], ambiguities: [] });
    const outcome = await generate(deps, { ...options, target: 'B' });
    expect(outcome.results).toMatchObject([{ status: 'generated', ambiguities: [] }]);
    const request = execute.mock.calls[0]?.[0];
    const context = request?.context as Record<string, unknown>;
    expect(context.targets).toEqual({ B: { surface: 'web', baseUrl: targetB.baseUrl } });
    expect(context).not.toHaveProperty('defaultTarget');
    expect(request?.prompt).toMatch(/every step[\s\S]*target[\s\S]*B|target[\s\S]*B[\s\S]*every step/i);
    expect(JSON.parse(await storage.readText(layout.planPathFor(file)))).toMatchObject({ targets: { B: { surface: 'web' } }, steps: [stepB] });
  });

  it.each([
    ['missing target with one allowed Target', { id: 'visit-b', kind: 'action', action: 'navigate', url: stepB.url }],
    ['target outside the allowed set', { ...stepB, target: 'A' }],
  ])('rejects %s as ai-response-invalid without writing a Plan', async (_name, step) => {
    const { storage, layout, deps } = await scenario({ steps: [step], ambiguities: [] });
    const outcome = await generate(deps, { ...options, target: 'B' });
    expect(outcome.results).toMatchObject([{ status: 'failed', error: { kind: 'ai-response-invalid', exitCode: 3 } }]);
    expect(await storage.exists(layout.planPathFor(file))).toBe(false);
  });
});

describe('TEST-11: unresolved generation Target ambiguities', () => {
  it('fails without writing a Plan for unresolved Target ambiguities', async () => {
    const { storage, layout, deps } = await scenario({ steps: [stepB], ambiguities: ['Target for visit-b is unclear'] });
    const outcome = await generate(deps, options);
    expect(outcome.results).toMatchObject([{ status: 'failed', error: { message: 'The generated plan has unresolved target ambiguities.', kind: 'prompt-ambiguous', details: { ambiguities: 1 } } }]);
    expect(await storage.exists(layout.planPathFor(file))).toBe(false);
  });

  it('preserves existing Plan bytes when ambiguities prevent replacement', async () => {
    const { storage, layout, deps } = await scenario({ steps: [stepB], ambiguities: ['Target for visit-b is unclear'] });
    const planPath = layout.planPathFor(file);
    const previousBytes = 'existing plan bytes\n';
    await storage.writeText(planPath, previousBytes);
    const outcome = await generate(deps, { ...options, force: true });
    expect(outcome.results).toMatchObject([{ status: 'failed', error: { message: 'The generated plan has unresolved target ambiguities.', kind: 'prompt-ambiguous', details: { ambiguities: 1 } } }]);
    expect(await storage.readText(planPath)).toBe(previousBytes);
  });

  it('reports schema invalidity before ambiguities', async () => {
    const { storage, layout, deps } = await scenario({ steps: [{ ...stepB, target: undefined }], ambiguities: ['Target for visit-b is unclear'] });
    const outcome = await generate(deps, { ...options, target: 'B' });
    expect(outcome.results).toMatchObject([{ status: 'failed', error: { kind: 'ai-response-invalid', exitCode: 3 } }]);
    expect(await storage.exists(layout.planPathFor(file))).toBe(false);
  });
});

const targetC = { ...targetB, baseUrl: 'https://c.example.test' };
const validResponse = { steps: [stepB], ambiguities: [] };
const requestContext = (request: AiExecuteRequest<unknown>) => request.context as Record<string, unknown>;
// Provider-visible JSON must match even when local schema validators have distinct identities.
const providerRequest = (request: AiExecuteRequest<unknown>) => JSON.parse(JSON.stringify(request));
const retryableResponse = { steps: [{ ...stepB, target: undefined }], ambiguities: [] };

describe('TEST-HT-1: unrestricted generation compatibility', () => {
  it('preserves configured targets and default on the initial attempt and retry', async () => {
    const { deps, execute } = await scenario(validResponse);
    execute.mockResolvedValueOnce({ data: retryableResponse, raw: '{}' });
    const outcome = await generate(deps, { ...options, maxAttempts: 2 });
    expect(outcome.results).toMatchObject([{ status: 'generated' }]);
    expect(execute).toHaveBeenCalledTimes(2);
    for (const [request] of execute.mock.calls) {
      expect(Object.keys(requestContext(request).targets as object)).toEqual(['A', 'B']);
      expect(requestContext(request).defaultTarget).toBe('A');
    }
    expect(requestContext(execute.mock.calls[1]![0]).previousAttempts).toHaveLength(1);
  });
});

describe('TEST-HT-2: invalid allowed target sets fail before work', () => {
  describe.each(['discovery', 'explicit files', 'list', 'empty discovery'] as const)('%s', (phase) => {
    it.each([{ allowedTargets: [] }, { allowedTargets: ['A', 'A'] }, { allowedTargets: ['A', 'Z'] }])('rejects $allowedTargets without side effects', async ({ allowedTargets }) => {
      const { deps, execute, storage } = await scenario(validResponse);
      const discover = vi.fn(async () => {
        if (phase === 'discovery') throw new Error('Discovery must not run');
        return [];
      });
      const read = vi.spyOn(storage, 'readText').mockRejectedValue(new Error('Prompt read must not run'));
      const write = vi.spyOn(storage, 'writeText');
      const binaryWrite = vi.spyOn(storage, 'writeBinary');
      const update = vi.spyOn(storage, 'updateTextExclusive');
      const invocation = generate({ ...deps, discoverTestFiles: discover }, {
        ...options, allowedTargets,
        files: phase === 'explicit files' || phase === 'list' ? [file] : [],
        list: phase === 'list',
      });
      await expect(invocation).rejects.toBeInstanceOf(UnexpectedCrashError);
      await expect(invocation).rejects.toMatchObject({
        message: 'allowedTargets must be a non-empty list of distinct configured target names.',
        details: undefined,
      });
      expect(discover).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(binaryWrite).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });
  });
});

describe('TEST-HT-3: explicit targets respect the allowed set after normal resolution', () => {
  it('fails a configured target outside the set before AI dispatch', async () => {
    const { deps, execute } = await scenario(validResponse);
    const outcome = await generate(deps, { ...options, target: 'A', allowedTargets: ['B'] });
    expect(outcome.results).toMatchObject([{ status: 'failed', error: {
      message: 'The requested target is outside the allowed target set.', details: { target: 'A' },
    } }]);
    expect(outcome.results[0]?.error).toBeInstanceOf(TargetUnresolvedError);
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps list handling ahead of explicit target membership', async () => {
    const { deps, execute } = await scenario(validResponse);
    const outcome = await generate(deps, { ...options, target: 'A', allowedTargets: ['B'], list: true });
    expect(outcome.results).toMatchObject([{ status: 'listed' }]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('preserves the existing unknown-target error', async () => {
    const baseline = await scenario(validResponse);
    const restricted = await scenario(validResponse);
    const expected = await generate(baseline.deps, { ...options, target: 'Z' });
    const actual = await generate(restricted.deps, { ...options, target: 'Z', allowedTargets: ['A'] });
    expect(actual.results[0]?.error).toBeInstanceOf(TargetUnresolvedError);
    expect(actual).toEqual(expected);
    expect(restricted.execute).not.toHaveBeenCalled();
  });

  it('preserves the request and result for an explicit target inside the set', async () => {
    const baseline = await scenario(validResponse);
    const restricted = await scenario(validResponse);
    const expected = await generate(baseline.deps, { ...options, target: 'B' });
    const actual = await generate(restricted.deps, { ...options, target: 'B', allowedTargets: ['A', 'B'] });
    expect(actual).toEqual(expected);
    expect(restricted.execute.mock.calls.map(([request]) => providerRequest(request))).toEqual(baseline.execute.mock.calls.map(([request]) => providerRequest(request)));
  });
});

describe('TEST-HT-4: allowed targets constrain generation and reuse', () => {
  it('uses configured order rather than caller order', async () => {
    const { deps, execute } = await scenario({ steps: [{ ...stepB, target: 'A' }], ambiguities: [] });
    await generate({ ...deps, config: { ...deps.config, targets: { A: targetA, B: targetB, C: targetC } } }, { ...options, allowedTargets: ['C', 'A'] });
    expect(Object.keys(requestContext(execute.mock.calls[0]![0]).targets as object)).toEqual(['A', 'C']);
  });

  it.each([{ allowedTargets: ['A', 'B', 'C'] }, { allowedTargets: ['C', 'B', 'A'] }])('preserves unrestricted requests for the full set $allowedTargets', async ({ allowedTargets }) => {
    const baseline = await scenario(validResponse);
    const restricted = await scenario(validResponse);
    const expanded = (deps: GenerateDeps): GenerateDeps => ({ ...deps, config: { ...deps.config, targets: { A: targetA, B: targetB, C: targetC } } });
    await generate(expanded(baseline.deps), options);
    await generate(expanded(restricted.deps), { ...options, allowedTargets });
    expect(restricted.execute.mock.calls.map(([request]) => providerRequest(request))).toEqual(baseline.execute.mock.calls.map(([request]) => providerRequest(request)));
  });

  it('rejects an unambiguous outside-target response without writing a plan', async () => {
    const { deps, storage, layout } = await scenario(validResponse);
    const write = vi.spyOn(storage, 'writeText');
    const outcome = await generate(deps, { ...options, allowedTargets: ['A'] });
    expect(outcome.results[0]?.error).toBeInstanceOf(AiResponseInvalidError);
    expect(outcome.results[0]?.error).toMatchObject({
      message: 'The AI provider response references a target outside the generation context.',
      details: { issues: [{ code: 'schema-mismatch', path: ['steps'] }] },
    });
    expect(write.mock.calls.filter(([path]) => path === layout.planPathFor(file))).toEqual([]);
    expect(await storage.exists(layout.planPathFor(file))).toBe(false);
  });

  it('classifies ambiguity before an outside-target step for a multi-target set', async () => {
    const { deps } = await scenario({ ...validResponse, ambiguities: ['The target is unclear'] });
    const outcome = await generate({ ...deps, config: { ...deps.config, targets: { A: targetA, B: targetB, C: targetC } } }, { ...options, allowedTargets: ['A', 'C'] });
    expect(outcome.results[0]?.error).toBeInstanceOf(PromptAmbiguousError);
  });

  it('regenerates a fresh existing plan that references an excluded target', async () => {
    const { deps, execute, storage, layout } = await scenario(validResponse);
    await generate(deps, options);
    expect(await storage.exists(layout.planPathFor(file))).toBe(true);
    execute.mockClear();
    execute.mockResolvedValue({ data: { steps: [{ ...stepB, target: 'A' }], ambiguities: [] }, raw: '{}' });
    const outcome = await generate(deps, { ...options, force: false, allowedTargets: ['A'] });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(outcome.results).toMatchObject([{ status: 'generated' }]);
  });

  it('accepts numeric-looking names with ordinary JavaScript key enumeration', async () => {
    const { deps, execute } = await scenario({ steps: [{ ...stepB, target: '10' }], ambiguities: [] });
    await generate({ ...deps, config: { ...deps.config, targets: { '10': targetA, '2': targetB, x: targetC }, defaultTarget: 'x' } }, { ...options, allowedTargets: ['10', '2'] });
    expect(new Set(Object.keys(requestContext(execute.mock.calls[0]![0]).targets as object))).toEqual(new Set(['10', '2']));
  });
});

describe('TEST-HT-5: instructions, defaults and ambiguity follow the effective set', () => {
  it.each([
    { allowedTargets: ['B'], defaultTarget: undefined, single: true },
    { allowedTargets: ['A'], defaultTarget: 'A', single: true },
    { allowedTargets: ['A', 'B'], defaultTarget: 'A', single: false },
    { allowedTargets: ['B', 'C'], defaultTarget: undefined, single: false },
  ])('preserves context and classification through retry for $allowedTargets', async ({ allowedTargets, defaultTarget, single }) => {
    const response = { steps: [{ ...stepB, target: allowedTargets[0] }], ambiguities: ['The target is unclear'] };
    const { deps, execute } = await scenario(response);
    execute.mockResolvedValueOnce({ data: retryableResponse, raw: '{}' });
    const outcome = await generate({ ...deps, config: { ...deps.config,
      targets: single ? { A: targetA, B: targetB } : { A: targetA, B: targetB, C: targetC },
    } }, { ...options, maxAttempts: 2, allowedTargets });
    expect(execute).toHaveBeenCalledTimes(2);
    for (const [request] of execute.mock.calls) {
      const context = requestContext(request);
      expect(Object.keys(context.targets as object)).toEqual(allowedTargets);
      if (defaultTarget === undefined) expect(context).not.toHaveProperty('defaultTarget');
      else expect(context.defaultTarget).toBe(defaultTarget);
      if (single) expect(request.prompt).toContain(`Assign target: ${allowedTargets[0]} to every step.`);
      else expect(request.prompt).toContain('Assign a target name to every step');
    }
    expect(requestContext(execute.mock.calls[1]![0]).previousAttempts).toHaveLength(1);
    expect(outcome.results[0]?.error).toBeInstanceOf(single ? AiResponseInvalidError : PromptAmbiguousError);
    if (single) expect(outcome.results[0]?.error).toMatchObject({ details: {
      issues: [{ code: 'schema-mismatch', path: ['ambiguities'] }],
    } });
  });
});
