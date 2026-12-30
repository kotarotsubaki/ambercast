import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { main } from '../../../src/cli/main.js';
import { AgenticReferenceRejection } from '#core/errors/agentic-reference-rejection.js';
import type { AiAgenticRequest } from '#ports/ai.js';
import { createFakeAiExecutor } from '../../doubles/fake-ai-executor.js';
import { createFakeUiExecutor } from '../../doubles/fake-ui-executor.js';
import { elementRefKey } from '../../doubles/fake-browser-session.js';
import { assertDiagnosable } from '../../support/report-assertions.js';
import {
  aiStep, createFakeBrowserSession, createScenario, elementGrounding, EMAIL,
  intentDigestsFor, liveEntries, PROMPT, seedFreshArtifacts, TARGETS, writePrompt, type TestStep,
} from '../../support/run-scenario.js';

const { executeAgentic, sessionFactory } = vi.hoisted(() => ({
  executeAgentic: vi.fn(), sessionFactory: vi.fn(),
}));

vi.mock('#adapters/ai/registry.js', () => ({
  AI_EXECUTOR_FACTORIES: { claude: () => createFakeAiExecutor(), codex: () => createFakeAiExecutor({ executeAgentic }) },
}));

vi.mock('#adapters/browser/chromium.js', () => ({
  createPlaywrightUiExecutor: () => createFakeUiExecutor(sessionFactory),
}));

it.each(['issues', 'schema', 'url', 'perform', 'action'])(
  'TEST-8 preserves the live reference error in CLI JSON when the captured value is %s',
  async (value) => {
    const project = await mkdtemp(join(tmpdir(), 'ambercast-run-reference-'));
    const previousExitCode = process.exitCode;
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(project);
    try {
      const config = join(project, 'ambercast.config.json');
      const testDir = join(project, 'tests');
      await mkdir(testDir);
      await writeFile(config, JSON.stringify({
        $schema: 'https://ambercast.dev/schema/config.json',
        testDir: 'tests',
        targets: TARGETS,
        defaultTarget: 'web',
        ai: { provider: 'codex' },
      }));
      const { deps } = createScenario();
      const testPath = await writePrompt(deps.storage);
      const steps: TestStep[] = [{
        id: 'capture-value', kind: 'capture', variable: 'destination', target: EMAIL,
        intent: { description: 'Email', roleHint: 'textbox', sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 5 } },
      }, aiStep()];
      await seedFreshArtifacts(deps.storage, testPath, steps,
        elementGrounding(['capture-value'], {}, undefined, intentDigestsFor(steps)));
      await writeFile(join(testDir, 'login.test.md'), PROMPT);
      await writeFile(join(testDir, 'login.ambercast.plan.json'), await deps.storage.readText(deps.layout.planPathFor(testPath)));
      await writeFile(join(testDir, 'login.ambercast.grounding.json'), await deps.storage.readText(deps.layout.groundingPathFor(testPath)));

      const session = createFakeBrowserSession(liveEntries([EMAIL]), {
        captureValues: new Map([[elementRefKey(EMAIL), { text: value, value }]]),
      });
      sessionFactory.mockReset().mockReturnValue(session);
      const rejections: unknown[] = [];
      executeAgentic.mockReset().mockImplementation(async ({ controller }: AiAgenticRequest) => {
        try {
          await controller.perform({ type: 'navigate', url: '/users/{{destination}}' });
        } catch (error) {
          rejections.push(error);
        }
        return { outcome: 'success' };
      });

      const stdout = new PassThrough();
      let json = '';
      stdout.setEncoding('utf8');
      stdout.on('data', (chunk: string) => { json += chunk; });
      const stderr = new PassThrough();
      stderr.resume();
      await main(['run', '--resolve', '--json'], stdout, stderr);
      const envelope = JSON.parse(json);

      expect.soft(executeAgentic).toHaveBeenCalledTimes(1);
      expect.soft(session.operations()).toContainEqual(expect.objectContaining({ type: 'capture-value' }));
      expect.soft(session.operations().filter(({ type }) => type === 'perform')).toEqual([]);
      expect.soft(rejections).toEqual([expect.any(AgenticReferenceRejection)]);
      expect.soft(process.exitCode).toBe(3);
      expect.soft(envelope.errors).toHaveLength(1);
      expect.soft(envelope.errors[0]?.code).toBe('AI_RESPONSE_INVALID');
      expect.soft(envelope.errors[0]?.message).toBe('The ambercast_perform input contains an invalid run reference.');
      expect.soft(envelope.errors[0]?.details).toStrictEqual({ issues: [{ code: 'schema-mismatch', path: ['action', 'url'] }] });
      expect.soft(envelope.errors[0]).not.toHaveProperty('attempts');
      assertDiagnosable(envelope);
    } finally {
      cwd.mockRestore();
      process.exitCode = previousExitCode;
      await rm(project, { recursive: true, force: true });
    }
  },
);
