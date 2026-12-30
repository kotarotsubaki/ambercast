import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DEFAULT_RAW_CONFIG } from '#config/defaults.js';
import type { ResolvedConfig } from '#core/config/schema.js';
import { promptTemplateFingerprint } from '#core/ai/prompt-envelope.js';
import * as planInputProvenance from '#core/ai/plan-input-provenance.js';
import { PromptPathInvalidError } from '#core/errors/prompt-path-invalid-error.js';
import { toCanonicalArtifactText } from '#core/ir/canonical-json.js';
import { computeInputsDigest, computeIntentDigest, computePlanDigest } from '#core/ir/digest.js';
import { planProducerBundleFingerprint } from '#core/ai/plan-producer-bundle.js';
import { normalizeTestMd } from '#core/ir/normalize.js';
import {
  type GroundingDocument,
  type JsonValueT,
  type PlanDocument,
  type TargetDefinition,
} from '#core/ir/schema.js';
import { createLayoutResolver } from '#core/layout/resolve.js';
import type { LayoutResolver } from '#core/layout/resolve.js';
import type { ReadStorageAdapter } from '#ports/storage.js';
import { check, type CheckDeps, type CheckOptions } from '#usecases/check.js';
import { BatchInterruptionTracker } from '#usecases/batch-interruption.js';
import { buildCheckReport } from '#usecases/check-report.js';
import { createInMemoryStorage } from '../../doubles/create-in-memory-storage.js';
import { run } from '#usecases/run.js';
import { buildRunReport } from '#usecases/run-report.js';
import { createScenario as createRunScenario, DEFAULT_OPTIONS as RUN_OPTIONS } from '../../support/run-scenario.js';
import { assertDiagnosable, assertZeroAiCalls } from '../../support/report-assertions.js';

const TEST_DIR = '/workspace/tests';
const RUNS_DIR = '/workspace/tests/.runs';
const PROMPT = '# Sign in\n\nWhen I submit valid credentials, I reach the dashboard.\n';
const TARGETS = { web: { surface: 'web', baseUrl: 'https://example.test' } } as const;
const RESOLVED_TARGETS = { web: { ...TARGETS.web, executor: { kind: 'playwright', browser: 'chromium' }, healReplayIsolation: 'stateful' as const, resolveTimeoutMs: 5000 } } as const;
const OPTIONS: CheckOptions = { files: [], allowEmpty: false, list: false };

it.each(['old fingerprints', 'fresh with a wrong reference'] as const)('TEST-1 checks a plan with %s', async (kind) => {
  const { storage, layout, deps } = createScenario();
  const file = `${TEST_DIR}/run-reference.test.md`;
  await storage.writeText(file, PROMPT);
  const plan = freshPlan();
  const fixture: PlanDocument = kind === 'old fingerprints'
    ? { ...plan, source: { inputsDigest: computeInputsDigest({
      normalizedTestMd: normalizeTestMd(PROMPT),
      schemaVersion: plan.schemaVersion,
      generatorPromptTemplateFingerprint: '90af9b1b05b4b37057cdf8b2c52e24998474bc79c6c402482f7d137248f8e535',
      planProducerBundleFingerprint: '2813562340845d7d78a8c46b0417ed2fac4571f88d2b270c388983c77af15020',
      targetDefinitions: plan.targets,
    }) } }
    : { ...plan, steps: [{ id: 'visit-web', kind: 'action', action: 'navigate', target: 'web', url: '/{{publicUrl}}' }] };
  await writePlan(storage, layout, file, fixture);
  await writeGrounding(storage, layout, file, fixture, {});
  const outcome = await check(deps, { ...OPTIONS, files: [file] });
  expect(outcome.results.map(({ status }) => status)).toStrictEqual([kind === 'old fingerprints' ? 'stale' : 'fresh']);
});

describe('check replay readiness', () => {
  it('TEST-11 reports uncovered navigation without changing fresh status or exit code', async () => {
    const { storage, layout, deps } = createScenario();
    const file = `${TEST_DIR}/readiness.test.md`;
    await storage.writeText(file, PROMPT);
    const plan: PlanDocument = { ...freshPlan(), steps: [{
      id: 'assistant', kind: 'ai', target: 'web', instruction: 'Reach the dashboard.',
      instructionCoverage: [{ id: 'dashboard', kind: 'success', sourceSpan: intent.sourceSpan }],
    }] };
    await writePlan(storage, layout, file, plan);
    const options = { ...OPTIONS, files: [file] };
    for (const [url, readiness] of [
      ['/dashboard', { status: 'ready' }],
      ['/{{address}}', { status: 'not-ready', reason: 'steps-unresolved', steps: [{ id: 'assistant', reason: 'trace-uncovered' }] }],
    ] as const) {
      await writeGrounding(storage, layout, file, plan, { assistant: { kind: 'ai', trace: {
        events: [{ type: 'navigate', url }],
        verification: [{ type: 'assert', check: 'text-visible', text: 'Dashboard' }],
        verificationCoverage: { dashboard: 0 },
      } } });
      const outcome = await check(deps, options);
      const report = buildCheckReport({ startedAt: '2026-12-23T00:00:00Z', durationMs: 0, options, outcome });
      assertDiagnosable(report.envelope);
      expect(report.exitCode).toBe(0);
      expect(outcome.results).toMatchObject([{ status: 'fresh', replayReadiness: readiness }]);
    }
  });

  const intent = { description: 'Submit', roleHint: 'button', sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 7 } };
  const element = {
    kind: 'element' as const,
    locator: { strategy: 'accessibility' as const, role: 'button', name: 'Submit' },
    fingerprint: { algorithm: 'a11y-neighborhood-v2' as const, hash: 'a'.repeat(64) },
    provenance: 'quoted-match' as const,
  };

  it.each(['covered', 'absent', 'wrong intent', 'fill wrong intent', 'capture wrong intent', 'wrong kind', 'ai wrong kind', 'capture absent', 'ai absent', 'covered trace', 'legacy trace', 'no entry steps', 'multiple absent'] as const)(
    'TEST-READY-3 agrees with run for valid grounding: %s', async (kind) => {
      const { storage, layout, deps } = createScenario();
      const file = `${TEST_DIR}/readiness.test.md`;
      await storage.writeText(file, PROMPT);
      const action = { id: 'submit', kind: 'action', target: 'web', action: 'click', intent } as const;
      const capture = { id: 'capture', kind: 'capture', target: 'web', intent, variable: 'captured' } as const;
      const ai = { id: 'assistant', kind: 'ai', target: 'web', instruction: 'Reach the dashboard.', instructionCoverage: [{ id: 'dashboard', kind: 'success', sourceSpan: intent.sourceSpan }] } as const;
      const steps = kind === 'no entry steps' ? [...freshPlan().steps, { id: 'heading', kind: 'assert', target: 'web', check: 'text-visible', text: 'Dashboard' }]
        : kind === 'capture absent' || kind === 'capture wrong intent' ? [capture]
        : kind === 'fill wrong intent' ? [{ ...action, action: 'fill', value: 'sample' }]
        : kind === 'ai absent' || kind === 'legacy trace' || kind === 'covered trace' || kind === 'ai wrong kind' ? [ai]
        : kind === 'multiple absent' ? [action, { ...action, id: 'second' }] : [action];
      const plan = { ...freshPlan(), steps } as unknown as PlanDocument;
      await writePlan(storage, layout, file, plan);
      const entries: GroundingDocument['entries'] = kind === 'covered' || kind === 'wrong intent'
        ? { submit: { ...element, intentDigest: kind === 'covered' ? computeIntentDigest({ stepKind: 'action', operation: 'click', intent }) : 'b'.repeat(64) } }
        : kind === 'fill wrong intent' ? { submit: { ...element, intentDigest: 'b'.repeat(64) } }
        : kind === 'capture wrong intent' ? { capture: { ...element, intentDigest: 'b'.repeat(64) } }
        : kind === 'ai wrong kind' ? { assistant: { ...element, intentDigest: 'b'.repeat(64) } }
        : kind === 'covered trace' ? { assistant: { kind: 'ai', trace: { events: [], verification: [{ type: 'assert', check: 'text-visible', text: 'Dashboard' }], verificationCoverage: { dashboard: 0 } } } }
        : kind === 'wrong kind' ? { submit: { kind: 'ai', trace: { events: [], verification: [{ type: 'assert', check: 'text-visible', text: 'Dashboard' }] } } }
        : kind === 'legacy trace' ? { assistant: { kind: 'ai', trace: { events: [], verification: [{ type: 'assert', check: 'text-visible', text: 'Dashboard' }] } } } : {};
      await writeGrounding(storage, layout, file, plan, entries);
      const expected = kind === 'covered' || kind === 'covered trace' || kind === 'no entry steps' ? { status: 'ready' }
        : { status: 'not-ready', reason: 'steps-unresolved', steps: kind === 'multiple absent'
          ? [{ id: 'submit', reason: 'no-entry' }, { id: 'second', reason: 'no-entry' }]
          : [{ id: kind.startsWith('capture') ? 'capture' : kind.startsWith('ai') || kind === 'legacy trace' ? 'assistant' : 'submit',
            reason: kind.includes('wrong') ? 'entry-mismatch' : kind === 'legacy trace' ? 'trace-uncovered' : 'no-entry' }] };
      const outcome = await check(deps, { ...OPTIONS, files: [file] });
      const report = buildCheckReport({ startedAt: '2026-11-20T00:00:00Z', durationMs: 0, options: OPTIONS, outcome });
      assertDiagnosable(report.envelope);
      expect(report.exitCode).toBe(0);
      expect(outcome.errors).toEqual([]);
      expect(outcome.results[0]).toMatchObject({ status: 'fresh', reason: 'The plan matches the current prompt and target.' });
      const replay = createRunScenario({ storage, layout });
      const executed = await run(replay.deps, { ...RUN_OPTIONS, files: [file], resolve: false });
      const runReport = buildRunReport({ startedAt: '2026-11-20T00:00:00Z', durationMs: 0, options: RUN_OPTIONS, outcome: executed });
      assertDiagnosable(runReport.envelope);
      assertZeroAiCalls(runReport.envelope);
      const readiness = executed.results[0]?.result.replayReadiness;
      const runReadiness = readiness === undefined ? undefined : Object.fromEntries(Object.entries(readiness).filter(([key]) => key !== 'unsavedReason'));
      expect.soft(outcome.results[0]).toHaveProperty('replayReadiness', expected);
      expect.soft(runReadiness).toEqual(expected);
      expect(outcome.results[0]).toHaveProperty('replayReadiness', runReadiness);
      const checked = outcome.results[0];
      if (checked && 'replayReadiness' in checked) expect(checked.replayReadiness).not.toHaveProperty('unsavedReason');
    },
  );

  it.each([
    ['missing', 'missing-grounding', 'The grounding cache does not exist.', 4],
    ['invalid', 'invalid-grounding', 'The grounding cache is not valid or does not match the grounding schema.', 4],
    ['digest', 'stale-grounding', 'The grounding cache does not match the current plan.', 4],
    ['stale plan', 'stale', 'The plan is stale for the current prompt or target.', 4],
    ['optional', 'fresh-without-grounding', "The plan is fresh; a grounding cache is not required by this project's repository policy.", 0],
  ] as const)('TEST-READY-3 keeps %s status, reason and exit code without readiness', async (kind, status, reason, exitCode) => {
    const { storage, layout, deps } = createScenario(kind === 'optional' ? {
      config: createConfig({ grounding: { repositoryPolicy: 'uncommitted', localWriteBack: 'auto' } }),
    } : {});
    const file = `${TEST_DIR}/not-fresh.test.md`;
    await storage.writeText(file, PROMPT);
    const plan = await writePlan(storage, layout, file, freshPlan(kind === 'stale plan' ? `${PROMPT}\nChanged intent.\n` : PROMPT));
    if (kind === 'invalid') await storage.writeText(layout.groundingPathFor(file), '{invalid');
    if (kind === 'digest') await writeGrounding(storage, layout, file, plan, {}, 'b'.repeat(64));
    const outcome = await check(deps, { ...OPTIONS, files: [file] });
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]).toMatchObject({ status, reason });
    expect(outcome.results[0]).not.toHaveProperty('replayReadiness');
    const report = buildCheckReport({ startedAt: '2026-11-20T00:00:00Z', durationMs: 0, options: OPTIONS, outcome });
    assertDiagnosable(report.envelope);
    expect(report.exitCode).toBe(exitCode);
  });

  it('TEST-READY-3 keeps grounding I/O errors file-scoped and continues to a ready row', async () => {
    const { storage, layout, deps } = createScenario();
    const files = [`${TEST_DIR}/broken.test.md`, `${TEST_DIR}/good.test.md`];
    for (const file of files) {
      await storage.writeText(file, PROMPT);
      await writeGrounding(storage, layout, file, await writePlan(storage, layout, file));
    }
    const outcome = await check({ ...deps, storage: { ...storage, readText: async path => {
      if (path === layout.groundingPathFor(files[0]!)) throw new Error('grounding permission denied');
      return storage.readText(path);
    } } }, { ...OPTIONS, files });
    expect(outcome.errors).toEqual([expect.objectContaining({ file: files[0], error: expect.objectContaining({ kind: 'fs-io-error' }) })]);
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]).toMatchObject({ id: files[1], status: 'fresh' });
    const report = buildCheckReport({ startedAt: '2026-11-20T00:00:00Z', durationMs: 0, options: OPTIONS, outcome });
    assertDiagnosable(report.envelope);
    expect(report.exitCode).toBe(3);
    expect(outcome.results[0]).toHaveProperty('replayReadiness', { status: 'ready' });
  });
});

type TestConfig = CheckDeps['config'];

function createConfig(overrides: Partial<TestConfig> = {}): TestConfig {
  return {
    testDir: TEST_DIR,
    testMatch: ['**/*.test.md'],
    testIgnore: ['**/.runs/**'],
    targets: RESOLVED_TARGETS,
    defaultTarget: 'web',
    grounding: { repositoryPolicy: 'committed', localWriteBack: 'auto' },
    ...overrides,
  };
}

function freshPlan(prompt = PROMPT, targetDefinitions: Readonly<Record<string, TargetDefinition>> = TARGETS): PlanDocument {
  return {
    schemaVersion: 5,
    source: {
      inputsDigest: computeInputsDigest({
        normalizedTestMd: normalizeTestMd(prompt),
        schemaVersion: 5,
        generatorPromptTemplateFingerprint: promptTemplateFingerprint(),
        planProducerBundleFingerprint: planProducerBundleFingerprint(),
        targetDefinitions,
      }),
    },
    targets: targetDefinitions,
    steps: Object.keys(targetDefinitions).map((target) => ({
      id: `visit-${target}`,
      kind: 'action',
      action: 'navigate',
      target,
      url: '/',
    })),
  } as unknown as PlanDocument;
}

async function writePlan(
  storage: ReturnType<typeof createInMemoryStorage>,
  layout: ReturnType<typeof createLayoutResolver>,
  testPath: string,
  plan = freshPlan(),
): Promise<PlanDocument> {
  await storage.writeText(
    layout.planPathFor(testPath),
    toCanonicalArtifactText(plan as unknown as JsonValueT),
  );
  return plan;
}

async function writeGrounding(
  storage: ReturnType<typeof createInMemoryStorage>,
  layout: ReturnType<typeof createLayoutResolver>,
  testPath: string,
  plan: PlanDocument,
  entries: GroundingDocument['entries'] = {},
  planDigest = computePlanDigest(plan),
): Promise<void> {
  const grounding: GroundingDocument = { schemaVersion: 5, planDigest, entries };
  await storage.writeText(
    layout.groundingPathFor(testPath),
    toCanonicalArtifactText(grounding as unknown as JsonValueT),
  );
}

function createDiscovery(
  testFiles: readonly string[] = [],
  planFiles: readonly string[] = [],
  groundingFiles: readonly string[] = [],
): CheckDeps['discoverTestFiles'] {
  return async ({ testMatch }) => {
    const pattern = testMatch[0];
    if (pattern === '**/*.test.md') {
      return testFiles;
    }
    if (pattern === '**/*.ambercast.plan.json') {
      return planFiles;
    }
    if (pattern === '**/*.ambercast.grounding.json') {
      return groundingFiles;
    }
    throw new Error(`Unexpected test-match pattern: ${pattern}`);
  };
}

function createScenario(overrides: Partial<CheckDeps> = {}) {
  const storage = createInMemoryStorage();
  const layout = createLayoutResolver({ testDir: TEST_DIR, runsDir: RUNS_DIR });
  const deps: CheckDeps = {
    storage,
    layout,
    discoverTestFiles: createDiscovery(),
    config: createConfig(),
    ...overrides,
  };

  return { storage, layout, deps };
}

describe('check', () => {
  it('TEST-V1 keeps a fixed v5 plan fixture fresh after the report-only version change', async () => {
    const { storage, layout, deps } = createScenario({ discoverTestFiles: createDiscovery(['issue-518-v5.test.md']) });
    const testPath = `${TEST_DIR}/issue-518-v5.test.md`;
    const prompt = readFileSync(new URL('../../fixtures/issue-518-v5.test.md', import.meta.url), 'utf8');
    const planText = readFileSync(new URL('../../fixtures/issue-518-v5.ambercast.plan.json', import.meta.url), 'utf8');
    const plan = JSON.parse(planText) as PlanDocument;
    await storage.writeText(testPath, prompt);
    await storage.writeText(layout.planPathFor(testPath), planText);
    await writeGrounding(storage, layout, testPath, plan);
    const result = await check(deps, OPTIONS);
    expect(result.results).toEqual([expect.objectContaining({ id: testPath, status: 'fresh' })]);
  });

  it('TEST-8 detects grounding digest drift for the fresh issue-518 plan', async () => {
    const { storage, layout, deps } = createScenario({ discoverTestFiles: createDiscovery(['issue-518-v5.test.md']) });
    const testPath = `${TEST_DIR}/issue-518-v5.test.md`;
    const prompt = readFileSync(new URL('../../fixtures/issue-518-v5.test.md', import.meta.url), 'utf8');
    const planText = readFileSync(new URL('../../fixtures/issue-518-v5.ambercast.plan.json', import.meta.url), 'utf8');
    const plan = JSON.parse(planText) as PlanDocument;
    await storage.writeText(testPath, prompt);
    await storage.writeText(layout.planPathFor(testPath), planText);
    const digest = computePlanDigest(plan);
    await writeGrounding(storage, layout, testPath, plan, {}, `${digest.slice(0, -1)}${digest.endsWith('0') ? '1' : '0'}`);
    const result = await check(deps, OPTIONS);
    expect(result.results).toEqual([expect.objectContaining({ id: testPath, status: 'stale-grounding' })]);
    expect(result.errors).toEqual([]);
  });

  /*
   * This fixture was generated by npm ambercast@0.7.0 on 2026-10-05 with
   * `npx --no-install ambercast generate --json tests/ambercast/save-note.test.md`.
   * Its original is kept outside this repository. Generation used target web,
   * baseUrl https://example.test, no locale, ai.provider claude, and producer
   * fingerprint prefix 58cb77887f52. Fixed bytes from a released producer
   * prove that the #598 producer change makes released plans stale before
   * grounding inspection, even with a derived v4 grounding copy. Metadata
   * pins the producer identity independently of the freshness result.
   */
  it('TEST-V1b reports a released 0.7.0 save-note plan as stale after the #598 producer change', async () => {
    const prompt = readFileSync(new URL('../../fixtures/v0.7.0-save-note/save-note.test.md', import.meta.url), 'utf8');
    const planText = readFileSync(new URL('../../fixtures/v0.7.0-save-note/save-note.ambercast.plan.json', import.meta.url), 'utf8');
    const groundingText = readFileSync(new URL('../../fixtures/v0.7.0-save-note/save-note.ambercast.grounding.json', import.meta.url), 'utf8');
    expect(createHash('sha256').update(prompt).digest('hex')).toBe('6e09ded7c3d1a133785366283cbaaabd6d6e0be112a4af0c3953d8544380acea');
    expect(createHash('sha256').update(planText).digest('hex')).toBe('4e70a1b3830920db5c7d9c3eb57468844c46f427731651e95acc0012baccb696');
    expect(createHash('sha256').update(groundingText).digest('hex')).toBe('3940b01d45027287313235df6f8e194500a3cf73e00012ef6d05d76c58182d46');
    const { storage, layout, deps } = createScenario({ discoverTestFiles: createDiscovery(['save-note.test.md']) });
    const testPath = `${TEST_DIR}/save-note.test.md`;
    await storage.writeText(testPath, prompt);
    await storage.writeText(layout.planPathFor(testPath), planText);
    await storage.writeText(layout.groundingPathFor(testPath), groundingText);
    const result = await check(deps, OPTIONS);
    expect(result.results).toEqual([expect.objectContaining({ id: testPath, status: 'stale', reason: 'The plan is stale for the current prompt or target.' })]);
    expect(result.errors).toEqual([]);
    // Only a derived copy changes version; the released fixture remains byte-fixed.
    const grounding = { ...JSON.parse(groundingText), schemaVersion: 4 } as { schemaVersion: number; planDigest: string };
    await storage.writeText(layout.groundingPathFor(testPath), JSON.stringify(grounding));
    const current = await check(deps, OPTIONS);
    expect(current.results).toEqual([expect.objectContaining({ id: testPath, status: 'stale', reason: 'The plan is stale for the current prompt or target.' })]);
    expect(current.errors).toEqual([]);
    const plan: unknown = JSON.parse(planText);
    if (typeof plan !== 'object' || plan === null || !('generatorMeta' in plan)) throw new Error('Missing generatorMeta');
    const meta = plan.generatorMeta;
    if (typeof meta !== 'object' || meta === null || !('planProducerBundle' in meta)) throw new Error('Missing planProducerBundle');
    const bundle = meta.planProducerBundle;
    if (typeof bundle !== 'object' || bundle === null || !('fingerprint' in bundle) || typeof bundle.fingerprint !== 'string') throw new Error('Missing producer fingerprint');
    expect(bundle.fingerprint).toBe('58cb77887f52dcc20567a07d833fac28775ff41f0a57040408c7495dc9dc7c58');
    expect(bundle.fingerprint).not.toBe(planProducerBundleFingerprint());
  });

  it('TEST-C1 reports retired v4 plans and invalid committed element intents as stale with exit 4', async () => {
    const { storage, layout, deps } = createScenario();
    const retiredPath = `${TEST_DIR}/retired-v4.test.md`;
    await storage.writeText(retiredPath, PROMPT);
    await storage.writeText(layout.planPathFor(retiredPath), JSON.stringify({ ...freshPlan(), schemaVersion: 4 }));
    const retired = await check(deps, { ...OPTIONS, files: [retiredPath] });
    expect(retired.results).toEqual([expect.objectContaining({
      id: retiredPath, status: 'stale',
      reason: 'The plan uses retired schema version 4; regenerate it with `ambercast generate`.',
    })]);
    expect(buildCheckReport({ startedAt: '2026-08-24T00:00:00Z', durationMs: 1, options: OPTIONS, outcome: retired }).exitCode).toBe(4);

    const invalidPath = `${TEST_DIR}/invalid-intent-span.test.md`;
    await storage.writeText(invalidPath, PROMPT);
    const plan = {
      ...freshPlan(),
      steps: [{
        id: 'click-submit', kind: 'action', action: 'click', target: 'web',
        intent: { description: 'Submit valid credentials', sourceSpan: { startLine: 99, startColumn: 1, endLine: 99, endColumn: 2 } },
      }],
    } as unknown as PlanDocument;
    await writePlan(storage, layout, invalidPath, plan);
    const invalid = await check(deps, { ...OPTIONS, files: [invalidPath] });
    expect(invalid.results).toEqual([expect.objectContaining({
      id: invalidPath, status: 'stale', reason: 'The plan has invalid element intents or source spans.',
    })]);
    expect(buildCheckReport({ startedAt: '2026-08-24T00:00:00Z', durationMs: 1, options: OPTIONS, outcome: invalid }).exitCode).toBe(4);
  });

  it.each([2, 3])('TEST-C2 treats retired v%s grounding as stale but ignores nonmatching v4 entries', async (schemaVersion) => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/grounding-version-and-entries.test.md`;
    await storage.writeText(testPath, PROMPT);
    const plan = await writePlan(storage, layout, testPath);
    const entries: GroundingDocument['entries'] = {
      'visit-web': {
        kind: 'element', locator: { strategy: 'accessibility', role: 'button', name: 'Submit' },
        fingerprint: { algorithm: 'a11y-neighborhood-v2', hash: 'a'.repeat(64) },
        intentDigest: 'b'.repeat(64), provenance: 'ai-proposed',
      },
      'unknown-step': {
        kind: 'element', locator: { strategy: 'accessibility', role: 'button', name: 'Submit' },
        fingerprint: { algorithm: 'a11y-neighborhood-v2', hash: 'c'.repeat(64) },
        intentDigest: 'd'.repeat(64), provenance: 'ai-proposed',
      },
    };
    await storage.writeText(layout.groundingPathFor(testPath), toCanonicalArtifactText({
      schemaVersion, planDigest: computePlanDigest(plan), entries: {},
    }));
    const oldVersion = await check(deps, { ...OPTIONS, files: [testPath] });
    expect(oldVersion.results).toEqual([expect.objectContaining({
      id: testPath, status: 'stale-grounding', reason: 'The grounding cache does not match the current plan.',
    })]);
    await writeGrounding(storage, layout, testPath, plan, entries);
    const extraEntries = await check(deps, { ...OPTIONS, files: [testPath] });
    expect(extraEntries.results).toEqual([expect.objectContaining({ id: testPath, status: 'fresh' })]);
  });

  it.each([2, 3])('TEST-7 collapses retired v%s uncommitted grounding to fresh-without-grounding', async (schemaVersion) => {
    const { storage, layout, deps } = createScenario({
      config: createConfig({ grounding: { repositoryPolicy: 'uncommitted', localWriteBack: 'auto' } }),
    });
    const testPath = `${TEST_DIR}/retired-uncommitted.test.md`;
    await storage.writeText(testPath, PROMPT);
    const plan = await writePlan(storage, layout, testPath);
    await storage.writeText(layout.groundingPathFor(testPath), toCanonicalArtifactText({
      schemaVersion, planDigest: computePlanDigest(plan), entries: {},
    }));
    const result = await check(deps, { ...OPTIONS, files: [testPath] });
    expect(result.results).toEqual([expect.objectContaining({ id: testPath, status: 'fresh-without-grounding' })]);
    expect(result.errors).toEqual([]);
  });

  it('TEST-L5 reports a locale-changed plan as stale', async () => {
    const testPath = `${TEST_DIR}/locale.test.md`;
    const { storage, layout } = createScenario();
    await storage.writeText(testPath, PROMPT);
    const plan = freshPlan(PROMPT, { web: { ...TARGETS.web, locale: 'ja-JP' } });
    await writePlan(storage, layout, testPath, plan);
    await writeGrounding(storage, layout, testPath, plan);
    const originalConfig = createConfig({ targets: { web: { ...RESOLVED_TARGETS.web, locale: 'ja-JP' } } });
    const original = await check({ storage, layout, discoverTestFiles: createDiscovery(), config: originalConfig }, { ...OPTIONS, files: [testPath] });
    expect(original.results).toEqual([expect.objectContaining({ status: 'fresh' })]);
    const config = createConfig({ targets: { web: { ...RESOLVED_TARGETS.web, locale: 'en-US' } } });
    const outcome = await check({ storage, layout, discoverTestFiles: createDiscovery(), config }, { ...OPTIONS, files: [testPath] });
    expect(outcome.results).toEqual([expect.objectContaining({ status: 'stale' })]);
  });
  it('TEST-19 recalculates freshness from both referenced targets and ignores an unreferenced target', async () => {
    const testPath = `${TEST_DIR}/multi-target.test.md`;
    const definitions = {
      A: { surface: 'web', baseUrl: 'https://a.example.test' },
      B: { surface: 'web', baseUrl: 'https://b.example.test' },
    } as const;
    const plan = {
      schemaVersion: 5,
      source: { inputsDigest: computeInputsDigest({
        normalizedTestMd: normalizeTestMd(PROMPT),
        schemaVersion: 5,
        generatorPromptTemplateFingerprint: promptTemplateFingerprint(),
        planProducerBundleFingerprint: planProducerBundleFingerprint(),
        targetDefinitions: definitions as unknown as Parameters<typeof computeInputsDigest>[0]['targetDefinitions'],
      }) },
      targets: definitions,
      steps: [
        { id: 'visit-a', kind: 'action', action: 'navigate', target: 'A', url: '/start' },
        { id: 'visit-b', kind: 'action', action: 'navigate', target: 'B', url: '/start' },
      ],
    } as unknown as PlanDocument;
    const { storage, layout } = createScenario();
    await storage.writeText(testPath, PROMPT);
    await writePlan(storage, layout, testPath, plan);
    await writeGrounding(storage, layout, testPath, plan);
    const targets = {
      A: { ...definitions.A, executor: { kind: 'playwright', browser: 'chromium' } as const, healReplayIsolation: 'stateful' as const, resolveTimeoutMs: 5000 },
      B: { ...definitions.B, executor: { kind: 'playwright', browser: 'chromium' } as const, healReplayIsolation: 'stateful' as const, resolveTimeoutMs: 5000 },
      C: { surface: 'web' as const, baseUrl: 'https://c.example.test', executor: { kind: 'playwright', browser: 'chromium' } as const, healReplayIsolation: 'stateful' as const, resolveTimeoutMs: 5000 },
    };
    for (const configuredTargets of [targets, { ...targets, C: { ...targets.C, baseUrl: 'https://changed.example.test' } }]) {
      const outcome = await check({ storage, layout, discoverTestFiles: createDiscovery(), config: createConfig({ targets: configuredTargets, defaultTarget: 'A' }) }, { ...OPTIONS, files: [testPath] });
      expect(outcome.results).toEqual([expect.objectContaining({ status: 'fresh' })]);
    }
  });
  it.each([
    ['outside the test directory', '/workspace/outside.test.md', 'outside-test-dir'],
    ['inside the test directory without the test suffix', `${TEST_DIR}/login.md`, 'not-test-md'],
    ['anonymous inside the test directory', `${TEST_DIR}/.test.md`, 'no-name'],
  ] as const)('rejects a literal prompt path %s before inspection work begins', async (_description, path, reason) => {
    const { deps } = createScenario();

    await expect(check(deps, { ...OPTIONS, files: [path] })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      exitCode: 2,
      details: { path, reason },
    } satisfies Partial<PromptPathInvalidError>);
  });

  it('keeps list mode lenient for an ineligible literal prompt path', async () => {
    const { deps } = createScenario();
    const path = '/workspace/outside.test.md';

    await expect(check(deps, { ...OPTIONS, files: [path], list: true })).resolves.toEqual({
      results: [{ id: path, file: path, status: 'listed' }],
      errors: [],
      noTestsFound: false,
      interrupted: false,
    });
  });

  it('preflights the whole selection before probing an eligible first prompt', async () => {
    const { storage, layout, deps } = createScenario();
    const eligiblePath = `${TEST_DIR}/eligible.test.md`;
    const exists = vi.spyOn(storage, 'exists');
    const readText = vi.spyOn(storage, 'readText');
    const writeText = vi.spyOn(storage, 'writeText');
    const ineligiblePath = `${TEST_DIR}/ineligible.md`;

    await expect(check(deps, { ...OPTIONS, files: [eligiblePath, ineligiblePath] })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      details: { path: ineligiblePath, reason: 'not-test-md' },
    } satisfies Partial<PromptPathInvalidError>);
    expect(exists).not.toHaveBeenCalledWith(layout.planPathFor(eligiblePath));
    expect(readText).not.toHaveBeenCalledWith(eligiblePath);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('rejects an ineligible path before observing an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled before selection'));
    const { deps } = createScenario({ signal: controller.signal });
    const path = `${TEST_DIR}/ineligible.md`;

    await expect(check(deps, { ...OPTIONS, files: [path] })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      details: { path, reason: 'not-test-md' },
    } satisfies Partial<PromptPathInvalidError>);
  });

  it('reports the first ineligible file reason in document order', async () => {
    const { deps } = createScenario();
    const firstPath = `${TEST_DIR}/.test.md`;
    const secondPath = '/workspace/outside.test.md';

    await expect(check(deps, { ...OPTIONS, files: [firstPath, secondPath] })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      details: { path: firstPath, reason: 'no-name' },
    } satisfies Partial<PromptPathInvalidError>);
  });

  it('reports a schema-valid Plan v2 with impossible committed instruction provenance as stale', async () => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/invalid-coverage.test.md`;
    await storage.writeText(testPath, PROMPT);
    const plan = {
      ...freshPlan(),
      steps: [{
        id: 'reach-dashboard',
        kind: 'ai',
        target: 'web',
        instruction: 'Reach the dashboard.',
        instructionCoverage: [{
          id: 'dashboard-reached',
          kind: 'success',
          sourceSpan: { startLine: 99, startColumn: 1, endLine: 99, endColumn: 2 },
        }],
      }],
    };
    await storage.writeText(
      layout.planPathFor(testPath),
      toCanonicalArtifactText(plan as unknown as JsonValueT),
    );

    await expect(check(deps, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{ id: testPath, status: 'stale', reason: expect.stringMatching(/instruction|coverage|span/i) }],
    });
  });

  it('reports a Plan v2 with locally valid covered provenance and covered grounding as fresh', async () => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/valid-coverage.test.md`;
    await storage.writeText(testPath, PROMPT);
    const plan = {
      ...freshPlan(),
      steps: [{
        id: 'reach-dashboard',
        kind: 'ai',
        target: 'web',
        instruction: 'Use the UI to complete the scenario.',
        instructionCoverage: [{
          id: 'dashboard-reached',
          kind: 'success',
          sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 56 },
        }],
      }],
    } as unknown as PlanDocument;
    await writePlan(storage, layout, testPath, plan);
    await writeGrounding(storage, layout, testPath, plan, {
      'reach-dashboard': {
        kind: 'ai',
        trace: {
          events: [],
          verification: [{ type: 'assert', check: 'text-visible', text: 'Dashboard' }],
          verificationCoverage: { 'dashboard-reached': 0 },
        },
      },
    } as GroundingDocument['entries']);
    const derive = vi.spyOn(planInputProvenance, 'deriveCurrentPlanInputProvenance');

    await expect(check(deps, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{ id: testPath, status: 'fresh' }],
      errors: [],
    });
    expect(derive).toHaveBeenCalled();
  });

  it('discovers nested relative test paths and anchors their findings to the configured test directory', async () => {
    const relativeTestPath = 'ui/login.test.md';
    const testPath = `${TEST_DIR}/${relativeTestPath}`;
    const discoverTestFiles = vi.fn<CheckDeps['discoverTestFiles']>(async ({ testMatch }) => (
      testMatch[0] === '**/*.test.md' ? [relativeTestPath] : []
    ));
    const { storage, layout, deps } = createScenario({ discoverTestFiles });
    await storage.writeText(testPath, PROMPT);
    const plan = await writePlan(storage, layout, testPath);
    await writeGrounding(storage, layout, testPath, plan);

    const outcome = await check(deps, OPTIONS);

    expect(discoverTestFiles).toHaveBeenNthCalledWith(1, {
      testDir: TEST_DIR,
      testMatch: ['**/*.test.md'],
      testIgnore: ['**/.runs/**'],
    });
    expect(outcome.results).toEqual([expect.objectContaining({
      id: testPath,
      file: testPath,
      planFile: layout.planPathFor(testPath),
      status: 'fresh',
    })]);
  });

  it('reports a fresh plan with cold empty grounding', async () => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/cold.test.md`;
    await storage.writeText(testPath, PROMPT);
    const plan = await writePlan(storage, layout, testPath);
    await writeGrounding(storage, layout, testPath, plan);

    await expect(check(deps, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{ id: testPath, file: testPath, planFile: layout.planPathFor(testPath), status: 'fresh' }],
      errors: [],
      noTestsFound: false,
    });
  });

  it('reports a fresh plan with updated grounding entries', async () => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/updated.test.md`;
    await storage.writeText(testPath, PROMPT);
    const plan = await writePlan(storage, layout, testPath);
    await writeGrounding(storage, layout, testPath, plan, {
      'click-submit': {
        kind: 'element',
        locator: { strategy: 'accessibility', role: 'button', name: 'Submit' },
        fingerprint: { algorithm: 'a11y-neighborhood-v2', hash: 'a'.repeat(64) },
        intentDigest: 'b'.repeat(64),
        provenance: 'ai-proposed',
      },
    });

    await expect(check(deps, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{ id: testPath, status: 'fresh' }],
    });
  });

  it('reports a digest-mismatched grounding as stale when the canonical plan matches inputs', async () => {
    const testPath = `${TEST_DIR}/grounding-digest.test.md`;
    const { storage, layout, deps } = createScenario({
      discoverTestFiles: createDiscovery([], [], ['grounding-digest.ambercast.grounding.json']),
    });
    await storage.writeText(testPath, PROMPT);
    const plan = await writePlan(storage, layout, testPath);
    await writeGrounding(storage, layout, testPath, plan, {}, 'b'.repeat(64));

    const outcome = await check(deps, { ...OPTIONS, files: [testPath] });

    expect(outcome.results).toEqual([expect.objectContaining({
      id: testPath, status: 'stale-grounding', groundingFile: layout.groundingPathFor(testPath),
    })]);
    expect(outcome.results).not.toContainEqual(expect.objectContaining({
      id: testPath,
      status: 'orphaned-grounding',
    }));
  });

  it('reports invalid JSON in a discovered grounding artifact for a fresh plan', async () => {
    const testPath = `${TEST_DIR}/malformed-grounding.test.md`;
    const { storage, layout, deps } = createScenario({
      discoverTestFiles: createDiscovery([], [], ['malformed-grounding.ambercast.grounding.json']),
    });
    await storage.writeText(testPath, PROMPT);
    await writePlan(storage, layout, testPath);
    await storage.writeText(layout.groundingPathFor(testPath), '{not JSON');

    const outcome = await check(deps, { ...OPTIONS, files: [testPath] });

    expect(outcome.results).toEqual([expect.objectContaining({
      id: testPath, status: 'invalid-grounding', groundingFile: layout.groundingPathFor(testPath),
    })]);
    expect(outcome.results).not.toContainEqual(expect.objectContaining({
      id: testPath,
      status: 'orphaned-grounding',
    }));
  });

  it('reports a missing expected plan with its expected path and a reason', async () => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/missing.test.md`;
    await storage.writeText(testPath, PROMPT);

    await expect(check(deps, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{
        id: testPath,
        file: testPath,
        planFile: layout.planPathFor(testPath),
        status: 'missing-plan',
        reason: expect.any(String),
      }],
    });
  });

  it('reports a prompt-digest mismatch as stale', async () => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/changed-prompt.test.md`;
    await storage.writeText(testPath, PROMPT);
    await writePlan(storage, layout, testPath);
    await storage.writeText(testPath, `${PROMPT}The requirement changed.\n`);

    await expect(check(deps, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{ id: testPath, status: 'stale', reason: expect.stringMatching(/stale/i) }],
    });
  });

  it('reports malformed JSON plans as stale', async () => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/malformed.test.md`;
    await storage.writeText(testPath, PROMPT);
    await storage.writeText(layout.planPathFor(testPath), '{not JSON');

    await expect(check(deps, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{ id: testPath, status: 'stale', reason: expect.stringMatching(/JSON/i) }],
    });
  });

  it('reports schema-invalid plans as stale', async () => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/invalid-schema.test.md`;
    await storage.writeText(testPath, PROMPT);
    await storage.writeText(layout.planPathFor(testPath), JSON.stringify({ schemaVersion: 1 }));

    await expect(check(deps, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{ id: testPath, status: 'stale', reason: expect.stringMatching(/schema/i) }],
    });
  });

  it('reports valid but non-canonical plan text as stale', async () => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/noncanonical.test.md`;
    await storage.writeText(testPath, PROMPT);
    const plan = freshPlan();
    await storage.writeText(layout.planPathFor(testPath), JSON.stringify(plan, null, 4));

    await expect(check(deps, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{ id: testPath, status: 'stale', reason: expect.stringMatching(/canonical/i) }],
    });
  });

  it('reports a schema-valid plan that cannot be canonicalized as stale', async () => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/noncanonicalizable.test.md`;
    await storage.writeText(testPath, PROMPT);
    await storage.writeText(layout.planPathFor(testPath), JSON.stringify({
      ...freshPlan(),
      generatorMeta: { bad: '\uD800' },
    }));

    await expect(check(deps, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{ id: testPath, status: 'stale', reason: 'The plan cannot be canonically verified.' }],
      errors: [],
    });
  });

  it('reports an orphaned plan after selected findings even when literal files narrow selection', async () => {
    const selectedPath = `${TEST_DIR}/selected.test.md`;
    const orphanPath = `${TEST_DIR}/removed.test.md`;
    const { storage, layout, deps } = createScenario({
      discoverTestFiles: createDiscovery([], ['removed.ambercast.plan.json']),
    });
    await storage.writeText(selectedPath, PROMPT);
    const selectedPlan = await writePlan(storage, layout, selectedPath);
    await writeGrounding(storage, layout, selectedPath, selectedPlan);
    await storage.writeText(layout.planPathFor(orphanPath), '{}');

    await expect(check(deps, { ...OPTIONS, files: [selectedPath] })).resolves.toMatchObject({
      results: [
        { id: selectedPath, status: 'fresh' },
        {
          id: orphanPath,
          file: orphanPath,
          planFile: layout.planPathFor(orphanPath),
          status: 'orphaned-plan',
          reason: expect.any(String),
        },
      ],
    });
  });

  it('reports an orphaned grounding with a path-free reason and retains its path only in groundingFile', async () => {
    const orphanPath = `${TEST_DIR}/removed.test.md`;
    const { storage, layout, deps } = createScenario({
      discoverTestFiles: createDiscovery([], [], ['removed.ambercast.grounding.json']),
    });
    const groundingPath = layout.groundingPathFor(orphanPath);
    await storage.writeText(groundingPath, '{}');

    await expect(check(deps, OPTIONS)).resolves.toMatchObject({
      results: [{
        id: orphanPath,
        file: orphanPath,
        planFile: layout.planPathFor(orphanPath),
        groundingFile: groundingPath,
        status: 'orphaned-grounding',
        reason: 'No corresponding test file exists for this grounding artifact.',
      }],
    });
  });

  it('preserves selected and orphan ordering while counting a mixed batch', async () => {
    const freshPath = `${TEST_DIR}/fresh.test.md`;
    const stalePath = `${TEST_DIR}/stale.test.md`;
    const orphanedPlanPath = `${TEST_DIR}/orphaned-plan.test.md`;
    const orphanedGroundingPath = `${TEST_DIR}/orphaned-grounding.test.md`;
    const { storage, layout, deps } = createScenario({
      discoverTestFiles: createDiscovery(
        [],
        ['orphaned-plan.ambercast.plan.json'],
        ['orphaned-grounding.ambercast.grounding.json'],
      ),
    });
    await storage.writeText(freshPath, PROMPT);
    const freshPlanDocument = await writePlan(storage, layout, freshPath);
    await writeGrounding(storage, layout, freshPath, freshPlanDocument);
    await storage.writeText(stalePath, PROMPT);
    await writePlan(storage, layout, stalePath, freshPlan(`${PROMPT}stale`));
    await storage.writeText(layout.planPathFor(orphanedPlanPath), '{}');
    await storage.writeText(layout.groundingPathFor(orphanedGroundingPath), '{}');

    const outcome = await check(deps, { ...OPTIONS, files: [freshPath, stalePath] });

    expect(outcome.results).toEqual([
      expect.objectContaining({ id: freshPath, status: 'fresh' }),
      expect.objectContaining({ id: stalePath, status: 'stale' }),
      expect.objectContaining({ id: orphanedPlanPath, status: 'orphaned-plan' }),
      expect.objectContaining({ id: orphanedGroundingPath, status: 'orphaned-grounding' }),
    ]);
    expect({
      fresh: outcome.results.filter(({ status }) => status === 'fresh').length,
      stale: outcome.results.filter(({ status }) => status === 'stale').length,
      orphanedPlan: outcome.results.filter(({ status }) => status === 'orphaned-plan').length,
      orphanedGrounding: outcome.results.filter(({ status }) => status === 'orphaned-grounding').length,
    }).toEqual({ fresh: 1, stale: 1, orphanedPlan: 1, orphanedGrounding: 1 });
    expect(outcome.errors).toEqual([]);
  });

  it('keeps processing after a prompt read error while retaining two non-fresh results', async () => {
    const missingPath = `${TEST_DIR}/missing.test.md`;
    const failingPath = `${TEST_DIR}/read-fails.test.md`;
    const stalePath = `${TEST_DIR}/stale.test.md`;
    const { storage, layout, deps } = createScenario();
    await storage.writeText(missingPath, PROMPT);
    await storage.writeText(failingPath, PROMPT);
    await storage.writeText(stalePath, PROMPT);
    await writePlan(storage, layout, failingPath);
    await writePlan(storage, layout, stalePath, freshPlan(`${PROMPT}changed`));
    const readText = vi.fn(async (path: string) => {
      if (path === failingPath) {
        throw new Error('prompt read failed');
      }
      return storage.readText(path);
    });

    const outcome = await check({ ...deps, storage: { readText, readTextSnapshotIfExists: storage.readTextSnapshotIfExists, exists: storage.exists, listDirectories: vi.fn(async () => []), realPath: vi.fn(async () => undefined) } }, {
      ...OPTIONS,
      files: [missingPath, failingPath, stalePath],
    });

    expect(outcome.results).toEqual([
      expect.objectContaining({ id: missingPath, status: 'missing-plan' }),
      expect.objectContaining({ id: stalePath, status: 'stale' }),
    ]);
    expect(outcome.errors).toEqual([expect.objectContaining({
      file: failingPath,
      error: expect.objectContaining({ kind: 'fs-io-error' }),
    })]);
    expect(outcome.noTestsFound).toBe(false);
  });

  it('returns bare listed rows rather than ordinary inspection results in list mode', async () => {
    const testPath = `${TEST_DIR}/listed.test.md`;
    const { storage, layout, deps } = createScenario();
    await storage.writeText(testPath, PROMPT);
    await writePlan(storage, layout, testPath);

    const ordinary = await check(deps, { ...OPTIONS, files: [testPath] });
    const listed = await check(deps, { ...OPTIONS, files: [testPath], list: true });

    expect(listed.results).toEqual([{ id: testPath, file: testPath, status: 'listed' }]);
    expect(listed.results).not.toEqual(ordinary.results);
    expect(listed.errors).toEqual([]);
  });

  it('ends an empty list after selection without declaring an ordinary empty outcome', async () => {
    const { deps } = createScenario();

    await expect(check(deps, { ...OPTIONS, list: true })).resolves.toEqual({
      results: [], errors: [], noTestsFound: false, interrupted: false,
    });
  });

  it('lists a literal path without requiring the .test.md layout shape', async () => {
    const literalPath = `${TEST_DIR}/literal-input`;
    const { deps } = createScenario();

    await expect(check(deps, { ...OPTIONS, files: [literalPath], list: true })).resolves.toEqual({
      results: [{ id: literalPath, file: literalPath, status: 'listed' }],
      errors: [], noTestsFound: false, interrupted: false,
    });
  });

  it('uses discovery only for selection in list mode and never scans artifacts', async () => {
    const discoverTestFiles = vi.fn<CheckDeps['discoverTestFiles']>(createDiscovery(['listed.test.md']));
    const { deps } = createScenario({ discoverTestFiles });

    await check(deps, { ...OPTIONS, list: true });

    expect(discoverTestFiles).toHaveBeenCalledTimes(1);
    expect(discoverTestFiles).toHaveBeenCalledWith({
      testDir: TEST_DIR, testMatch: ['**/*.test.md'], testIgnore: ['**/.runs/**'],
    });
    expect(discoverTestFiles.mock.calls.some(([input]) => (
      input.testMatch.includes('**/*.ambercast.plan.json')
      || input.testMatch.includes('**/*.ambercast.grounding.json')
    ))).toBe(false);
  });

  it('does not read or probe storage in list mode', async () => {
    const testPath = `${TEST_DIR}/listed.test.md`;
    const { storage, deps } = createScenario({ discoverTestFiles: createDiscovery(['listed.test.md']) });
    const readText = vi.spyOn(storage, 'readText');
    const exists = vi.spyOn(storage, 'exists');

    await check(deps, { ...OPTIONS, list: true });

    expect(readText).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
    expect(testPath).toBe(`${TEST_DIR}/listed.test.md`);
  });

  it('keeps an already-aborted list operation outside interruption tracking', async () => {
    const controller = new AbortController();
    controller.abort();
    const listedPath = `${TEST_DIR}/listed.test.md`;
    const { deps } = createScenario({
      signal: controller.signal,
      discoverTestFiles: createDiscovery(['listed.test.md']),
    });

    await expect(check(deps, { ...OPTIONS, list: true })).resolves.toEqual({
      results: [{ id: listedPath, file: listedPath, status: 'listed' }],
      errors: [], noTestsFound: false, interrupted: false,
    });
  });

  it('makes the selected target participate in freshness but ignores unrelated targets', async () => {
    const testPath = `${TEST_DIR}/targets.test.md`;
    const planTargets = {
      web: TARGETS.web,
      admin: { baseUrl: 'https://admin.example.test', executor: { kind: 'playwright', browser: 'chromium' } },
    } as const;
    const changedSelectedTargets = {
      ...planTargets,
      web: { baseUrl: 'https://changed.example.test', executor: { kind: 'playwright', browser: 'chromium' }, healReplayIsolation: 'stateful', resolveTimeoutMs: 5000 },
      admin: { ...planTargets.admin, healReplayIsolation: 'stateful', resolveTimeoutMs: 5000 },
    } as const;
    const changedUnrelatedTargets = {
      web: RESOLVED_TARGETS.web,
      admin: { baseUrl: 'https://changed-admin.example.test', executor: { kind: 'playwright', browser: 'chromium' }, healReplayIsolation: 'stateful', resolveTimeoutMs: 5000 },
    } as const;
    const { storage, layout } = createScenario();
    await storage.writeText(testPath, PROMPT);
    const plan = await writePlan(storage, layout, testPath, freshPlan(PROMPT, { web: planTargets.web }));
    await writeGrounding(storage, layout, testPath, plan);

    await expect(check({
      storage,
      layout,
      discoverTestFiles: createDiscovery(),
      config: createConfig({ targets: changedSelectedTargets, defaultTarget: 'web' }),
    }, { ...OPTIONS, files: [testPath], target: 'web' })).resolves.toMatchObject({
      results: [{ status: 'stale' }],
    });
    await expect(check({
      storage,
      layout,
      discoverTestFiles: createDiscovery(),
      config: createConfig({ targets: changedUnrelatedTargets, defaultTarget: 'web' }),
    }, { ...OPTIONS, files: [testPath], target: 'web' })).resolves.toMatchObject({
      results: [{ status: 'fresh' }],
    });
  });

  it('skips unresolved implicit target resolution for an orphan-only scan', async () => {
    const orphanPath = `${TEST_DIR}/orphan.test.md`;
    const { defaultTarget: _defaultTarget, ...ambiguousConfig } = createConfig();
    const { storage, layout, deps } = createScenario({
      discoverTestFiles: createDiscovery([], ['orphan.ambercast.plan.json']),
      config: {
        ...ambiguousConfig,
        targets: {
          web: RESOLVED_TARGETS.web,
          admin: { baseUrl: 'https://admin.example.test', executor: { kind: 'playwright', browser: 'chromium' }, healReplayIsolation: 'stateful', resolveTimeoutMs: 5000 },
        },
      },
    });
    await storage.writeText(layout.planPathFor(orphanPath), '{}');

    await expect(check(deps, OPTIONS)).resolves.toMatchObject({
      results: [{ id: orphanPath, status: 'orphaned-plan' }],
      noTestsFound: false,
    });
  });

  it('returns a genuine empty outcome when no tests and no orphaned artifacts exist', async () => {
    const { deps } = createScenario();

    await expect(check(deps, OPTIONS)).resolves.toEqual({ results: [], errors: [], noTestsFound: true, interrupted: false });
  });

  it('keeps orphan scanning for a non-list zero-selection invocation', async () => {
    const orphanPath = `${TEST_DIR}/orphan.test.md`;
    const { storage, layout, deps } = createScenario({
      discoverTestFiles: createDiscovery([], ['orphan.ambercast.plan.json']),
    });
    await storage.writeText(layout.planPathFor(orphanPath), '{}');

    await expect(check(deps, OPTIONS)).resolves.toMatchObject({
      noTestsFound: false,
      results: [{ id: orphanPath, status: 'orphaned-plan' }],
    });
  });

  it('keeps an ignored orphaned-plan directory out of artifact findings', async () => {
    const ignoredPath = `${TEST_DIR}/fixtures/removed.test.md`;
    const { storage, layout, deps } = createScenario({
      config: createConfig({ testIgnore: ['**/.runs/**', '**/fixtures/**'] }),
      discoverTestFiles: async ({ testMatch, testIgnore }) => (
        testMatch[0] === '**/*.ambercast.plan.json' && testIgnore.length === 0
          ? ['fixtures/removed.ambercast.plan.json']
          : []
      ),
    });
    await storage.writeText(layout.planPathFor(ignoredPath), '{}');

    await expect(check(deps, OPTIONS)).resolves.toEqual({ results: [], errors: [], noTestsFound: true, interrupted: false });
  });

  it('keeps an artifact whose derived test path misses testMatch out of artifact findings', async () => {
    const { deps } = createScenario({
      config: createConfig({ testMatch: ['ui/**/*.test.md'] }),
      discoverTestFiles: async ({ testMatch }) => {
        if (testMatch[0] === 'ui/**/*.test.md') return [];
        if (testMatch[0] === '**/*.ambercast.plan.json') return ['other/place.ambercast.plan.json'];
        if (testMatch[0] === '**/*.ambercast.grounding.json') return [];
        throw new Error(`Unexpected test-match pattern: ${testMatch[0]}`);
      },
    });

    await expect(check(deps, OPTIONS)).resolves.toEqual({
      results: [], errors: [], noTestsFound: true, interrupted: false,
    });
  });

  it.each([
    ['plan', 'removed.ambercast.plan.json', 'orphaned-plan'],
    ['grounding', 'removed.ambercast.grounding.json', 'orphaned-grounding'],
  ] as const)('enumerates orphaned %ss without configured ignores before judging their virtual paths', async (
    _artifact,
    artifactFile,
    status,
  ) => {
    const orphanPath = `${TEST_DIR}/removed.test.md`;
    const planArtifact = artifactFile.endsWith('.ambercast.plan.json');
    const discoverTestFiles = vi.fn<CheckDeps['discoverTestFiles']>(async ({ testMatch, testIgnore: _testIgnore }) => {
      const expectedPattern = planArtifact
        ? '**/*.ambercast.plan.json'
        : '**/*.ambercast.grounding.json';
      return testMatch[0] === expectedPattern ? [artifactFile] : [];
    });
    const { storage, layout, deps } = createScenario({
      config: createConfig({ testIgnore: DEFAULT_RAW_CONFIG.testIgnore }),
      discoverTestFiles,
    });
    await storage.writeText(planArtifact ? layout.planPathFor(orphanPath) : layout.groundingPathFor(orphanPath), '{}');

    const outcome = await check(deps, OPTIONS);

    expect(discoverTestFiles).toHaveBeenCalledWith({
      testDir: TEST_DIR,
      testMatch: [planArtifact ? '**/*.ambercast.plan.json' : '**/*.ambercast.grounding.json'],
      testIgnore: [],
    });
    expect(outcome.results).toEqual([expect.objectContaining({ id: orphanPath, status })]);
  });

  it('keeps the default .runs ignore during virtual test-path judgment', async () => {
    const orphanPath = `${RUNS_DIR}/removed.test.md`;
    const discoverTestFiles = vi.fn<CheckDeps['discoverTestFiles']>(async ({ testMatch, testIgnore }) => (
      testMatch[0] === '**/*.ambercast.plan.json' && testIgnore.length === 0
        ? ['.runs/removed.ambercast.plan.json']
        : []
    ));
    const { storage, layout, deps } = createScenario({
      config: createConfig({ testIgnore: DEFAULT_RAW_CONFIG.testIgnore }),
      discoverTestFiles,
    });
    await storage.writeText(layout.planPathFor(orphanPath), '{}');

    await expect(check(deps, OPTIONS)).resolves.toEqual({ results: [], errors: [], noTestsFound: true, interrupted: false });
    expect(discoverTestFiles).toHaveBeenCalledWith({
      testDir: TEST_DIR,
      testMatch: ['**/*.ambercast.plan.json'],
      testIgnore: [],
    });
  });

  it.each([
    ['plan', '.ambercast.plan.json'],
    ['grounding', '.ambercast.grounding.json'],
  ] as const)('reports an inverse-incapable %s artifact as invalid-artifact-name', async (_kind, artifactName) => {
    const artifactPath = `${TEST_DIR}/${artifactName}`;
    const { deps } = createScenario({
      discoverTestFiles: createDiscovery(
        [],
        artifactName.endsWith('.plan.json') ? [artifactName] : [],
        artifactName.endsWith('.grounding.json') ? [artifactName] : [],
      ),
    });

    await expect(check(deps, OPTIONS)).resolves.toEqual(expect.objectContaining({
      results: [{
        id: artifactPath,
        file: artifactPath,
        status: 'invalid-artifact-name',
        reason: 'The artifact name could not be inverse-derived into a corresponding test path.',
        artifactFile: artifactPath,
      }],
      errors: [],
      noTestsFound: false,
      interrupted: false,
    }));
  });

  it('orders an invalid plan artifact before an ordinary orphaned plan', async () => {
    const invalidArtifact = `${TEST_DIR}/.ambercast.plan.json`;
    const orphanPath = `${TEST_DIR}/orphan.test.md`;
    const { deps } = createScenario({
      discoverTestFiles: createDiscovery([], ['.ambercast.plan.json', 'orphan.ambercast.plan.json']),
    });

    const outcome = await check(deps, OPTIONS);

    expect(outcome.results).toEqual([
      expect.objectContaining({ id: invalidArtifact, status: 'invalid-artifact-name', artifactFile: invalidArtifact }),
      expect.objectContaining({ id: orphanPath, status: 'orphaned-plan' }),
    ]);
  });

  it('retains an invalid plan artifact when a pre-aborted manageable artifact latches interruption', async () => {
    const controller = new AbortController();
    controller.abort();
    const invalidArtifact = `${TEST_DIR}/.ambercast.plan.json`;
    const pendingPath = `${TEST_DIR}/pending.test.md`;
    const { deps } = createScenario({
      signal: controller.signal,
      discoverTestFiles: createDiscovery([], ['.ambercast.plan.json', 'pending.ambercast.plan.json']),
    });

    const outcome = await check(deps, OPTIONS);

    expect(outcome.results).toEqual([
      expect.objectContaining({ id: invalidArtifact, status: 'invalid-artifact-name', artifactFile: invalidArtifact }),
      { id: pendingPath, file: pendingPath, status: 'skipped' },
    ]);
    expect(outcome.interrupted).toBe(true);
  });

  it('orders an invalid grounding artifact before an ordinary orphaned grounding', async () => {
    const invalidArtifact = `${TEST_DIR}/.ambercast.grounding.json`;
    const orphanPath = `${TEST_DIR}/orphan.test.md`;
    const { deps } = createScenario({
      discoverTestFiles: createDiscovery([], [], ['.ambercast.grounding.json', 'orphan.ambercast.grounding.json']),
    });

    const outcome = await check(deps, OPTIONS);

    expect(outcome.results).toEqual([
      expect.objectContaining({ id: invalidArtifact, status: 'invalid-artifact-name', artifactFile: invalidArtifact }),
      expect.objectContaining({ id: orphanPath, status: 'orphaned-grounding' }),
    ]);
  });

  it('reports every repeated inverse-incapable plan artifact without tracker registration', async () => {
    const invalidArtifact = `${TEST_DIR}/.ambercast.plan.json`;
    const orphanPath = `${TEST_DIR}/orphan.test.md`;
    const addDiscovered = vi.spyOn(BatchInterruptionTracker.prototype, 'addDiscovered');
    const { deps } = createScenario({
      discoverTestFiles: createDiscovery([], [
        '.ambercast.plan.json',
        'orphan.ambercast.plan.json',
        '.ambercast.plan.json',
      ]),
    });

    const outcome = await check(deps, OPTIONS);

    expect(outcome.results).toEqual([
      expect.objectContaining({ id: invalidArtifact, status: 'invalid-artifact-name', artifactFile: invalidArtifact }),
      expect.objectContaining({ id: invalidArtifact, status: 'invalid-artifact-name', artifactFile: invalidArtifact }),
      expect.objectContaining({ id: orphanPath, status: 'orphaned-plan' }),
    ]);
    expect(addDiscovered).toHaveBeenCalledExactlyOnceWith(
      `plan:1:${orphanPath.replace('.test.md', '.ambercast.plan.json')}`,
      orphanPath,
    );
  });

  it('maps an invalid-artifact-name-only outcome to exit 4', async () => {
    const artifactPath = `${TEST_DIR}/.ambercast.plan.json`;
    const { deps } = createScenario({ discoverTestFiles: createDiscovery([], ['.ambercast.plan.json']) });

    const outcome = await check(deps, OPTIONS);

    expect(buildCheckReport({
      startedAt: '2026-08-24T00:00:00Z', durationMs: 1, options: OPTIONS, outcome,
    }).exitCode).toBe(4);
    expect(outcome.results).toEqual([expect.objectContaining({ id: artifactPath, status: 'invalid-artifact-name' })]);
  });

  it('records a plan read rejection as a case-scoped FS_IO_ERROR', async () => {
    const testPath = `${TEST_DIR}/plan-read.test.md`;
    const { storage, layout, deps } = createScenario();
    await storage.writeText(testPath, PROMPT);
    await writePlan(storage, layout, testPath);
    const readText = vi.fn(async (path: string) => {
      if (path === layout.planPathFor(testPath)) {
        throw new Error('plan read failed');
      }
      return storage.readText(path);
    });

    await expect(check({ ...deps, storage: { readText, readTextSnapshotIfExists: storage.readTextSnapshotIfExists, exists: storage.exists, listDirectories: vi.fn(async () => []), realPath: vi.fn(async () => undefined) } }, { ...OPTIONS, files: [testPath] }))
      .resolves.toMatchObject({
        results: [],
        errors: [{ file: testPath, error: { kind: 'fs-io-error' } }],
        noTestsFound: false,
      });
  });

  it('records a prompt read rejection as a case-scoped FS_IO_ERROR', async () => {
    const testPath = `${TEST_DIR}/prompt-read.test.md`;
    const { storage, layout, deps } = createScenario();
    await storage.writeText(testPath, PROMPT);
    await writePlan(storage, layout, testPath);
    const readText = vi.fn(async (path: string) => {
      if (path === testPath) {
        throw new Error('prompt read failed');
      }
      return storage.readText(path);
    });

    await expect(check({ ...deps, storage: { readText, readTextSnapshotIfExists: storage.readTextSnapshotIfExists, exists: storage.exists, listDirectories: vi.fn(async () => []), realPath: vi.fn(async () => undefined) } }, { ...OPTIONS, files: [testPath] }))
      .resolves.toMatchObject({
        results: [],
        errors: [{ file: testPath, error: { kind: 'fs-io-error' } }],
        noTestsFound: false,
      });
  });

  it.each([
    ['test selection', 1],
    ['plan orphan scan', 2],
    ['grounding orphan scan', 3],
  ] as const)('propagates a %s discovery rejection as a run-scoped failure', async (_name, rejectedCall) => {
    let calls = 0;
    const { deps } = createScenario({
      discoverTestFiles: async () => {
        calls += 1;
        if (calls === rejectedCall) {
          throw new Error('test directory is unreadable');
        }
        return [];
      },
    });

    await expect(check(deps, OPTIONS)).rejects.toThrow('test directory is unreadable');
  });

  it('turns a pre-aborted selected occurrence into a pending skipped row and suppresses orphan discovery', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    const { deps } = createScenario({ signal: controller.signal });
    const selectedPath = `${TEST_DIR}/login.test.md`;

    await expect(check(deps, { ...OPTIONS, files: [selectedPath] })).resolves.toEqual({
      results: [{ id: selectedPath, file: selectedPath, status: 'skipped' }],
      errors: [],
      noTestsFound: false,
      interrupted: true,
    });
  });

  it('does not inspect orphan phases once pre-aborted selected work has latched interruption', async () => {
    const selectedPath = `${TEST_DIR}/selected.test.md`;
    const orphanedPlanPath = `${TEST_DIR}/deleted-plan.test.md`;
    const orphanedGroundingPath = `${TEST_DIR}/deleted-grounding.test.md`;
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    const { storage, layout, deps } = createScenario({
      signal: controller.signal,
      discoverTestFiles: createDiscovery(
        [],
        ['deleted-plan.ambercast.plan.json'],
        ['deleted-grounding.ambercast.grounding.json'],
      ),
    });
    await storage.writeText(selectedPath, PROMPT);
    await writePlan(storage, layout, selectedPath);
    await storage.writeText(layout.planPathFor(orphanedPlanPath), '{}');
    await storage.writeText(layout.groundingPathFor(orphanedGroundingPath), '{}');

    const outcome = await check(deps, { ...OPTIONS, files: [selectedPath] });

    expect(outcome.results).toEqual([{ id: selectedPath, file: selectedPath, status: 'skipped' }]);
    expect(outcome.errors).toEqual([]);
    expect(outcome.noTestsFound).toBe(false);
    expect(outcome.interrupted).toBe(true);
  });

  it('retains completed findings and stops before a later stale file after cancellation', async () => {
    const freshPath = `${TEST_DIR}/fresh.test.md`;
    const stalePath = `${TEST_DIR}/stale.test.md`;
    const controller = new AbortController();
    const { storage, layout, deps } = createScenario({ signal: controller.signal });
    await storage.writeText(freshPath, PROMPT);
    const freshPlanDocument = await writePlan(storage, layout, freshPath);
    await writeGrounding(storage, layout, freshPath, freshPlanDocument);
    await storage.writeText(stalePath, PROMPT);
    await writePlan(storage, layout, stalePath, freshPlan(`${PROMPT}changed`));
    const readText = vi.fn(async (path: string) => {
      const content = await storage.readText(path);
      if (path === freshPath) {
        controller.abort(new Error('stop after fresh'));
      }
      return content;
    });

    await expect(check({ ...deps, storage: { readText, readTextSnapshotIfExists: storage.readTextSnapshotIfExists, exists: storage.exists, listDirectories: vi.fn(async () => []), realPath: vi.fn(async () => undefined) } }, {
      ...OPTIONS,
      files: [freshPath, stalePath],
    })).resolves.toMatchObject({
      results: [{ id: freshPath, status: 'fresh' }, { id: stalePath, status: 'skipped' }],
      errors: [],
      noTestsFound: false,
    });
  });

  it.each(['stale', 'missing-plan', 'orphaned-plan', 'orphaned-grounding'] as const)(
    'keeps %s exclusively in results rather than case errors',
    async (status) => {
      const testPath = `${TEST_DIR}/${status}.test.md`;
      const { storage, layout, deps } = createScenario();
      let options: CheckOptions = { ...OPTIONS, files: [testPath] };
      let caseDeps = deps;

      if (status === 'stale') {
        await storage.writeText(testPath, PROMPT);
        await writePlan(storage, layout, testPath, freshPlan(`${PROMPT}changed`));
      } else if (status === 'missing-plan') {
        await storage.writeText(testPath, PROMPT);
      } else if (status === 'orphaned-plan') {
        await storage.writeText(layout.planPathFor(testPath), '{}');
        options = OPTIONS;
        caseDeps = { ...deps, discoverTestFiles: createDiscovery([], [`${status}.ambercast.plan.json`]) };
      } else {
        await storage.writeText(layout.groundingPathFor(testPath), '{}');
        options = OPTIONS;
        caseDeps = { ...deps, discoverTestFiles: createDiscovery([], [], [`${status}.ambercast.grounding.json`]) };
      }

      await expect(check(caseDeps, options)).resolves.toMatchObject({
        results: [{ id: testPath, status }],
        errors: [],
      });
    },
  );

  it.each([
    ['plan', ['first.ambercast.plan.json', 'second.ambercast.plan.json'], [], `${TEST_DIR}/first.test.md`, `${TEST_DIR}/second.test.md`, 'orphaned-plan'],
    ['grounding', [], ['first.ambercast.grounding.json', 'second.ambercast.grounding.json'], `${TEST_DIR}/first.test.md`, `${TEST_DIR}/second.test.md`, 'orphaned-grounding'],
  ] as const)('stops the %s orphan loop after an interrupted inspection without further storage reads', async (_phase, plans, groundings, first, second, status) => {
    const controller = new AbortController();
    const storage = createInMemoryStorage();
    const exists = vi.fn(async (path: string) => {
      if (path === first) controller.abort(new Error('stop'));
      return false;
    });
    const { deps } = createScenario({
      signal: controller.signal,
      storage: { ...storage, exists },
      discoverTestFiles: createDiscovery([], plans, groundings),
    });

    const outcome = await check(deps, OPTIONS);

    expect(outcome.results).toEqual([
      expect.objectContaining({ id: first, status }),
      { id: second, file: second, status: 'skipped' },
    ]);
    expect(exists).toHaveBeenCalledOnce();
    expect(exists).toHaveBeenCalledWith(first);
    expect(outcome.interrupted).toBe(true);
  });

  it.each([
    ['fresh with cold grounding', 'cold'],
    ['fresh with updated grounding', 'updated'],
    ['stale plan', 'stale'],
    ['missing plan', 'missing'],
    ['orphaned plan', 'orphaned-plan'],
    ['orphaned grounding', 'orphaned-grounding'],
  ] as const)('never writes storage during %s inspection', async (_name, scenario) => {
    const backing = createInMemoryStorage();
    const layout = createLayoutResolver({ testDir: TEST_DIR, runsDir: RUNS_DIR });
    const writes = { text: 0, binary: 0, directory: 0 };
    const storage = {
      ...backing,
      async writeText(path: string, text: string): Promise<void> {
        writes.text += 1;
        return backing.writeText(path, text);
      },
      async writeBinary(path: string, bytes: Uint8Array): Promise<void> {
        writes.binary += 1;
        return backing.writeBinary(path, bytes);
      },
      async ensureDir(path: string): Promise<void> {
        writes.directory += 1;
        return backing.ensureDir(path);
      },
    };
    const testPath = `${TEST_DIR}/readonly.test.md`;
    let plan: PlanDocument | undefined;
    let discoverTestFiles = createDiscovery();

    if (scenario === 'cold' || scenario === 'updated' || scenario === 'stale') {
      await backing.writeText(testPath, PROMPT);
      plan = await writePlan(backing, layout, testPath);
    } else if (scenario === 'missing') {
      await backing.writeText(testPath, PROMPT);
    }

    if (scenario === 'cold') {
      if (plan === undefined) {
        throw new Error('Cold-grounding fixtures need a plan.');
      }
      await writeGrounding(backing, layout, testPath, plan);
    } else if (scenario === 'updated') {
      if (plan === undefined) {
        throw new Error('Updated-grounding fixtures need a plan.');
      }
      await writeGrounding(backing, layout, testPath, plan, {
        step: { kind: 'element', locator: { strategy: 'accessibility', role: 'button', name: 'Submit' }, fingerprint: { algorithm: 'a11y-neighborhood-v2', hash: 'a'.repeat(64) }, intentDigest: 'b'.repeat(64), provenance: 'ai-proposed' },
      });
    } else if (scenario === 'stale') {
      await backing.writeText(layout.planPathFor(testPath), JSON.stringify(freshPlan(), null, 4));
    } else if (scenario === 'missing') {
      // The fixture intentionally has no companion plan.
    } else if (scenario === 'orphaned-plan') {
      await backing.writeText(layout.planPathFor(`${TEST_DIR}/deleted.test.md`), '{}');
      discoverTestFiles = createDiscovery([], ['deleted.ambercast.plan.json']);
    } else {
      await backing.writeText(layout.groundingPathFor(`${TEST_DIR}/deleted.test.md`), '{}');
      discoverTestFiles = createDiscovery([], [], ['deleted.ambercast.grounding.json']);
    }
    writes.text = 0;
    writes.binary = 0;
    writes.directory = 0;

    await check({
      storage,
      layout,
      discoverTestFiles,
      config: createConfig(),
    }, scenario.startsWith('orphaned') ? OPTIONS : { ...OPTIONS, files: [testPath] });

    expect(writes).toEqual({ text: 0, binary: 0, directory: 0 });
  });

  it('pins the read-only CheckDeps dependency surface at compile time', () => {
    expectTypeOf<CheckDeps['storage']>().toEqualTypeOf<ReadStorageAdapter>();
    expectTypeOf<CheckDeps['layout']>().toEqualTypeOf<LayoutResolver>();
    expectTypeOf<CheckDeps['discoverTestFiles']>().toEqualTypeOf<
      (config: {
        readonly testDir: string;
        readonly testMatch: readonly string[];
        readonly testIgnore: readonly string[];
      }) => Promise<readonly string[]>
    >();
    expectTypeOf<CheckDeps['config']>().toEqualTypeOf<
      Pick<ResolvedConfig, 'testDir' | 'testMatch' | 'testIgnore' | 'targets' | 'defaultTarget' | 'grounding'>
    >();
    expectTypeOf<CheckDeps['signal']>().toEqualTypeOf<AbortSignal | undefined>();
    expectTypeOf<keyof CheckDeps>().toEqualTypeOf<
      'storage' | 'layout' | 'discoverTestFiles' | 'config' | 'signal'
    >();
  });
});

describe('check grounding lifecycle integration', () => {
  it.each([
    ['missing', 'missing-grounding', 'The grounding cache does not exist.'],
    ['invalid JSON', 'invalid-grounding', 'The grounding cache is not valid or does not match the grounding schema.'],
    ['schema-invalid JSON', 'invalid-grounding', 'The grounding cache is not valid or does not match the grounding schema.'],
    ['a mismatched plan digest', 'stale-grounding', 'The grounding cache does not match the current plan.'],
    ['noncanonical coverage claim', 'invalid-grounding', 'The grounding cache is not valid or does not match the grounding schema.'],
  ] as const)('routes committed %s grounding through the full check usecase', async (kind, status, reason) => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/committed-${kind}.test.md`;
    await storage.writeText(testPath, PROMPT);
    const plan = await writePlan(storage, layout, testPath);
    const groundingPath = layout.groundingPathFor(testPath);
    if (kind === 'invalid JSON') await storage.writeText(groundingPath, '{not JSON');
    if (kind === 'schema-invalid JSON') await storage.writeText(groundingPath, '{"schemaVersion":999}');
    if (kind === 'a mismatched plan digest') await writeGrounding(storage, layout, testPath, plan, {}, 'b'.repeat(64));
    if (kind === 'noncanonical coverage claim') await storage.writeText(groundingPath, JSON.stringify({
      schemaVersion: 1,
      planDigest: computePlanDigest(plan),
      entries: {
        'reach-dashboard': {
          kind: 'ai',
          trace: {
            events: [],
            verification: [{ type: 'assert', check: 'text-visible', text: 'Dashboard' }],
            verificationCoverage: { 'dashboard-reached': 0 },
          },
        },
      },
    }, null, 4));

    const outcome = await check(deps, { ...OPTIONS, files: [testPath] });
    const row = outcome.results.find((result) => result.id === testPath);

    expect(outcome.results.filter((result) => result.id === testPath)).toHaveLength(1);
    expect(row).toMatchObject({ id: testPath, status, reason });
    if (status === 'missing-grounding') {
      expect(row).not.toHaveProperty('groundingFile');
    } else {
      expect(row).toMatchObject({ groundingFile: groundingPath });
    }
    expect(outcome.errors).toEqual([]);
    const report = buildCheckReport({
      startedAt: '2026-08-24T00:00:00Z', durationMs: 1, options: OPTIONS, outcome,
    });
    expect(report.exitCode).toBe(4);
    expect(report.envelope.summary).toEqual({ total: 1, passed: 0, failed: 1, errored: 0, skipped: 0 });
  });

  it.each([
    ['empty entries', {}],
    ['non-empty entries', {
      'click-submit': { kind: 'element', locator: { strategy: 'accessibility', role: 'button', name: 'Submit' }, fingerprint: { algorithm: 'a11y-neighborhood-v2', hash: 'a'.repeat(64) }, intentDigest: 'b'.repeat(64), provenance: 'ai-proposed' },
    }],
  ] as const)('keeps committed matching grounding with %s fresh', async (_name, entries) => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/committed-valid-${_name}.test.md`;
    await storage.writeText(testPath, PROMPT);
    const plan = await writePlan(storage, layout, testPath);
    await writeGrounding(storage, layout, testPath, plan, entries as GroundingDocument['entries']);

    await expect(check(deps, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{ id: testPath, status: 'fresh' }], errors: [],
    });
  });

  it.each(['missing', 'invalid', 'stale'] as const)('collapses uncommitted %s grounding without leaking its cause', async (kind) => {
    const { storage, layout, deps } = createScenario({
      config: createConfig({ grounding: { repositoryPolicy: 'uncommitted', localWriteBack: 'auto' } }),
    });
    const testPath = `${TEST_DIR}/uncommitted-${kind}.test.md`;
    await storage.writeText(testPath, PROMPT);
    const plan = await writePlan(storage, layout, testPath);
    if (kind === 'invalid') await storage.writeText(layout.groundingPathFor(testPath), '{not JSON');
    if (kind === 'stale') await writeGrounding(storage, layout, testPath, plan, {}, 'b'.repeat(64));

    const outcome = await check(deps, { ...OPTIONS, files: [testPath] });
    const row = outcome.results.find((result) => result.id === testPath);

    expect(outcome.results.filter((result) => result.id === testPath)).toHaveLength(1);
    expect(row).toMatchObject({
      id: testPath,
      status: 'fresh-without-grounding',
      reason: 'The plan is fresh; a grounding cache is not required by this project\'s repository policy.',
    });
    expect(row).not.toHaveProperty('groundingFile');
    expect(buildCheckReport({
      startedAt: '2026-08-24T00:00:00Z', durationMs: 1, options: OPTIONS, outcome,
    }).exitCode).toBe(0);
  });

  it.each(['empty entries', 'non-empty entries'] as const)('keeps uncommitted matching grounding with %s fresh', async (kind) => {
    const { storage, layout, deps } = createScenario({
      config: createConfig({ grounding: { repositoryPolicy: 'uncommitted', localWriteBack: 'auto' } }),
    });
    const testPath = `${TEST_DIR}/uncommitted-valid-${kind}.test.md`;
    await storage.writeText(testPath, PROMPT);
    const plan = await writePlan(storage, layout, testPath);
    await writeGrounding(storage, layout, testPath, plan, kind === 'empty entries' ? {} : {
      'click-submit': { kind: 'element', locator: { strategy: 'accessibility', role: 'button', name: 'Submit' }, fingerprint: { algorithm: 'a11y-neighborhood-v2', hash: 'a'.repeat(64) }, intentDigest: 'b'.repeat(64), provenance: 'ai-proposed' },
    } as GroundingDocument['entries']);

    await expect(check(deps, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{ id: testPath, status: 'fresh' }], errors: [],
    });
  });

  it.each([
    ['stale', 'stale'],
    ['missing-plan', 'missing-plan'],
    ['schema-invalid', 'stale'],
  ] as const)('does not inspect grounding for a %s plan', async (kind, status) => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/no-grounding-${kind}.test.md`;
    const groundingPath = layout.groundingPathFor(testPath);
    await storage.writeText(testPath, PROMPT);
    if (kind === 'stale') await writePlan(storage, layout, testPath, freshPlan(`${PROMPT}changed`));
    if (kind === 'schema-invalid') await storage.writeText(layout.planPathFor(testPath), '{"schemaVersion":999}');
    const exists = vi.fn(async (path: string) => {
      if (path === groundingPath) throw new Error('stale and missing plans must not inspect grounding');
      return storage.exists(path);
    });
    const readText = vi.fn(async (path: string) => {
      if (path === groundingPath) throw new Error('stale and missing plans must not read grounding');
      return storage.readText(path);
    });

    await expect(check({ ...deps, storage: { exists, readText, readTextSnapshotIfExists: storage.readTextSnapshotIfExists, listDirectories: vi.fn(async () => []), realPath: vi.fn(async () => undefined) } }, { ...OPTIONS, files: [testPath] })).resolves.toMatchObject({
      results: [{ id: testPath, status }], errors: [],
    });
    expect(exists).not.toHaveBeenCalledWith(groundingPath);
    expect(readText).not.toHaveBeenCalledWith(groundingPath);
  });

  it('emits exactly one grounding-derived row for each fresh selected occurrence', async () => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/duplicate-grounding.test.md`;
    await storage.writeText(testPath, PROMPT);
    await writePlan(storage, layout, testPath);
    const groundingPathFor = vi.spyOn(layout, 'groundingPathFor');

    const outcome = await check(deps, { ...OPTIONS, files: [testPath, testPath] });
    const rows = outcome.results.filter((result) => result.id === testPath);

    expect(rows).toHaveLength(2);
    expect(rows).toEqual([
      expect.objectContaining({ status: 'missing-grounding' }),
      expect.objectContaining({ status: 'missing-grounding' }),
    ]);
    expect(groundingPathFor).toHaveBeenCalledTimes(2);
    expect(groundingPathFor).toHaveBeenNthCalledWith(1, testPath);
    expect(groundingPathFor).toHaveBeenNthCalledWith(2, testPath);
  });

  it('routes a grounding read failure to the file error without a fallback fresh row', async () => {
    const { storage, layout, deps } = createScenario();
    const testPath = `${TEST_DIR}/grounding-read-failure.test.md`;
    const laterPath = `${TEST_DIR}/later-valid-grounding.test.md`;
    await storage.writeText(testPath, PROMPT);
    await storage.writeText(laterPath, PROMPT);
    await writePlan(storage, layout, testPath);
    const laterPlan = await writePlan(storage, layout, laterPath);
    await writeGrounding(storage, layout, laterPath, laterPlan);
    const groundingPath = layout.groundingPathFor(testPath);
    const exists = vi.fn(async (path: string) => path === groundingPath || storage.exists(path));
    const readText = vi.fn(async (path: string) => {
      if (path === groundingPath) throw new Error('grounding read failure');
      return storage.readText(path);
    });

    const outcome = await check({ ...deps, storage: { exists, readText, readTextSnapshotIfExists: storage.readTextSnapshotIfExists, listDirectories: vi.fn(async () => []), realPath: vi.fn(async () => undefined) } }, {
      ...OPTIONS,
      files: [testPath, laterPath],
    });

    expect(outcome.errors).toEqual([expect.objectContaining({ file: testPath, error: expect.objectContaining({ kind: 'fs-io-error' }) })]);
    expect(outcome.results).not.toContainEqual(expect.objectContaining({ id: testPath }));
    expect(outcome.results).toContainEqual(expect.objectContaining({ id: laterPath, status: 'fresh' }));
  });
});

describe('check interruption contract', () => {
  it('retains raw-abort phase continuation for an empty selected phase and reports the final interruption fact', async () => {
    const controller = new AbortController();
    controller.abort();
    const { deps } = createScenario({ signal: controller.signal, discoverTestFiles: createDiscovery([], [], ['orphan.ambercast.grounding.json']) });

    const outcome = await check(deps, OPTIONS);

    expect(outcome.interrupted).toBe(true);
    expect(outcome.noTestsFound).toBe(false);
    expect(outcome.results).toEqual([expect.objectContaining({ status: 'skipped', id: expect.any(String), file: expect.any(String) })]);
  });

  it.each([
    ['pre-aborted empty selection and empty plan still inspect grounding', [], [], ['deleted.ambercast.grounding.json'], ['tests', 'plans', 'grounding'], false, true],
    ['pre-aborted empty plan and grounding stay a genuine zero match', [], [], [], ['tests', 'plans', 'grounding'], true, false],
    ['latched plan work suppresses grounding discovery', [], ['deleted.ambercast.plan.json'], ['deleted.ambercast.grounding.json'], ['tests', 'plans'], false, true],
  ] as const)('%s with exact phase calls and noTestsFound result', async (_name, tests, plans, groundings, expectedCalls, noTestsFound, interrupted) => {
    const controller = new AbortController();
    controller.abort();
    const calls: string[] = [];
    const discoverTestFiles = vi.fn<CheckDeps['discoverTestFiles']>(async ({ testMatch }) => {
      if (testMatch[0] === '**/*.test.md') { calls.push('tests'); return tests; }
      if (testMatch[0] === '**/*.ambercast.plan.json') { calls.push('plans'); return plans; }
      calls.push('grounding');
      return groundings;
    });
    const { deps } = createScenario({ signal: controller.signal, discoverTestFiles });

    const outcome = await check(deps, OPTIONS);

    expect(calls).toEqual(expectedCalls);
    expect(outcome.noTestsFound).toBe(noTestsFound);
    expect(outcome.interrupted).toBe(interrupted);
  });

  it('atomically registers every grounding response before evaluating an abort and keeps each skipped identity ordered', async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const discoverTestFiles = vi.fn<CheckDeps['discoverTestFiles']>(async ({ testMatch }) => {
      if (testMatch[0] === '**/*.test.md') { calls.push('tests'); return []; }
      if (testMatch[0] === '**/*.ambercast.plan.json') { calls.push('plans'); return []; }
      calls.push('grounding');
      controller.abort();
      return ['first.ambercast.grounding.json', 'second.ambercast.grounding.json'];
    });
    const { deps } = createScenario({ signal: controller.signal, discoverTestFiles });

    const outcome = await check(deps, OPTIONS);

    expect(calls).toEqual(['tests', 'plans', 'grounding']);
    expect(outcome.interrupted).toBe(true);
    expect(outcome.results).toEqual([
      expect.objectContaining({ id: `${TEST_DIR}/first.test.md`, status: 'skipped' }),
      expect.objectContaining({ id: `${TEST_DIR}/second.test.md`, status: 'skipped' }),
    ]);
  });

  it('keeps healthy plan and grounding inspections terminal without emitting rows or suppressing grounding discovery', async () => {
    const calls: string[] = [];
    const exists = vi.fn(async () => true);
    const discoverTestFiles = vi.fn<CheckDeps['discoverTestFiles']>(async ({ testMatch }) => {
      if (testMatch[0] === '**/*.test.md') { calls.push('tests'); return []; }
      if (testMatch[0] === '**/*.ambercast.plan.json') { calls.push('plans'); return ['healthy.ambercast.plan.json']; }
      calls.push('grounding');
      return ['healthy.ambercast.grounding.json'];
    });
    const { deps } = createScenario({ storage: { ...createInMemoryStorage(), exists }, discoverTestFiles });

    const outcome = await check(deps, OPTIONS);

    expect(calls).toEqual(['tests', 'plans', 'grounding']);
    expect(exists).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({ results: [], errors: [], noTestsFound: true, interrupted: false });
  });

  it('retains plan and grounding orphan rows for one identity while summarizing it once', async () => {
    const identity = `${TEST_DIR}/deleted.test.md`;
    const { deps } = createScenario({
      discoverTestFiles: createDiscovery([], ['deleted.ambercast.plan.json'], ['deleted.ambercast.grounding.json']),
    });

    const outcome = await check(deps, OPTIONS);
    const report = buildCheckReport({
      startedAt: '2026-08-17T00:00:00Z', durationMs: 1, options: { allowEmpty: false, list: false }, outcome,
    });

    expect(outcome.results).toEqual([
      expect.objectContaining({ id: identity, status: 'orphaned-plan' }),
      expect.objectContaining({ id: identity, status: 'orphaned-grounding' }),
    ]);
    expect(report.envelope.summary).toEqual({ total: 1, passed: 0, failed: 1, errored: 0, skipped: 0 });
  });

  it('keeps a terminal orphan and a pending same-identity sibling as separate rows, then promotes their summary to skipped', async () => {
    const controller = new AbortController();
    const identity = `${TEST_DIR}/deleted.test.md`;
    const calls: string[] = [];
    const exists = vi.fn(async () => {
      controller.abort();
      return false;
    });
    const discoverTestFiles = vi.fn<CheckDeps['discoverTestFiles']>(async ({ testMatch }) => {
      if (testMatch[0] === '**/*.test.md') { calls.push('tests'); return []; }
      if (testMatch[0] === '**/*.ambercast.plan.json') { calls.push('plans'); return ['deleted.ambercast.plan.json', 'deleted.ambercast.plan.json']; }
      calls.push('grounding');
      throw new Error('grounding discovery must be suppressed after interruption');
    });
    const { deps } = createScenario({ signal: controller.signal, storage: { ...createInMemoryStorage(), exists }, discoverTestFiles });

    const outcome = await check(deps, OPTIONS);
    const report = buildCheckReport({
      startedAt: '2026-08-17T00:00:00Z', durationMs: 1, options: { allowEmpty: false, list: false }, outcome,
    });

    expect(calls).toEqual(['tests', 'plans']);
    expect(exists).toHaveBeenCalledOnce();
    expect(outcome.results).toEqual([
      expect.objectContaining({ id: identity, status: 'orphaned-plan' }),
      { id: identity, file: identity, status: 'skipped' },
    ]);
    expect(outcome.interrupted).toBe(true);
    expect(report.exitCode).toBe(3);
    expect(report.envelope.summary).toEqual({ total: 1, passed: 0, failed: 0, errored: 0, skipped: 1 });
    expect(report.envelope.errors).toEqual([expect.objectContaining({ scope: 'run', code: 'INTERRUPTED' })]);
  });

  it('retains a selected case error and a later orphan finding with the same public identity, then summarizes that identity once as errored', async () => {
    const testPath = `${TEST_DIR}/same.test.md`;
    const { storage, layout, deps } = createScenario({
      discoverTestFiles: createDiscovery([], ['same.ambercast.plan.json']),
    });
    await storage.writeText(testPath, PROMPT);
    await storage.writeText(layout.planPathFor(testPath), '{invalid JSON');

    const readText = vi.fn(async (path: string) => {
      if (path === layout.planPathFor(testPath)) throw new Error('read failure');
      return storage.readText(path);
    });
    const exists = vi.fn(async (path: string) => path === layout.planPathFor(testPath));
    const outcome = await check({ ...deps, storage: { readText, readTextSnapshotIfExists: storage.readTextSnapshotIfExists, exists, listDirectories: vi.fn(async () => []), realPath: vi.fn(async () => undefined) } }, { ...OPTIONS, files: [testPath] });

    expect(outcome.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: testPath, status: 'orphaned-plan' }),
    ]));
    expect(outcome.errors).toEqual(expect.arrayContaining([expect.objectContaining({ file: testPath })]));
  });

  it('retains the terminal selected result, skips only its pending selected suffix, and suppresses later orphan discovery after abort during selected work', async () => {
    const controller = new AbortController();
    const first = `${TEST_DIR}/first.test.md`;
    const second = `${TEST_DIR}/second.test.md`;
    const storage = createInMemoryStorage();
    const exists = vi.fn(async (path: string) => {
      if (path === `${TEST_DIR}/first.ambercast.plan.json`) {
        controller.abort();
      }
      return false;
    });
    const discover = vi.fn<CheckDeps['discoverTestFiles']>(async () => {
      throw new Error('later orphan discovery must be suppressed');
    });
    const { deps } = createScenario({ signal: controller.signal, storage: { ...storage, exists }, discoverTestFiles: discover });

    const outcome = await check(deps, { ...OPTIONS, files: [first, second] });

    expect(outcome.results).toEqual([
      expect.objectContaining({ id: first, status: 'missing-plan' }),
      { id: second, file: second, status: 'skipped' },
    ]);
    expect(exists).toHaveBeenCalledTimes(1);
    expect(discover).not.toHaveBeenCalled();
    expect(outcome.interrupted).toBe(true);
  });

  it('keeps the selected grounding inspection terminal and skips its pending selected suffix when abort arrives during it', async () => {
    const controller = new AbortController();
    const first = `${TEST_DIR}/first-grounding.test.md`;
    const second = `${TEST_DIR}/second-grounding.test.md`;
    const { storage, layout, deps } = createScenario({ signal: controller.signal });
    await storage.writeText(first, PROMPT);
    await storage.writeText(second, PROMPT);
    const firstPlan = await writePlan(storage, layout, first);
    await writeGrounding(storage, layout, first, firstPlan);
    await writePlan(storage, layout, second);
    const groundingPathFor = vi.fn((file: string) => {
      const groundingPath = layout.groundingPathFor(file);
      if (file === first) controller.abort();
      return groundingPath;
    });

    const outcome = await check({ ...deps, layout: { ...layout, groundingPathFor } }, { ...OPTIONS, files: [first, second] });

    expect(groundingPathFor).toHaveBeenCalledWith(first);
    expect(outcome.results).toEqual([
      expect.objectContaining({ id: first, status: 'fresh' }),
      { id: second, file: second, status: 'skipped' },
    ]);
    expect(outcome.interrupted).toBe(true);
  });

  it.each([
    ['plan orphan', ['deleted.ambercast.plan.json'], [], `${TEST_DIR}/deleted.test.md`, 'orphaned-plan'],
    ['grounding orphan', [], ['deleted.ambercast.grounding.json'], `${TEST_DIR}/deleted.test.md`, 'orphaned-grounding'],
  ] as const)('keeps the current %s inspection terminal when abort arrives during it, without inspecting a later artifact', async (_name, plans, groundings, identity, status) => {
    const controller = new AbortController();
    const storage = createInMemoryStorage();
    const exists = vi.fn(async (path: string) => {
      if (path === identity) controller.abort();
      return false;
    });
    const calls: string[] = [];
    const discover = vi.fn<CheckDeps['discoverTestFiles']>(async ({ testMatch }) => {
      if (testMatch[0] === '**/*.test.md') { calls.push('tests'); return []; }
      if (testMatch[0] === '**/*.ambercast.plan.json') { calls.push('plans'); return plans; }
      calls.push('grounding');
      return groundings;
    });
    const { deps } = createScenario({ signal: controller.signal, storage: { ...storage, exists }, discoverTestFiles: discover });

    const outcome = await check(deps, OPTIONS);

    expect(outcome.results).toEqual([expect.objectContaining({ id: identity, status })]);
    expect(exists).toHaveBeenCalledOnce();
    expect(outcome.interrupted).toBe(true);
    expect(calls).toEqual(status === 'orphaned-plan' ? ['tests', 'plans'] : ['tests', 'plans', 'grounding']);
  });

  it('keeps selected case-error and later plan-orphan rows sharing an identity without a terminal-mark collision', async () => {
    const testPath = `${TEST_DIR}/same.test.md`;
    const planPath = `${TEST_DIR}/same.ambercast.plan.json`;
    const storage = createInMemoryStorage();
    const readText = vi.fn(async (path: string) => {
      if (path === planPath) throw new Error('read failure');
      return storage.readText(path);
    });
    const exists = vi.fn(async (path: string) => path === planPath);
    const { deps } = createScenario({
      storage: { ...storage, readText, exists },
      discoverTestFiles: createDiscovery([], ['same.ambercast.plan.json']),
    });

    const outcome = await check(deps, { ...OPTIONS, files: [testPath] });

    expect(outcome.errors).toEqual([expect.objectContaining({ file: testPath })]);
    expect(outcome.results).toEqual([expect.objectContaining({ id: testPath, status: 'orphaned-plan' })]);
    expect(buildCheckReport({
      startedAt: '2026-08-17T00:00:00Z', durationMs: 1, options: { allowEmpty: false, list: false }, outcome,
    }).envelope.summary).toEqual({ total: 1, passed: 0, failed: 0, errored: 1, skipped: 0 });
  });

  it.each(['normal return', 'discovery rejection'] as const)('disposes the tracker in check finally after %s', async (mode) => {
    const dispose = vi.spyOn(BatchInterruptionTracker.prototype, 'dispose');
    const discover = mode === 'normal return'
      ? createDiscovery()
      : vi.fn<CheckDeps['discoverTestFiles']>(async () => { throw new Error('discovery failed'); });
    const { deps } = createScenario({ discoverTestFiles: discover });

    if (mode === 'normal return') {
      await expect(check(deps, OPTIONS)).resolves.toBeDefined();
    } else {
      await expect(check(deps, OPTIONS)).rejects.toThrow('discovery failed');
    }
    expect(dispose).toHaveBeenCalledOnce();
    dispose.mockRestore();
  });
});
