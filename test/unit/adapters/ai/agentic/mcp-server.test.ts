import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PassThrough } from 'node:stream';
import { createMcpServer } from '#adapters/mcp/server.js';
import { createSystemClock } from '#adapters/system/system-clock.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, vi } from 'vitest';
import { executeAgentic } from '#adapters/ai/agentic/agentic-executor.js';
import { startAgenticMcpServer } from '#adapters/ai/agentic/mcp-server.js';
import type { CommandRunner } from '#adapters/ai/shared/command-runner.js';
import { computePlanProducerBundleFingerprint, liveProducerBundleInputs } from '#core/ai/plan-producer-bundle.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { AgenticReferenceInvalidError, AgenticReferenceRejection } from '#core/errors/agentic-reference-rejection.js';
import { AGENTIC_TARGET_REJECTION_LIMIT, AgenticTargetRejection } from '#core/errors/agentic-target-rejection.js';
import { IntegrityViolationError } from '#core/errors/integrity-violation-error.js';
import { SecretUnresolvedError } from '#core/errors/secret-unresolved-error.js';
import { TraceAction, TraceAssert } from '#core/ir/schema.js';
import type { InstructionCoverageAiActionController } from '#ports/ai.js';
import { reportError } from '#report/error-mapping.js';
import { AiResponseIssue } from '#report/schema.js';
import { ERROR_DETAILS_KEY_ORDER } from '../../../../../src/cli/main.js';
import { connectClient } from '../../../../support/mcp-client.js';
import {
  referenceCall, referenceCases, referenceHints, referenceText, toolText, withReferenceServer,
} from '../../../../support/agentic-reference-mcp.js';
import { createDeferred } from '../../../../support/shared-fake-fs.js';

function createController(overrides: Partial<InstructionCoverageAiActionController> = {}) {
  const calls = { perform: 0, evaluateAssert: 0, snapshotForResolution: 0 };
  const controller: InstructionCoverageAiActionController = {
    async perform(action) { calls.perform += 1; await overrides.perform?.(action); },
    async evaluateAssert(check, criterionId) {
      calls.evaluateAssert += 1;
      return overrides.evaluateAssert?.(check, criterionId) ?? { passed: true };
    },
    async snapshotForResolution() {
      calls.snapshotForResolution += 1;
      return overrides.snapshotForResolution?.() ?? { accessibilityTree: { role: 'document' } };
    },
  };
  return { controller, calls };
}

async function unauthorizedRequest(url: string, token?: string): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
}

const action = { type: 'click', element: { strategy: 'accessibility', role: 'button', name: 'Continue' } } as never;
const check = { type: 'assert', check: 'element-visible', element: { strategy: 'accessibility', role: 'heading', name: 'Done' } } as never;
type McpServer = Awaited<ReturnType<typeof startAgenticMcpServer>>;
type ToolName = 'ambercast_perform' | 'ambercast_evaluate_assert' | 'ambercast_snapshot';
type SchemaMismatchIssue = { readonly code: string; readonly path: readonly (string | number)[]; readonly expected?: string; readonly values?: readonly unknown[]; readonly keyCount?: number };

const descriptions = {
  ambercast_perform: 'Perform one browser action on the current page. The action object is discriminated by its type field: click {target}, press {target, key: Enter|Tab|Escape|ArrowDown|ArrowUp}, fill {target, value}, fill-secret {target, secretRef}, navigate {url}. Every target is {strategy: "accessibility", role, name} using the exact role and accessible name shown by ambercast_snapshot. Never place a secret value in fill; use fill-secret with the secretRef declared for this step, written as {{secrets.NAME}}. To use a captured value in url or value, write {{run.NAME}} with a NAME from allowedRunRefs; {{NAME}} is never replaced. In navigate, write literal double braces as %7B%7B and %7D%7D.',
  ambercast_evaluate_assert: 'Evaluate one assertion against the current page and return whether it passed. The check object always has type: "assert" and is discriminated by its check field: text-visible {text}, element-visible {target}, text-equals {target, text}, url-matches {pattern}, element-count {target, count}. Every target is {strategy: "accessibility", role, name} from ambercast_snapshot. Pass criterionId (the id of a trusted success criterion for this step) only on the terminal assertion that proves that criterion; omit it for intermediate checks. To use a captured value in text or pattern, write {{run.NAME}} with a NAME from allowedRunRefs; {{NAME}} is never replaced.',
  ambercast_snapshot: 'Return the current page\'s accessibility snapshot (role and name tree). Call it before choosing a target so role and name match exactly. It takes no arguments.',
} as const;
const TARGET_REJECTION_HINT = 'Call ambercast_snapshot to observe the current page, then retry with a target taken from that snapshot.';


function mismatchBody(tool: ToolName, issues: readonly SchemaMismatchIssue[], rejectionsRemaining: number) {
  return { error: 'schema-mismatch', tool, issues, rejectionsRemaining, hint: descriptions[tool] };
}

function genericToolError(result: Awaited<ReturnType<Client['callTool']>>) {
  expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Agentic MCP request failed.' }] });
}


const invalidPerform = { name: 'ambercast_perform', arguments: { action: 'wrong' } } as const;
const invalidAssert = { name: 'ambercast_evaluate_assert', arguments: { check: 'wrong' } } as const;
const invalidSnapshot = { name: 'ambercast_snapshot', arguments: { extra: true } } as const;
const snapshot = { name: 'ambercast_snapshot', arguments: {} } as const;
const invalidUrl = referenceCall(['action', 'url'], referenceText['url-unreplaced']);
const invalidPattern = referenceCall(['check', 'pattern'], referenceText.malformed);
const urlRejection = () => new AgenticReferenceRejection('ambercast_perform', 'url-unreplaced', ['action', 'url']);
const patternRejection = () => new AgenticReferenceRejection('ambercast_evaluate_assert', 'malformed', ['check', 'pattern']);

describe('reference correction through MCP', () => {
  it.each(referenceCases)('TEST-4 returns the exact correction for $path and $reason', async ({ path, reason }) => {
    const submitted = referenceText[reason];
    const request = referenceCall(path, submitted);
    const actionInput = 'action' in request.arguments ? TraceAction.parse(request.arguments.action) : undefined;
    const checkInput = 'check' in request.arguments ? TraceAssert.parse(request.arguments.check) : undefined;
    const tool = path[0] === 'action' ? 'ambercast_perform' : 'ambercast_evaluate_assert';
    const reject = vi.fn(async () => { throw new AgenticReferenceRejection(tool, reason, path); });
    const { controller } = createController(path[0] === 'action' ? { perform: reject } : { evaluateAssert: reject });
    await withReferenceServer(controller, async (client, server) => {
      const result = await client.callTool(request);
      expect(reject).toHaveBeenCalledExactlyOnceWith(
        ...(actionInput === undefined ? [checkInput, undefined] : [actionInput]),
      );
      expect(result.isError).toBe(true);
      expect(JSON.parse(toolText(result))).toStrictEqual({
        error: 'run-reference-invalid', tool, reason, path, rejectionsRemaining: 2,
        hint: referenceHints[reason] + ' The step fails unless a later call of the same kind runs.',
      });
      expect(toolText(result)).not.toContain(submitted);
      expect(server.peekLatchedError()).toBeUndefined();
    });
  });

  it.each(['schema', 'reference'] as const)('shares the budget and latches the fourth %s rejection after a success', async (terminal) => {
    const { controller, calls } = createController({
      perform: async () => { throw urlRejection(); },
      evaluateAssert: async () => { throw patternRejection(); },
    });
    await withReferenceServer(controller, async (client, server) => {
      const first = terminal === 'schema' ? [invalidUrl, invalidPerform, invalidAssert]
        : [invalidSnapshot, invalidAssert, invalidUrl];
      for (const [index, request] of first.entries()) {
        const result = await client.callTool(request);
        expect(result.isError).toBe(true);
        expect(JSON.parse(toolText(result))).toMatchObject({
          error: request === invalidUrl ? 'run-reference-invalid' : 'schema-mismatch',
          rejectionsRemaining: 2 - index,
        });
        expect(server.peekLatchedError()).toBeUndefined();
        if (index === 0) {
          const result = await client.callTool(snapshot);
          expect(result.isError).not.toBe(true);
          expect(JSON.parse(toolText(result))).toStrictEqual({ accessibilityTree: { role: 'document' } });
        }
      }
      genericToolError(await client.callTool(terminal === 'schema' ? invalidSnapshot : invalidPattern));
      const latched = server.peekLatchedError();
      if (terminal === 'schema') {
        expect(latched?.constructor).toBe(AiResponseInvalidError);
        expect(latched).toMatchObject({
          message: 'The ambercast_snapshot input does not match the required schema after 3 rejected calls.',
          details: { issues: [{ code: 'schema-mismatch', path: [] }] },
        });
      } else {
        expect(latched).toBeInstanceOf(AgenticReferenceInvalidError);
        expect(latched).toMatchObject({ tool: 'ambercast_evaluate_assert', path: ['check', 'pattern'] });
      }
      const callsAtLatch = { ...calls };
      for (const request of [invalidUrl, invalidPattern, invalidAssert, snapshot]) {
        genericToolError(await client.callTool(request));
        expect(server.peekLatchedError()).toBe(latched);
      }
      expect(calls).toStrictEqual(callsAtLatch);
    });
  });

  it('keeps the reference and target budgets independent in both directions', async () => {
    const { controller } = createController({
      perform: async (input) => {
        if (input.type === 'navigate') throw urlRejection();
        throw new AgenticTargetRejection('ambercast_perform', 'element-not-found');
      },
    });
    await withReferenceServer(controller, async (client, server) => {
      const targetCall = { name: 'ambercast_perform', arguments: { action } };
      for (const remaining of [2, 1, 0]) {
        const target = await client.callTool(targetCall);
        expect(target.isError).toBe(true);
        expect(JSON.parse(toolText(target))).toStrictEqual(targetBody('ambercast_perform', 'element-not-found', remaining));
        const reference = await client.callTool(invalidUrl);
        expect(reference.isError).toBe(true);
        expect(JSON.parse(toolText(reference))).toMatchObject({ error: 'run-reference-invalid', rejectionsRemaining: remaining });
        expect(server.peekLatchedError()).toBeUndefined();
      }
    });
  });

  it('latches a reference rejection for a different tool immediately', async () => {
    const mismatch = patternRejection();
    const { controller } = createController({ perform: async () => { throw mismatch; } });
    await withReferenceServer(controller, async (client, server) => {
      genericToolError(await client.callTool(invalidUrl));
      expect(server.peekLatchedError()).toBe(mismatch);
      genericToolError(await client.callTool(snapshot));
    });
  });

  it('returns exactly three corrections for four concurrent reference rejections', async () => {
    const admitted = createDeferred<void>();
    const release = createDeferred<void>();
    let entered = 0;
    const { controller } = createController({
      perform: async () => {
        if (++entered === 4) admitted.resolve();
        await release.promise;
        throw urlRejection();
      },
    });
    await withReferenceServer(controller, async (client, server) => {
      const pending = Array.from({ length: 4 }, () => client.callTool(invalidUrl));
      try {
        await Promise.race([admitted.promise, ...pending]);
      } finally {
        release.resolve();
      }
      const results = await Promise.all(pending);
      expect(entered).toBe(4);
      expect(results.every((result) => result.isError === true)).toBe(true);
      const terminal = results.filter((result) => toolText(result) === 'Agentic MCP request failed.');
      expect(terminal).toHaveLength(1);
      genericToolError(terminal[0]!);
      const corrections = results.filter((result) => !terminal.includes(result)).map((result) => JSON.parse(toolText(result)));
      expect(corrections.map((body) => body.rejectionsRemaining).sort()).toStrictEqual([0, 1, 2]);
      for (const body of corrections) expect(body).toMatchObject({ error: 'run-reference-invalid' });
      expect(server.peekLatchedError()).toBeInstanceOf(AgenticReferenceInvalidError);
    });
  });

  it.each(['schema', 'reference'] as const)('preserves the first %s latch when admitted calls settle later', async (terminal) => {
    const referenceAdmitted = createDeferred<void>();
    const snapshotAdmitted = createDeferred<void>();
    const release = createDeferred<void>();
    const snapshotResult = { accessibilityTree: { role: 'document', name: 'Still available' } };
    const { controller } = createController({
      perform: async () => {
        referenceAdmitted.resolve();
        await release.promise;
        throw urlRejection();
      },
      evaluateAssert: async () => { throw patternRejection(); },
      snapshotForResolution: async () => {
        snapshotAdmitted.resolve();
        await release.promise;
        return snapshotResult;
      },
    });
    await withReferenceServer(controller, async (client, server) => {
      for (const [index, request] of [invalidPerform, invalidAssert, invalidSnapshot].entries()) {
        const correction = await client.callTool(request);
        expect(correction.isError).toBe(true);
        expect(JSON.parse(toolText(correction))).toMatchObject({ error: 'schema-mismatch', rejectionsRemaining: 2 - index });
      }
      const lateReference = client.callTool(invalidUrl);
      const admittedSuccess = client.callTool(snapshot);
      const schemaQueued = createDeferred<void>();
      const sendSchema = createDeferred<void>();
      const lateClient = new Client({ name: 'late-schema-test', version: '1.0.0' });
      const lateTransport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { authorization: `Bearer ${server.token}` } },
        fetch: async (input, init) => {
          // Hold the malformed request before server admission, where schema rejection is synchronous.
          if (typeof init?.body === 'string' && init.body.includes('"lateInvalidArgument"')) {
            schemaQueued.resolve();
            await sendSchema.promise;
          }
          return fetch(input, init);
        },
      });
      let lateSchema: ReturnType<Client['callTool']> | undefined;
      try {
        expect(await Promise.race([
          Promise.all([referenceAdmitted.promise, snapshotAdmitted.promise]).then(() => 'admitted'),
          lateReference, admittedSuccess,
        ])).toBe('admitted');
        if (terminal === 'reference') {
          await lateClient.connect(lateTransport as never);
          lateSchema = lateClient.callTool({ name: 'ambercast_snapshot', arguments: { lateInvalidArgument: true } });
          expect(await Promise.race([schemaQueued.promise.then(() => 'queued'), lateSchema])).toBe('queued');
        }
        genericToolError(await client.callTool(terminal === 'schema' ? invalidSnapshot : invalidPattern));
        const latched = server.peekLatchedError();
        sendSchema.resolve();
        if (lateSchema !== undefined) genericToolError(await lateSchema);
        genericToolError(await client.callTool(invalidPerform));
        release.resolve();
        genericToolError(await lateReference);
        const success = await admittedSuccess;
        expect(success.isError).not.toBe(true);
        expect(JSON.parse(toolText(success))).toStrictEqual(snapshotResult);
        expect(server.peekLatchedError()).toBe(latched);
        if (terminal === 'schema') {
          expect(latched?.constructor).toBe(AiResponseInvalidError);
          expect(latched).toMatchObject({ details: { issues: [{ code: 'schema-mismatch', path: [] }] } });
        } else {
          expect(latched).toBeInstanceOf(AgenticReferenceInvalidError);
          expect(latched).toMatchObject({ tool: 'ambercast_evaluate_assert', path: ['check', 'pattern'] });
        }
      } finally {
        sendSchema.resolve();
        release.resolve();
        await Promise.allSettled([lateReference, admittedSuccess, lateSchema]);
        await lateClient.close();
      }
    });
  });
});

function targetBody(
  tool: Exclude<ToolName, 'ambercast_snapshot'>,
  reason: string,
  rejectionsRemaining: number,
) {
  return {
    error: 'target-unresolved', tool, reason, rejectionsRemaining,
    hint: TARGET_REJECTION_HINT,
  };
}

type LatchCase = {
  readonly label: string;
  readonly trigger: (client: Client, server: McpServer) => Promise<void>;
  readonly expectedCalls: { readonly perform: number; readonly evaluateAssert: number; readonly snapshotForResolution: number };
  readonly transportRejects?: boolean;
};

describe('startAgenticMcpServer', () => {
  it.each([true, false])('TEST-8 rejects removed strict=%s at the generate MCP boundary', async (strict) => {
    let calls = 0;
    const success = async () => ({ exitCode: 0, envelope: { summary: 'ok' } });
    const server = createMcpServer({
      sessionRoot: '/workspace', version: '0.6.0', stderr: new PassThrough(),
      generate: async () => { calls += 1; return success(); },
      run: success, check: success, healPreview: success,
    }, { clock: createSystemClock() });
    const client = new Client({ name: 'strict-removal-test', version: '1.0.0' });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain('ambercast_generate');
      const result = await client.callTool({ name: 'ambercast_generate', arguments: { strict } });
      expect(result.isError).toBe(true);
      expect(calls).toBe(0);
      const recovered = await client.callTool({ name: 'ambercast_generate', arguments: {} });
      expect(recovered.isError).toBe(false);
      expect(calls).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('binds strictly to loopback and closes idempotently', async () => {
    const { controller } = createController();
    const server = await startAgenticMcpServer(controller);

    expect(new URL(server.url).hostname).toBe('127.0.0.1');
    await expect(server.close()).resolves.toBeUndefined();
    await expect(server.close()).resolves.toBeUndefined();
  });

  it('creates a distinct 32-byte base64url bearer token for each server', async () => {
    const { controller } = createController();
    const first = await startAgenticMcpServer(controller);
    const second = await startAgenticMcpServer(controller);

    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.token).not.toBe(second.token);
    await first.close();
    await second.close();
  });

  it('speaks initialize, tools/list, and successful tools/call through the SDK client', async () => {
    const received: { action?: unknown; assertion?: unknown; criterionId?: unknown } = {};
    const snapshot = { accessibilityTree: { role: 'main', name: 'Account' } };
    const { controller } = createController({
      perform: async (performed) => { received.action = performed; },
      evaluateAssert: async (assertion, criterionId) => {
        received.assertion = assertion;
        received.criterionId = criterionId;
        return { passed: false, message: 'Still loading.' };
      },
      snapshotForResolution: async () => snapshot,
    });
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);

    const listed = await client.listTools();
    const perform = await client.callTool({ name: 'ambercast_perform', arguments: { action } });
    const assertion = await client.callTool({ name: 'ambercast_evaluate_assert', arguments: { check, criterionId: 'complete' } });
    const captured = await client.callTool({ name: 'ambercast_snapshot', arguments: {} });

    expect(listed.tools.map((tool) => tool.name)).toEqual([
      'ambercast_perform',
      'ambercast_evaluate_assert',
      'ambercast_snapshot',
    ]);
    // #761: the page-changing tool must never be declared read-only to Codex.
    const performTool = listed.tools.find((tool) => tool.name === 'ambercast_perform');
    expect(performTool).toBeDefined();
    expect(performTool?.annotations?.readOnlyHint).not.toBe(true);
    expect(received).toStrictEqual({ action, assertion: check, criterionId: 'complete' });
    expect(perform.isError).not.toBe(true);
    expect(JSON.stringify(assertion)).toContain('Still loading.');
    expect(JSON.stringify(captured)).toContain('Account');
    await client.close();
    await server.close();
  });

  it('exposes a drained, read-only latch inspection without closing the socket', async () => {
    const { controller } = createController();
    const server = await startAgenticMcpServer(controller);

    await unauthorizedRequest(server.url);
    await server.awaitDrain();

    expect(server.peekLatchedError()).toBeInstanceOf(Error);
    await server.close();
  });

  const latchCases: readonly LatchCase[] = [
    {
      label: 'missing bearer authentication',
      trigger: async (_client, server) => {
        const response = await unauthorizedRequest(server.url);
        expect(response.status).toBe(401);
      },
      expectedCalls: { perform: 0, evaluateAssert: 0, snapshotForResolution: 0 },
      transportRejects: true,
    },
    {
      label: 'wrong bearer authentication',
      trigger: async (_client, server) => {
        const response = await unauthorizedRequest(server.url, 'wrong');
        expect(response.status).toBe(401);
      },
      expectedCalls: { perform: 0, evaluateAssert: 0, snapshotForResolution: 0 },
      transportRejects: true,
    },
    ...([
      ['unknown tool', 'not-a-tool', {}],
    ] as const).map(([label, name, arguments_]) => ({
      label,
      trigger: async (client: Client) => {
        const result = await client.callTool({ name, arguments: arguments_ });
        expect(result.isError).toBe(true);
      },
      expectedCalls: { perform: 0, evaluateAssert: 0, snapshotForResolution: 0 },
    })),
  ];

  it.each(latchCases)('latches $label without allowing later controller work', async ({ trigger, expectedCalls, transportRejects }) => {
    const { controller, calls } = createController();
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);

    await trigger(client, server);
    const latched = server.peekLatchedError();

    if (transportRejects) {
      await expect(client.callTool({ name: 'ambercast_snapshot', arguments: {} })).rejects.toThrow();
    } else {
      const later = await client.callTool({ name: 'ambercast_snapshot', arguments: {} });
      expect(later.isError).toBe(true);
    }
    expect(latched).toBeInstanceOf(Error);
    expect(server.peekLatchedError()).toBe(latched);
    expect(calls).toStrictEqual(expectedCalls);
    await client.close();
    await server.close();
  });

  it.each([
    ['perform unknown key', 'ambercast_perform', { action, extra: true }, [{ code: 'unrecognized_keys', path: [], keyCount: 1 }], { action }],
    ['perform wrong shape', 'ambercast_perform', { action: 'wrong' }, [{ code: 'invalid_type', path: ['action'], expected: 'object' }], { action }],
    ['assert unknown key', 'ambercast_evaluate_assert', { check, extra: true }, [{ code: 'unrecognized_keys', path: [], keyCount: 1 }], { check }],
    ['assert wrong check shape', 'ambercast_evaluate_assert', { check: 'wrong' }, [{ code: 'invalid_type', path: ['check'], expected: 'object' }], { check }],
    ['assert wrong criterionId shape', 'ambercast_evaluate_assert', { check, criterionId: 1 }, [{ code: 'invalid_type', path: ['criterionId'], expected: 'string' }], { check }],
    ['snapshot nonempty object', 'ambercast_snapshot', { extra: true }, [{ code: 'unrecognized_keys', path: [], keyCount: 1 }], {}],
  ] as const)('returns a non-latching structured schema mismatch for %s', async (_label, name, arguments_, issues, validArguments) => {
    const { controller, calls } = createController();
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);

    const rejected = await client.callTool({ name, arguments: arguments_ });

    expect(rejected.isError).toBe(true);
    expect(toolText(rejected)).toBe(JSON.stringify(mismatchBody(name, issues, 2)));
    expect(JSON.parse(toolText(rejected))).toStrictEqual(mismatchBody(name, issues, 2));
    expect(server.peekLatchedError()).toBeUndefined();
    expect(calls).toStrictEqual({ perform: 0, evaluateAssert: 0, snapshotForResolution: 0 });

    const recovered = await client.callTool({ name, arguments: validArguments });
    expect(recovered.isError).not.toBe(true);
    expect(calls).toStrictEqual({
      perform: name === 'ambercast_perform' ? 1 : 0,
      evaluateAssert: name === 'ambercast_evaluate_assert' ? 1 : 0,
      snapshotForResolution: name === 'ambercast_snapshot' ? 1 : 0,
    });
    await client.close();
    await server.close();
  });

  it('counts schema rejections across tools and latches only on the fourth', async () => {
    const { controller } = createController();
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);
    const rejected = [
      ['ambercast_perform', { action: 'wrong' }],
      ['ambercast_evaluate_assert', { check, criterionId: 1 }],
      ['ambercast_snapshot', { extra: true }],
    ] as const;

    for (const [index, [name, arguments_]] of rejected.entries()) {
      const result = await client.callTool({ name, arguments: arguments_ });
      expect(JSON.parse(toolText(result))).toMatchObject({ error: 'schema-mismatch', tool: name, rejectionsRemaining: 2 - index });
      expect(server.peekLatchedError()).toBeUndefined();
    }

    genericToolError(await client.callTool({ name: 'ambercast_perform', arguments: { action: 'wrong', extra: true } }));
    const latched = server.peekLatchedError();
    expect(latched).toBeInstanceOf(AiResponseInvalidError);
    expect(latched).toMatchObject({
      message: 'The ambercast_perform input does not match the required schema after 3 rejected calls.',
    });
    expect((latched as AiResponseInvalidError).details!.issues).toStrictEqual([
      { code: 'schema-mismatch', path: ['action'] },
      { code: 'schema-mismatch', path: [] },
    ]);
    expect((latched as AiResponseInvalidError).details?.issues).not.toHaveLength(0);
    expect(((latched as AiResponseInvalidError).details?.issues as unknown[] | undefined)?.every((issue) => AiResponseIssue.safeParse(issue).success)).toBe(true);
    genericToolError(await client.callTool({ name: 'ambercast_perform', arguments: { action } }));
    await client.close();
    await server.close();
  });

  it('does not reset the cumulative rejection counter after a valid recovery', async () => {
    const { controller, calls } = createController();
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);

    for (const remaining of [2, 1, 0]) {
      const result = await client.callTool({ name: 'ambercast_perform', arguments: { action: 'wrong' } });
      expect(JSON.parse(toolText(result))).toMatchObject({ rejectionsRemaining: remaining });
    }
    expect((await client.callTool({ name: 'ambercast_perform', arguments: { action } })).isError).not.toBe(true);
    genericToolError(await client.callTool({ name: 'ambercast_perform', arguments: { action: 'wrong' } }));
    expect(server.peekLatchedError()).toBeInstanceOf(AiResponseInvalidError);
    expect(calls.perform).toBe(1);
    await client.close();
    await server.close();
  });

  it('treats omitted snapshot arguments as an empty object without consuming a rejection', async () => {
    const { controller, calls } = createController();
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);

    expect((await client.callTool({ name: 'ambercast_snapshot' })).isError).not.toBe(true);
    for (const remaining of [2, 1, 0]) {
      const result = await client.callTool({ name: 'ambercast_perform', arguments: { action: 'wrong' } });
      expect(JSON.parse(toolText(result))).toMatchObject({ rejectionsRemaining: remaining });
    }
    genericToolError(await client.callTool({ name: 'ambercast_perform', arguments: { action: 'wrong' } }));
    expect(calls.snapshotForResolution).toBe(1);
    await client.close();
    await server.close();
  });

  it.each([
    ['ambercast_perform'],
    ['ambercast_evaluate_assert'],
  ] as const)('consumes a schema rejection when %s omits required arguments', async (name) => {
    const { controller } = createController();
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);

    const result = await client.callTool({ name });
    expect(result.isError).toBe(true);
    expect(JSON.parse(toolText(result))).toMatchObject({ error: 'schema-mismatch', tool: name, rejectionsRemaining: 2 });
    expect(server.peekLatchedError()).toBeUndefined();
    await client.close();
    await server.close();
  });

  it.each([
    ['null', null],
    ['string', 'wrong'],
    ['number', 42],
    ['array', []],
  ] as const)('rejects explicit %s snapshot arguments at the MCP transport without consuming a schema rejection', async (_label, arguments_) => {
    const { controller, calls } = createController();
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);

    const rejection = client.callTool({ name: 'ambercast_snapshot', arguments: arguments_ as never });

    await expect(rejection).rejects.toThrow(McpError);
    await expect(rejection).rejects.toMatchObject({ code: ErrorCode.InternalError });
    expect(server.peekLatchedError()).toBeUndefined();
    expect(calls).toStrictEqual({ perform: 0, evaluateAssert: 0, snapshotForResolution: 0 });

    for (const remaining of [2, 1, 0]) {
      const result = await client.callTool({ name: 'ambercast_perform', arguments: { action: 'wrong' } });
      expect(JSON.parse(toolText(result))).toMatchObject({ error: 'schema-mismatch', rejectionsRemaining: remaining });
      expect(server.peekLatchedError()).toBeUndefined();
    }
    expect(calls).toStrictEqual({ perform: 0, evaluateAssert: 0, snapshotForResolution: 0 });
    await client.close();
    await server.close();
  });

  it.each([
    ['controller error', new Error('browser failure')],
    ['controller integrity rejection', new IntegrityViolationError('controller rejected invalid trace')],
    ['controller secret rejection', new SecretUnresolvedError('secret unavailable', { secretRef: 'password' })],
  ])('latches %s and prevents a second controller call', async (_label, error) => {
    const { controller, calls } = createController({ snapshotForResolution: async () => { throw error; } });
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);

    const first = await client.callTool({ name: 'ambercast_snapshot', arguments: {} });
    const latched = server.peekLatchedError();
    const later = await client.callTool({ name: 'ambercast_snapshot', arguments: {} });

    expect(first.isError).toBe(true);
    expect(later.isError).toBe(true);
    expect(latched).toBe(error);
    expect(server.peekLatchedError()).toBe(latched);
    expect(calls).toStrictEqual({ perform: 0, evaluateAssert: 0, snapshotForResolution: 1 });
    await client.close();
    await server.close();
  });

  it('latches an out-of-grant fill-secret rejection without leaking the resolved secret', async () => {
    const secretValue = 'MCP_TEST_SECRET_MUST_NOT_LEAK';
    const secretRef = '{{secrets.outside_grant}}';
    const { controller, calls } = createController({
      perform: async () => { throw new IntegrityViolationError(`Secret ${secretValue} is outside allowedSecretRefs.`, { secretRef }); },
    });
    const server = await startAgenticMcpServer(controller);
    const responseBodies: string[] = [];
    const client = await connectClient(server.url, server.token, responseBodies);
    const fillSecret = { type: 'fill-secret', element: { strategy: 'accessibility', role: 'textbox', name: 'Password' }, secretRef } as never;

    const first = await client.callTool({ name: 'ambercast_perform', arguments: { action: fillSecret } });
    const latched = server.peekLatchedError();
    const later = await client.callTool({ name: 'ambercast_snapshot', arguments: {} });
    const fullResponse = responseBodies.join('\n');

    expect(first.isError).toBe(true);
    expect(later.isError).toBe(true);
    expect(latched).toBeInstanceOf(IntegrityViolationError);
    expect(server.peekLatchedError()).toBe(latched);
    expect(calls).toStrictEqual({ perform: 1, evaluateAssert: 0, snapshotForResolution: 0 });
    expect(fullResponse).not.toContain(secretValue);
    await client.close();
    await server.close();
  });

  it('does not leak a resolved-looking fill value from a structured schema mismatch', async () => {
    const secretValue = 'MCP_SCHEMA_SECRET_MUST_NOT_LEAK';
    const { controller, calls } = createController();
    const server = await startAgenticMcpServer(controller);
    const responseBodies: string[] = [];
    const client = await connectClient(server.url, server.token, responseBodies);
    const fill = { type: 'fill', element: { strategy: 'accessibility', role: 'textbox', name: 'Password' }, value: secretValue };

    const result = await client.callTool({ name: 'ambercast_perform', arguments: { action: fill, extra: true } });

    expect(result.isError).toBe(true);
    expect(toolText(result)).toBe(JSON.stringify(mismatchBody('ambercast_perform', [
      { code: 'unrecognized_keys', path: [], keyCount: 1 },
    ], 2)));
    expect(server.peekLatchedError()).toBeUndefined();
    expect(calls).toStrictEqual({ perform: 0, evaluateAssert: 0, snapshotForResolution: 0 });
    expect(responseBodies.join('\n')).not.toContain(secretValue);
    await client.close();
    await server.close();
  });

  it('does not echo a malformed fill-secret reference from a structured schema mismatch', async () => {
    const malformedSecretRef = '{{secrets.malformed secret}}';
    const { controller, calls } = createController();
    const server = await startAgenticMcpServer(controller);
    const responseBodies: string[] = [];
    const client = await connectClient(server.url, server.token, responseBodies);
    const fillSecret = { type: 'fill-secret', element: { strategy: 'accessibility', role: 'textbox', name: 'Password' }, secretRef: malformedSecretRef };

    const result = await client.callTool({ name: 'ambercast_perform', arguments: { action: fillSecret } });

    expect(result.isError).toBe(true);
    expect(toolText(result)).toBe(JSON.stringify(mismatchBody('ambercast_perform', [
      { code: 'invalid_format', path: ['action', 'secretRef'] },
    ], 2)));
    expect(server.peekLatchedError()).toBeUndefined();
    expect(calls).toStrictEqual({ perform: 0, evaluateAssert: 0, snapshotForResolution: 0 });
    expect(toolText(result)).not.toContain(malformedSecretRef);
    expect(responseBodies.join('\n')).not.toContain(malformedSecretRef);
    await client.close();
    await server.close();
  });

  it('TEST-13 lists the three SPEC-4 tool descriptions byte-for-byte', async () => {
    const { controller } = createController();
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);

    const listed = await client.listTools();

    expect(listed.tools.map((tool) => [tool.name, tool.description])).toStrictEqual([
      ['ambercast_perform', descriptions.ambercast_perform],
      ['ambercast_evaluate_assert', descriptions.ambercast_evaluate_assert],
      ['ambercast_snapshot', descriptions.ambercast_snapshot],
    ]);
    await client.close();
    await server.close();
  });

  it.each([
    ['invalid_type', 'ambercast_perform', { action: 'wrong' }, [{ code: 'invalid_type', path: ['action'], expected: 'object' }]],
    ['invalid_value', 'ambercast_evaluate_assert', { check: { ...(check as Record<string, unknown>), type: 'not-assert' } }, [{ code: 'invalid_value', path: ['check', 'type'], values: ['assert'] }]],
    ['unrecognized_keys', 'ambercast_snapshot', { extra: true }, [{ code: 'unrecognized_keys', path: [], keyCount: 1 }]],
    ['invalid_union', 'ambercast_evaluate_assert', { check: { type: 'assert', check: 'not-a-check' } }, [{ code: 'invalid_union', path: ['check', 'check'] }]],
  ] as const)('uses the closed schema-mismatch allowlist for %s', async (_label, name, arguments_, issues) => {
    const { controller } = createController();
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);

    const result = await client.callTool({ name, arguments: arguments_ });
    const body = JSON.parse(toolText(result));

    expect(body.issues).toStrictEqual(issues);
    if (_label === 'invalid_union') {
      expect(JSON.stringify(body)).not.toMatch(/errors|note|discriminator|message|input/);
    }
    await client.close();
    await server.close();
  });

  it('preserves schema issue order and duplicates through the public MCP result', async () => {
    const { controller } = createController();
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);

    const result = await client.callTool({ name: 'ambercast_evaluate_assert', arguments: { check: 'wrong', criterionId: 1 } });

    expect(JSON.parse(toolText(result)).issues).toStrictEqual([
      { code: 'invalid_type', path: ['check'], expected: 'object' },
      { code: 'invalid_type', path: ['criterionId'], expected: 'string' },
    ]);
    await client.close();
    await server.close();
  });

  it('pins the producer-bundle fingerprint for browser-state guidance', () => {
    expect(computePlanProducerBundleFingerprint(liveProducerBundleInputs())).toBe('1591e1f8338d104553107126e5a220c7bc1fa6982564729ac1742cd2c98a4981');
  });

  it('projects a terminal schema latch into the case report without attempts', async () => {
    const { controller } = createController();
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);
    for (let index = 0; index < 4; index += 1) {
      await client.callTool({ name: 'ambercast_perform', arguments: { action: 'wrong' } });
    }

    const latched = server.peekLatchedError();
    expect(latched).toBeInstanceOf(AiResponseInvalidError);
    const report = reportError(latched as AiResponseInvalidError, { scope: 'case', caseId: 'case-379' });

    expect(report).toMatchObject({
      scope: 'case', caseId: 'case-379', kind: 'environment', code: 'AI_RESPONSE_INVALID',
      details: { issues: [{ code: 'schema-mismatch', path: ['action'] }] },
    });
    expect((report as { details?: Record<string, unknown> }).details).not.toHaveProperty('attempts');
    expect(ERROR_DETAILS_KEY_ORDER.AI_RESPONSE_INVALID).toStrictEqual(['issues', 'attempts']);
    await client.close();
    await server.close();
  });

  it('serializes concurrent schema rejections into three corrections and one terminal latch', async () => {
    const { controller } = createController();
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);
    const rejected = [
      { name: 'ambercast_perform', arguments_: { action: 'wrong' }, terminalIssues: [{ code: 'schema-mismatch', path: ['action'] }] },
      { name: 'ambercast_evaluate_assert', arguments_: { check: 'wrong', criterionId: 1 }, terminalIssues: [{ code: 'schema-mismatch', path: ['check'] }, { code: 'schema-mismatch', path: ['criterionId'] }] },
      { name: 'ambercast_snapshot', arguments_: { extra: true }, terminalIssues: [{ code: 'schema-mismatch', path: [] }] },
      { name: 'ambercast_perform', arguments_: { action: 'wrong', extra: true }, terminalIssues: [{ code: 'schema-mismatch', path: ['action'] }, { code: 'schema-mismatch', path: [] }] },
    ] as const;
    const results = await Promise.all(rejected.map(({ name, arguments_ }) => client.callTool({ name, arguments: arguments_ })));

    const corrections = results
      .filter((result) => toolText(result) !== 'Agentic MCP request failed.')
      .map((result) => JSON.parse(toolText(result)).rejectionsRemaining)
      .sort();
    expect(corrections).toStrictEqual([0, 1, 2]);
    const terminalIndex = results.findIndex((result) => toolText(result) === 'Agentic MCP request failed.');
    expect(terminalIndex).not.toBe(-1);
    expect(results.filter((result) => toolText(result) === 'Agentic MCP request failed.')).toHaveLength(1);
    const terminal = rejected[terminalIndex]!;
    const latched = server.peekLatchedError();
    expect(latched).toBeInstanceOf(AiResponseInvalidError);
    expect(latched).toMatchObject({
      message: `The ${terminal.name} input does not match the required schema after 3 rejected calls.`,
    });
    expect((latched as AiResponseInvalidError).details!.issues).toStrictEqual(terminal.terminalIssues);
    await client.close();
    await server.close();
  });

  it('returns three target-resolution corrections, then latches the fourth and rejects later tools', async () => {
    const { controller } = createController({
      perform: async () => { throw new AgenticTargetRejection('ambercast_perform', 'element-not-found'); },
    });
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);

    for (const [index, remaining] of [2, 1, 0].entries()) {
      const result = await client.callTool({ name: 'ambercast_perform', arguments: { action } });
      expect(result.isError).toBe(true);
      expect(JSON.parse(toolText(result))).toStrictEqual(targetBody('ambercast_perform', 'element-not-found', remaining));
      expect(server.peekLatchedError()).toBeUndefined();
      expect(index).toBeLessThan(3);
    }
    genericToolError(await client.callTool({ name: 'ambercast_perform', arguments: { action } }));
    expect(server.peekLatchedError()).toMatchObject({
      tool: 'ambercast_perform', reason: 'element-not-found', exhausted: true,
    });
    expect(server.peekLatchedError()).toBeInstanceOf(AgenticTargetRejection);
    genericToolError(await client.callTool({ name: 'ambercast_snapshot', arguments: {} }));
    await client.close();
    await server.close();
  });

  // This exercises the adapter's MCP latch; AgenticStepFailedError is wrapped one layer up by the usecase,
  // whose private executeAgentic has no MCP-specific budget (run.test.ts TEST-6a).
  it.each(['recovered', 'exhausted'] as const)('passes %s target rejection through the real MCP executor boundary', async (mode) => {
    let observedRejections = 0;
    const { controller, calls } = createController({
      perform: async () => {
        if (mode === 'exhausted' || observedRejections === 0) {
          observedRejections += 1;
          throw new AgenticTargetRejection('ambercast_perform', 'element-not-found');
        }
      },
    });
    const request = {
      instructionPrompt: 'Continue to the next page.', allowedSecretRefs: [], allowedRunRefs: [],
      trustedInstructionCoverage: [], controller,
    };
    let mcpUrl = '';
    let mcpToken = '';
    const invocation = async (url: string, token: string) => {
      mcpUrl = url;
      mcpToken = token;
      return {
        command: 'test-provider', args: [], env: {}, cleanup: async () => undefined,
        readFinalOutcome: async () => ({ outcome: 'success' as const }),
      };
    };
    const run: CommandRunner = async (_command, _args, options) => {
      const result = { outcome: 'exited' as const, stdout: '', stderr: '', exitCode: 0 };
      let client: Client | undefined;
      try {
        client = await connectClient(mcpUrl, mcpToken);
        const callsToMake = mode === 'exhausted' ? AGENTIC_TARGET_REJECTION_LIMIT + 1 : 2;
        for (let index = 0; index < callsToMake; index += 1) {
          const result = await client.callTool({ name: 'ambercast_perform', arguments: { action } });
          if (index < AGENTIC_TARGET_REJECTION_LIMIT && (mode === 'exhausted' || index === 0)) {
            expect(JSON.parse(toolText(result))).toStrictEqual(targetBody(
              'ambercast_perform', 'element-not-found', AGENTIC_TARGET_REJECTION_LIMIT - index - 1,
            ));
          } else if (mode === 'exhausted') {
            genericToolError(result);
          } else {
            expect(result.isError).not.toBe(true);
          }
        }
      } finally {
        try {
          await client?.close();
        } finally {
          options?.onChildSettled?.(result);
        }
      }
      return result;
    };

    // The shipped executor serializes calls; concurrent MCP latch accounting is outside this contract.
    if (mode === 'exhausted') {
      await expect(executeAgentic(request, run, invocation)).rejects.toMatchObject({
        tool: 'ambercast_perform', reason: 'element-not-found', exhausted: true,
      });
      expect(observedRejections).toBe(AGENTIC_TARGET_REJECTION_LIMIT + 1);
    } else {
      await expect(executeAgentic(request, run, invocation)).resolves.toEqual({ outcome: 'success' });
      expect(observedRejections).toBe(1);
    }
    expect(calls.perform).toBe(mode === 'exhausted' ? observedRejections : observedRejections + 1);
  });

  it('ignores an externally supplied exhausted flag but latches a mismatched tool identity immediately', async () => {
    const recoverable = createController({
      perform: async () => { throw new AgenticTargetRejection('ambercast_perform', 'element-not-found', true); },
    });
    const first = await startAgenticMcpServer(recoverable.controller);
    const firstClient = await connectClient(first.url, first.token);
    expect(JSON.parse(toolText(await firstClient.callTool({ name: 'ambercast_perform', arguments: { action } })))).toStrictEqual(
      targetBody('ambercast_perform', 'element-not-found', 2),
    );
    await firstClient.close(); await first.close();

    const mismatch = createController({
      perform: async () => { throw new AgenticTargetRejection('ambercast_evaluate_assert', 'navigation-stale'); },
    });
    const second = await startAgenticMcpServer(mismatch.controller);
    const secondClient = await connectClient(second.url, second.token);
    genericToolError(await secondClient.callTool({ name: 'ambercast_perform', arguments: { action } }));
    expect(second.peekLatchedError()).toMatchObject({ tool: 'ambercast_evaluate_assert', reason: 'navigation-stale' });
    await secondClient.close(); await second.close();
  });

  it('does not reset target rejection budget after snapshot or a successful assertion', async () => {
    let attempts = 0;
    const { controller } = createController({
      evaluateAssert: async () => {
        attempts += 1;
        if (attempts === 1 || attempts > 2) throw new AgenticTargetRejection('ambercast_evaluate_assert', 'navigation-stale');
        return { passed: true };
      },
    });
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);
    expect(JSON.parse(toolText(await client.callTool({ name: 'ambercast_evaluate_assert', arguments: { check } })))).toStrictEqual(
      targetBody('ambercast_evaluate_assert', 'navigation-stale', 2),
    );
    expect((await client.callTool({ name: 'ambercast_snapshot', arguments: {} })).isError).not.toBe(true);
    expect((await client.callTool({ name: 'ambercast_evaluate_assert', arguments: { check } })).isError).not.toBe(true);
    for (const remaining of [1, 0]) {
      expect(JSON.parse(toolText(await client.callTool({ name: 'ambercast_evaluate_assert', arguments: { check } })))).toStrictEqual(
        targetBody('ambercast_evaluate_assert', 'navigation-stale', remaining),
      );
    }
    genericToolError(await client.callTool({ name: 'ambercast_evaluate_assert', arguments: { check } }));
    await client.close(); await server.close();
  });

  it('preserves the first exhausted budget across target and schema rejection budgets', async () => {
    const targetThenSchema = createController({
      perform: async () => { throw new AgenticTargetRejection('ambercast_perform', 'element-not-found'); },
    });
    const first = await startAgenticMcpServer(targetThenSchema.controller);
    const firstClient = await connectClient(first.url, first.token);
    for (let index = 0; index < 2; index += 1) await firstClient.callTool({ name: 'ambercast_perform', arguments: { action } });
    for (let index = 0; index < 4; index += 1) await firstClient.callTool({ name: 'ambercast_perform', arguments: { action: 'wrong' } });
    expect(first.peekLatchedError()).toBeInstanceOf(AiResponseInvalidError);
    genericToolError(await firstClient.callTool({ name: 'ambercast_perform', arguments: { action } }));
    await firstClient.close(); await first.close();

    let targetAttempts = 0;
    const schemaThenTarget = createController({
      perform: async () => {
        targetAttempts += 1;
        throw new AgenticTargetRejection(
          'ambercast_perform',
          targetAttempts === 4 ? 'navigation-stale' : 'element-not-found',
        );
      },
    });
    const second = await startAgenticMcpServer(schemaThenTarget.controller);
    const secondClient = await connectClient(second.url, second.token);
    for (let index = 0; index < 3; index += 1) await secondClient.callTool({ name: 'ambercast_perform', arguments: { action: 'wrong' } });
    for (let index = 0; index < 4; index += 1) await secondClient.callTool({ name: 'ambercast_perform', arguments: { action } });
    expect(second.peekLatchedError()).toMatchObject({
      exhausted: true,
      reason: 'navigation-stale',
    });
    expect(second.peekLatchedError()).toBeInstanceOf(AgenticTargetRejection);
    await secondClient.close(); await second.close();
  });

  it('latches a plain controller Error on its first throw', async () => {
    const error = new Error('boom');
    const { controller } = createController({ perform: async () => { throw error; } });
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);
    genericToolError(await client.callTool({ name: 'ambercast_perform', arguments: { action } }));
    expect(server.peekLatchedError()).toBe(error);
    genericToolError(await client.callTool({ name: 'ambercast_snapshot', arguments: {} }));
    await client.close(); await server.close();
  });

  it('serializes four concurrent target rejections into three corrections and one terminal latch', async () => {
    const { controller } = createController({
      perform: async () => { throw new AgenticTargetRejection('ambercast_perform', 'element-not-found'); },
    });
    const server = await startAgenticMcpServer(controller);
    const client = await connectClient(server.url, server.token);
    const results = await Promise.all(Array.from({ length: 4 }, () => client.callTool({ name: 'ambercast_perform', arguments: { action } })));
    const remaining = results.filter((result) => toolText(result) !== 'Agentic MCP request failed.').map((result) => JSON.parse(toolText(result)).rejectionsRemaining).sort();
    expect(remaining).toStrictEqual([0, 1, 2]);
    expect(results.filter((result) => toolText(result) === 'Agentic MCP request failed.')).toHaveLength(1);
    expect(server.peekLatchedError()).toBeInstanceOf(AgenticTargetRejection);
    await client.close(); await server.close();
  });
});
