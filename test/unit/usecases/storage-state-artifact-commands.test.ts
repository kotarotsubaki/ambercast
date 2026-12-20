import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '#config/load.js';
import { deriveCurrentPlanInputProvenance } from '#core/ai/plan-input-provenance.js';
import { normalizeTestMd } from '#core/ir/normalize.js';
import { toCanonicalArtifactText } from '#core/ir/canonical-json.js';
import { computePlanDigest } from '#core/ir/digest.js';
import { PlanDocument, type JsonValueT } from '#core/ir/schema.js';
import { createLayoutResolver } from '#core/layout/resolve.js';
import { prepareViewCommand } from '#runtime/view-command.js';
import type { StorageAdapter } from '#ports/storage.js';
import { check } from '#usecases/check.js';
import { buildCheckReport } from '#usecases/check-report.js';
import { generate } from '#usecases/generate.js';
import { buildGenerateReport } from '#usecases/generate-report.js';
import { createInMemoryStorage } from '../../doubles/create-in-memory-storage.js';
import { createScenario, DEFAULT_OPTIONS } from '../../support/generate-scenario.js';
import { assertDiagnosable, assertNoSecretDisclosure, collectStorageArtifacts } from '../../support/report-assertions.js';

const fs = vi.hoisted(() => ({ storage: undefined as StorageAdapter | undefined }));
vi.mock('#adapters/storage/fs-storage.js', () => ({ createFsStorage: () => fs.storage }));
vi.mock('#adapters/system/process-config-environment.js', () => ({ readConfigEnvironment: () => ({}) }));

const ROOT = '/workspace';
const FILE = '/workspace/tests/visit.test.md';
const CONFIG = '/workspace/ambercast.config.json';
const ABSENT_STATE = '/workspace/.auth/marker-absent-state.json';
const PROMPT = '# Visit\n\nOpen the dashboard.\n';
const TARGET = { surface: 'web' as const, baseUrl: 'https://example.test' };

async function fixture(savedState = true) {
  const backing = createInMemoryStorage();
  await backing.writeText(CONFIG, JSON.stringify({
    $schema: 'https://ambercast.dev/schema/config.json', testDir: 'tests',
    targets: { web: { baseUrl: TARGET.baseUrl, ...(savedState ? { storageState: '.auth/marker-absent-state.json' } : {}) } }, defaultTarget: 'web',
  }));
  await backing.writeText(FILE, PROMPT);
  const readText = vi.fn(backing.readText);
  const readTextSnapshotIfExists = vi.fn(backing.readTextSnapshotIfExists);
  const exists = vi.fn(backing.exists);
  const storage = { ...backing, readText, readTextSnapshotIfExists, exists };
  const { resolved: config } = await loadConfig({ cwd: ROOT, configPathOverride: CONFIG, storage });
  const layout = createLayoutResolver({ testDir: config.testDir, runsDir: config.runsDir });
  const noStateInspection = () => {
    for (const operation of [readText, readTextSnapshotIfExists, exists]) {
      expect(operation.mock.calls.flat()).not.toContain(ABSENT_STATE);
    }
  };
  return { storage, config, layout, noStateInspection };
}

async function writeFreshArtifacts(storage: StorageAdapter, layout: ReturnType<typeof createLayoutResolver>) {
  const provenance = deriveCurrentPlanInputProvenance({ normalizedTestMd: normalizeTestMd(PROMPT), targetDefinitions: { web: TARGET } });
  const plan = PlanDocument.parse({
    schemaVersion: 5, source: { inputsDigest: provenance.inputsDigest }, targets: { web: TARGET },
    steps: [{ id: 'visit', kind: 'action', action: 'navigate', target: 'web', url: 'https://example.test/dashboard' }],
  });
  await storage.writeText(layout.planPathFor(FILE), toCanonicalArtifactText(plan as unknown as JsonValueT));
  await storage.writeText(layout.groundingPathFor(FILE), toCanonicalArtifactText({ schemaVersion: 5, planDigest: computePlanDigest(plan), entries: {} }));
}

describe('artifact commands with an absent saved-state file', () => {
  it.each([false, true])('generates a plan with a fake provider without inspecting state (configured=%s)', async (savedState) => {
    const { storage, config, layout, noStateInspection } = await fixture(savedState);
    const scenario = createScenario({
      storage, layout, config, discoverTestFiles: async () => [FILE],
    });
    scenario.execute.mockResolvedValue({
      data: { steps: [{ id: 'visit', kind: 'action', action: 'navigate', target: 'web', url: 'https://example.test/dashboard' }], ambiguities: [] },
      raw: 'synthetic provider response',
    });
    const options = { ...DEFAULT_OPTIONS, files: [FILE] };
    const outcome = await generate(scenario.deps, options);
    const report = buildGenerateReport({ startedAt: '2026-12-20T00:00:00Z', durationMs: 0, options, outcome });
    assertDiagnosable(report.envelope);
    expect(report.exitCode).toBe(0);
    expect(outcome.results).toMatchObject([{ status: 'generated' }]);
    expect(scenario.execute).toHaveBeenCalledTimes(1);
    const plan = JSON.parse(await storage.readText(layout.planPathFor(FILE))) as Record<string, unknown>;
    expect(plan.targets).toStrictEqual({ web: TARGET });
    const artifacts = await collectStorageArtifacts(storage, [layout.planPathFor(FILE), layout.groundingPathFor(FILE)]);
    assertNoSecretDisclosure({ report: { envelope: report.envelope, requests: scenario.execute.mock.calls }, artifacts, secrets: { statePath: ABSENT_STATE } });
    noStateInspection();
  });

  it.each([false, true])('checks a fresh committed plan without inspecting state (configured=%s)', async (savedState) => {
    const { storage, config, layout, noStateInspection } = await fixture(savedState);
    await writeFreshArtifacts(storage, layout);
    const options = { files: [FILE], allowEmpty: false, list: false };
    const outcome = await check({ storage, config, layout, discoverTestFiles: async () => [] }, options);
    const report = buildCheckReport({ startedAt: '2026-12-20T00:00:00Z', durationMs: 0, options, outcome });
    assertDiagnosable(report.envelope);
    expect(report.exitCode).toBe(0);
    expect(outcome.errors).toEqual([]);
    expect(outcome.results).toMatchObject([{ status: 'fresh' }]);
    noStateInspection();
  });

  it.each([
    ['generate', false], ['generate', true], ['check', false], ['check', true],
  ] as const)('lists %s cases without inspecting state or calling a provider (configured=%s)', async (command, savedState) => {
    const { storage, config, layout, noStateInspection } = await fixture(savedState);
    if (command === 'generate') {
      const scenario = createScenario({ storage, config, layout, discoverTestFiles: async () => [FILE] });
      const options = { ...DEFAULT_OPTIONS, files: [FILE], list: true };
      const outcome = await generate(scenario.deps, options);
      const report = buildGenerateReport({ startedAt: '2026-12-20T00:00:00Z', durationMs: 0, options, outcome });
      assertDiagnosable(report.envelope);
      expect(report.exitCode).toBe(0);
      expect(outcome.results).toMatchObject([{ status: 'listed' }]);
      expect(scenario.execute).not.toHaveBeenCalled();
    } else {
      const options = { files: [FILE], allowEmpty: false, list: true };
      const outcome = await check({ storage, config, layout, discoverTestFiles: async () => [FILE] }, options);
      const report = buildCheckReport({ startedAt: '2026-12-20T00:00:00Z', durationMs: 0, options, outcome });
      assertDiagnosable(report.envelope);
      expect(report.exitCode).toBe(0);
      expect(outcome.results).toMatchObject([{ status: 'listed' }]);
    }
    noStateInspection();
  });

  it.each([false, true])('prepares view and lists reports without inspecting state or starting a server (configured=%s)', async (savedState) => {
    const { storage, noStateInspection } = await fixture(savedState);
    fs.storage = storage;
    const plan = await prepareViewCommand({ cwd: ROOT, configPathOverride: CONFIG, allowHeadless: true, stderr: new PassThrough() }, {
      isCI: false, isInteractive: () => false, isIpAddress: () => 4,
    });
    expect(plan.bindHost).toBe('127.0.0.1');
    expect(await plan.reader.list()).toEqual([]);
    noStateInspection();
  });
});
