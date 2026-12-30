import { vi } from 'vitest';
import type { GroundingDocument } from '#core/ir/schema.js';
import { run, type RunDeps } from '#usecases/run.js';
import { createFakeAiExecutor, type FakeAiExecutorOptions } from '../doubles/fake-ai-executor.js';
import { elementRefKey } from '../doubles/fake-browser-session.js';
import { createFakeUiExecutor } from '../doubles/fake-ui-executor.js';
import {
  aiStep, createFakeBrowserSession, createScenario, DEFAULT_OPTIONS, EMAIL, SUBMIT,
  elementGrounding, FINGERPRINT, intentDigestsFor, liveEntries, seedFreshArtifacts,
  writePrompt, type TestStep,
} from './run-scenario.js';

export const publicUrl = 'https://example.test/dashboard';
export const visible = (text: string) => ({ type: 'assert', check: 'text-visible', text } as const);
export const capture = (variable: string, element = EMAIL) => ({
  id: `capture-${variable.toLowerCase()}`, kind: 'capture', variable, target: element,
  intent: { description: 'Read the captured text', sourceSpan: aiStep().instructionCoverage[0]!.sourceSpan },
} as const);

export async function scenario(
  executeAgentic: NonNullable<FakeAiExecutorOptions['executeAgentic']>,
  options: {
    steps?: readonly TestStep[];
    capturedUrl?: string;
    oldEntry?: boolean;
    deps?: Partial<RunDeps>;
    browser?: NonNullable<Parameters<typeof createFakeBrowserSession>[1]>;
  } = {},
) {
  const session = createFakeBrowserSession(liveEntries([EMAIL, SUBMIT]), {
    captureValues: new Map([
      [elementRefKey(EMAIL), { text: options.capturedUrl ?? publicUrl, value: '' }],
      [elementRefKey(SUBMIT), { text: 'Captured dashboard title', value: '' }],
    ]),
    ...options.browser,
  });
  const executor = createFakeAiExecutor({ executeAgentic });
  const resolveAiExecutor = vi.fn(async () => executor);
  const base = createScenario({
    ...options.deps, uiExecutor: () => createFakeUiExecutor(() => session), resolveAiExecutor,
  });
  const storage = base.recordingStorage.storage;
  const path = await writePrompt(storage);
  const steps = options.steps ?? [capture('publicUrl'), capture('title', SUBMIT), aiStep()];
  const captures = steps.filter((step) => step.kind === 'capture');
  const entries = elementGrounding(captures.map(({ id }) => id),
    Object.fromEntries(captures.map(({ id, target }) => [id, typeof target === 'object' ? target : EMAIL])),
    FINGERPRINT, intentDigestsFor(steps));
  if (options.oldEntry) {
    entries['recorded-ai'] = { kind: 'ai', trace: { events: [], verification: [visible('Previous proof')] } };
  }
  await seedFreshArtifacts(storage, path, steps, entries);
  const groundingPath = base.deps.layout.groundingPathFor(path);
  return {
    session, executor, resolveAiExecutor,
    execute: (resolve = true) => run(base.deps, { ...DEFAULT_OPTIONS, resolve, updateCache: true }),
    bytes: () => storage.readText(groundingPath),
    async trace() {
      const grounding = JSON.parse(await storage.readText(groundingPath)) as GroundingDocument;
      const entry = grounding.entries['recorded-ai'];
      return entry?.kind === 'ai' ? entry.trace : undefined;
    },
  };
}
