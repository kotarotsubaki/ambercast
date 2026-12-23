import { expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { executeAgentic } from '#adapters/ai/agentic/agentic-executor.js';
import type { CommandRunner } from '#adapters/ai/shared/command-runner.js';
import { AgenticReferenceInvalidError } from '#core/errors/agentic-reference-rejection.js';
import { buildRunReport } from '#usecases/run-report.js';
import {
  referenceCall, referenceCases, referenceHints, referenceText, toolText, withReferenceServer,
} from '../../support/agentic-reference-mcp.js';
import { connectClient } from '../../support/mcp-client.js';
import { assertDiagnosable } from '../../support/report-assertions.js';
import { capture, publicUrl, scenario } from '../../support/run-agentic-scenario.js';
import { aiStep } from '../../support/run-scenario.js';

const mixedInputs = {
  'url-unreplaced': '/docs/{{privateName}}/{{run.none}}',
  malformed: '{{run.privateName }}/{{run.none}}',
  'not-captured': '{{run.none}}/{{run.privateName }}',
  ambiguous: '{{privateName}}/{{run.none}}',
} as const;

it.each([
  ...referenceCases.map(({ path, reason }) => ({ path, reason, input: referenceText[reason] })),
  ...referenceCases.map(({ path, reason }) => ({ path, reason, input: mixedInputs[reason] })),
])('TEST-4 returns the exact $reason correction for $path with $input', async ({ path, reason, input }) => {
  const request = referenceCall(path, input);
  let response: Awaited<ReturnType<Client['callTool']>> | undefined;
  const test = await scenario(async ({ controller }) => {
    await withReferenceServer(controller, async (client) => {
      response = await client.callTool(request);
    });
    return { outcome: 'success' };
  }, { steps: [capture('privateName'), aiStep()] });

  const outcome = await test.execute();
  if (response === undefined) throw outcome.results[0]?.error ?? new Error('MCP did not return a result.');
  expect(response.isError).toBe(true);
  expect(JSON.parse(toolText(response))).toStrictEqual({
    error: 'run-reference-invalid', tool: request.name, reason, path, rejectionsRemaining: 2,
    hint: referenceHints[reason] + ' The step fails unless a later call of the same kind runs.',
  });
});

it.each(['integrity', 'reference budget'] as const)('TEST-8 propagates the %s latch after the provider exits successfully', async (mode) => {
  const path = ['action', 'url'] as const;
  const invalid = referenceCall(path, referenceText['url-unreplaced']);
  const preceding = mode === 'integrity' ? [referenceCall(path, publicUrl)] : [];
  const calls = [...preceding, ...Array.from({ length: mode === 'integrity' ? 1 : 4 }, () => invalid)];
  const responses: Awaited<ReturnType<Client['callTool']>>[] = [];
  const test = await scenario((request) => {
    let url = '';
    let token = '';
    const runCommand: CommandRunner = async (_command, _args, options) => {
      const result = { outcome: 'exited', stdout: '', stderr: '', exitCode: 0 } as const;
      let client: Client | undefined;
      try {
        client = await connectClient(url, token);
        for (const call of calls) responses.push(await client.callTool(call));
      } finally {
        try {
          await client?.close();
        } finally {
          options?.onChildSettled?.(result);
        }
      }
      return result;
    };
    return executeAgentic(request, runCommand, async (serverUrl, serverToken) => {
      url = serverUrl;
      token = serverToken;
      return {
        command: 'test-provider', args: [], env: {}, cleanup: async () => undefined,
        readFinalOutcome: async () => ({ outcome: 'success' }),
      };
    });
  }, { steps: [capture('privateName'), aiStep()] });

  const outcome = await test.execute();
  if (responses.length === 0) throw outcome.results[0]?.error ?? new Error('MCP did not return a result.');
  expect(responses).toHaveLength(calls.length);
  const report = buildRunReport({
    startedAt: '2026-08-09T00:00:00Z', durationMs: 0,
    options: { allowEmpty: false, list: false }, outcome,
  });
  assertDiagnosable(report.envelope);
  expect(responses.map(({ isError }) => isError)).toEqual(calls.map(() => true));
  if (mode === 'integrity') {
    expect(responses.map(toolText)).toEqual([
      'Agentic MCP request failed.', 'Agentic MCP request failed.',
    ]);
    expect(report.envelope.errors.map(({ code, message }) => ({ code, message }))).toEqual([{
      code: 'INTEGRITY_VIOLATION',
      message: 'The AI adapter supplied a materialized value instead of an unresolved reference.',
    }]);
  } else {
    expect(responses.slice(0, 3).map((result) => JSON.parse(toolText(result)).rejectionsRemaining)).toEqual([2, 1, 0]);
    expect(toolText(responses[3]!)).toBe('Agentic MCP request failed.');
    expect(outcome.results[0]?.error).toBeInstanceOf(AgenticReferenceInvalidError);
    expect(outcome.results[0]?.error).toMatchObject({ tool: invalid.name, path });
    expect(report.envelope.errors).toEqual([expect.objectContaining({
      code: 'AI_RESPONSE_INVALID',
      message: 'The ambercast_perform input contains an invalid run reference.',
      details: { issues: [{ code: 'schema-mismatch', path }] },
    })]);
  }
});
