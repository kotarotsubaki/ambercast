import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { main } from '../../../src/cli/main.js';
import type { AiExecuteRequest } from '#ports/ai.js';
import { createFakeAiExecutor } from '../../doubles/fake-ai-executor.js';
import { PROMPT } from '../../support/generate-scenario.js';
import { createFsStorage } from '#adapters/storage/fs-storage.js';
import { collectStorageArtifacts } from '../../support/report-assertions.js';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('#adapters/ai/registry.js', () => ({
  AI_EXECUTOR_FACTORIES: { codex: () => createFakeAiExecutor({ execute }) },
}));

function captureStream() {
  const stream = new PassThrough();
  let text = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => { text += chunk; });
  return { stream, text: () => text };
}

it.each([false, true])('TEST-9 keeps retry feedback out of CLI streams and project files with JSON=%s', async (json) => {
  const project = await mkdtemp(join(tmpdir(), 'ambercast-reference-streams-'));
  const previousExitCode = process.exitCode;
  try {
    const config = join(project, 'ambercast.config.json');
    await mkdir(join(project, 'tests'));
    await writeFile(config, JSON.stringify({
      $schema: 'https://ambercast.dev/schema/config.json',
      testDir: 'tests',
      targets: { web: { baseUrl: 'https://example.test', executor: { kind: 'playwright', browser: 'chromium' } } },
      defaultTarget: 'web',
      ai: { provider: 'codex', maxGenerateAttempts: 2 },
    }));
    await writeFile(join(project, 'tests', 'login.test.md'), PROMPT);
    const data = { steps: [{ id: 'visit', kind: 'action', action: 'navigate', target: 'web', url: '/{{zebraDestination}}' }], ambiguities: [] };
    execute.mockReset().mockResolvedValue({ data, raw: JSON.stringify(data) });
    const stdout = captureStream();
    const stderr = captureStream();
    await main(['generate', '--config', config, ...(json ? ['--json'] : ['--no-color'])], stdout.stream, stderr.stream);

    const urlFix = 'Keep the destination the prompt asks for. If it is a captured value, write {{run.<variable>}} with the variable of the earlier step that captures it. Use %7B%7B and %7D%7D only if the prompt asks for a literal address that contains double braces.';
    expect.soft(execute).toHaveBeenCalledTimes(2);
    const request = execute.mock.calls[1]?.[0] as AiExecuteRequest<unknown> | undefined;
    const context = request?.context as { previousAttempts?: unknown } | undefined;
    expect.soft(context?.previousAttempts).toStrictEqual([{ attempt: 1, code: 'AI_RESPONSE_INVALID', issues: [{
      code: 'schema-mismatch', path: ['steps', 0, 'url'], stepId: 'visit',
      rejectedReference: { token: '{{zebraDestination}}', fix: urlFix },
    }] }]);
    expect.soft(process.exitCode).toBe(3);
    expect.soft(stdout.text()).toContain('AI_RESPONSE_INVALID');
    const privateTexts = [
      '{{zebraDestination}}', 'zebraDestination', 'rejectedReference', 'previousAttempts', '"token"', '"fix"', urlFix,
      'Keep the value the prompt asks for. Write {{run.<variable>}} with exactly one variable name and no spaces.',
      "Keep the value the prompt asks for. Capture that value in an earlier step, then reference that step's variable. Do not substitute an unrelated variable.",
      'If this is the captured value, write {{run.<variable>}}. If the prompt asks for this literal text, keep it, give the capture step a different variable name, and update every {{run.<variable>}} that uses it.',
    ];
    const artifacts = await collectStorageArtifacts(createFsStorage(), [project]);
    const outputs = [stdout.text(), stderr.text(), ...artifacts.map(({ bytes }) => new TextDecoder().decode(bytes))];
    if (json) outputs.push(JSON.stringify(JSON.parse(stdout.text())));
    for (const output of outputs) {
      for (const privateText of privateTexts) expect.soft(output).not.toContain(privateText);
    }
    for (const { path } of artifacts) {
      expect.soft(path).not.toMatch(/\.ambercast\.(plan|grounding)\.json$/);
    }
  } finally {
    process.exitCode = previousExitCode;
    await rm(project, { recursive: true, force: true });
  }
});
