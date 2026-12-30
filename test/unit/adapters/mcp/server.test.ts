import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { ElicitRequestSchema, type CallToolResult, type ClientCapabilities, type ElicitRequest, type ElicitResult, type ServerNotification, type ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMcpServer } from '#adapters/mcp/server.js';
import type { McpServerDeps } from '#adapters/mcp/types.js';
import { createSystemClock } from '#adapters/system/system-clock.js';
import type { Clock } from '#ports/system.js';

const toolNames = [
  'ambercast_generate',
  'ambercast_run',
  'ambercast_check',
  'ambercast_heal',
  'ambercast_job_status',
  'ambercast_job_cancel',
] as const;

function fakeDeps(overrides: Partial<McpServerDeps> = {}): McpServerDeps {
  const success = async () => ({ exitCode: 0, envelope: { summary: 'ok' } });
  const fake = <T extends (...args: never[]) => Promise<unknown>>(impl: T = success as T): T => vi.fn(impl) as T;
  const applySuccess = async (_token: string, confirm: 'authorized' | 'declined' | 'interrupted') => {
    if (confirm === 'authorized') return { kind: 'report' as const, exitCode: 0, envelope: { summary: 'applied' } };
    if (confirm === 'declined') return { kind: 'report' as const, exitCode: 0, envelope: { summary: 'declined' } };
    return { kind: 'report' as const, exitCode: 1, envelope: { summary: 'interrupted' } };
  };
  return {
    sessionRoot: '/workspace',
    version: '0.6.0',
    stderr: new PassThrough(),
    generate: fake(),
    run: fake(),
    check: fake(),
    healPreview: fake(),
    applyHeal: fake(applySuccess),
    ...overrides,
  };
}

type ConnectedServer = ReturnType<typeof createMcpServer>;
const connections: Array<{ client: Client; server: ConnectedServer }> = [];

async function connect(
  deps: McpServerDeps,
  options?: { readonly signal?: AbortSignal; readonly syncWaitMs?: number; readonly clock?: Clock },
  clientOptions?: { capabilities?: ClientCapabilities; onElicit?: (request: ElicitRequest) => ElicitResult | Promise<ElicitResult> },
): Promise<Client> {
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(deps, { ...options, clock: options?.clock ?? createSystemClock() });
  const client = new Client({ name: 'ambercast-server-test', version: '1.0.0' }, clientOptions?.capabilities === undefined ? {} : { capabilities: clientOptions.capabilities });
  if (clientOptions?.onElicit !== undefined) client.setRequestHandler(ElicitRequestSchema, clientOptions.onElicit);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  connections.push({ client, server });
  return client;
}

afterEach(async () => {
  for (const { client, server } of connections.splice(0)) {
    await client.close();
    await server.close();
  }
});

describe('mcp/server', () => {
  it('introduces the required purpose and workflow guidance in the initialization instructions (TEST-B2)', async () => {
    const client = await connect(fakeDeps());
    const instructions = client.getInstructions();

    expect(instructions).toBeDefined();
    expect(instructions).toMatch(/^Use this server to run and repair keystroke E2E tests with ambercast/);
    expect(instructions!.length).toBeLessThanOrEqual(300);
    expect(instructions).toMatch(/^[\x20-\x7E]+$/);
    for (const name of ['generate', 'run', 'check', 'heal', 'job_status', 'job_cancel']) {
      expect(instructions).toContain(name);
    }
  });

  it('consumes before elicitation and never creates an apply job', async () => {
    const token = 'a'.repeat(32);
    const applyArgs = { dryRun: false, applyToken: token };
    let elapsed = 1_000;
    const clock: Clock = { now: () => new Date(0), monotonicMs: () => elapsed, sleep: async () => {} };
    const beginHealApply = vi.fn(async () => ({ proceed: true as const, cases: [{ file: 'one.test.md', healingSummary: 'repair one' }] }));
    const settleHealApply = vi.fn(async () => ({ kind: 'report' as const, exitCode: 0, envelope: { applied: true } }));
    const finalizeHealApply = vi.fn();
    const onElicit = vi.fn(async () => {
      expect(beginHealApply).toHaveBeenCalledExactlyOnceWith(token, expect.anything());
      expect((await client.callTool({ name: 'ambercast_job_status', arguments: {} })).structuredContent).toEqual({ jobs: [] });
      elapsed += 600_001;
      return { action: 'accept' as const, content: { confirm: true } };
    });
    const client = await connect(fakeDeps({ beginHealApply, settleHealApply, finalizeHealApply }), { clock }, { capabilities: { elicitation: { form: {} } }, onElicit });
    const result = await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    expect(result).toMatchObject({ isError: false, structuredContent: { applied: true } });
    expect(result._meta).not.toHaveProperty('job');
    expect((await client.callTool({ name: 'ambercast_job_status', arguments: {} })).structuredContent).toEqual({ jobs: [] });
    expect(settleHealApply).toHaveBeenCalledExactlyOnceWith(token, 'authorized', expect.anything(), expect.anything());
    expect(finalizeHealApply).toHaveBeenCalledExactlyOnceWith(token);
  });

  it('consumes and interrupts a queued apply on original-request abort before TTL expiry', async () => {
    const token = 'a'.repeat(32);
    const applyArgs = { dryRun: false, applyToken: token };
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let elapsed = 0;
    const clock: Clock = { now: () => new Date(0), monotonicMs: () => elapsed, sleep: async () => {} };
    let consumed = false;
    const beginHealApply = vi.fn(async () => {
      if (consumed) return { proceed: false as const, outcome: { kind: 'report' as const, exitCode: 1, envelope: { interrupted: true } } };
      if (elapsed >= 600_000) return { proceed: false as const, outcome: { kind: 'error' as const, code: 'EXPIRED_TOKEN', message: 'expired' } };
      consumed = true;
      return { proceed: true as const, cases: [] };
    });
    const settleHealApply = vi.fn(async () => ({ kind: 'report' as const, exitCode: 1, envelope: { interrupted: true } }));
    const client = await connect(fakeDeps({
      run: vi.fn(async () => { entered(); await blocked; return { exitCode: 0, envelope: {} }; }),
      beginHealApply, settleHealApply,
    }), { clock });
    const first = client.callTool({ name: 'ambercast_run', arguments: {} });
    await started;
    const controller = new AbortController();
    const pending = client.callTool({ name: 'ambercast_heal', arguments: applyArgs }, undefined, { signal: controller.signal });
    try {
      await setImmediate();
      controller.abort();
      await pending.catch(() => undefined);
      await vi.waitFor(() => expect(settleHealApply).toHaveBeenCalledExactlyOnceWith(token, 'interrupted', expect.anything(), expect.anything()));
      elapsed = 600_001;
      release();
      const replay = await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
      expect(replay).toMatchObject({ isError: false, structuredContent: { interrupted: true } });
      expect(beginHealApply).toHaveBeenCalledTimes(2);
      expect(settleHealApply).toHaveBeenCalledTimes(1);
      expect((await first).isError).toBe(false);
    } finally { release(); await first.catch(() => undefined); }
  });
  it('accepts the C3 maximum wait of 45000 ms', async () => {
    const client = await connect(fakeDeps());
    const result = await client.callTool({ name: 'ambercast_job_status', arguments: { jobId: 'missing', waitMs: 45_000 } });
    expect(result.content).toEqual([{ type: 'text', text: 'JOB_NOT_FOUND: missing' }]);
    expect(result).not.toHaveProperty('_meta');
  });

  it('lists jobs newest first with one text line per job and a no jobs line', async () => {
    let wall = new Date('2026-01-01T00:00:00.000Z');
    const clock: Clock = { now: () => wall, monotonicMs: () => 0, sleep: async () => {} };
    const client = await connect(fakeDeps(), { clock });
    expect((await client.callTool({ name: 'ambercast_job_status', arguments: {} })).content).toEqual([{ type: 'text', text: 'no jobs' }]);
    const first = await client.callTool({ name: 'ambercast_run', arguments: {} });
    wall = new Date('2026-01-02T00:00:00.000Z');
    const second = await client.callTool({ name: 'ambercast_generate', arguments: {} });
    const third = await client.callTool({ name: 'ambercast_heal', arguments: {} });
    const listing = await client.callTool({ name: 'ambercast_job_status', arguments: {} });
    const firstId = (first._meta?.job as { jobId: string }).jobId;
    const secondId = (second._meta?.job as { jobId: string }).jobId;
    const thirdId = (third._meta?.job as { jobId: string }).jobId;
    expect((listing.structuredContent as { jobs: Array<{ jobId: string }> }).jobs.map((job) => job.jobId)).toEqual([[secondId, thirdId].sort()[0], [secondId, thirdId].sort()[1], firstId]);
    const newestLines = [[secondId, 'generate'], [thirdId, 'heal']].sort(([a], [b]) => a!.localeCompare(b!)).map(([id, tool]) => `${id} completed ${tool} 2026-01-02T00:00:00.000Z`);
    expect(listing.content).toEqual([{ type: 'text', text: `${newestLines.join('\n')}\n${firstId} completed run 2026-01-01T00:00:00.000Z` }]);
  });

  it('keeps the B7 progress phrase on the record without a client progress token', async () => {
    let send!: Parameters<McpServerDeps['run']>[1]['sendNotification'];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const run = vi.fn(async (_input: unknown, progress: Parameters<McpServerDeps['run']>[1]) => {
      send = progress.sendNotification;
      await blocked;
      return { exitCode: 0, envelope: {} };
    });
    const client = await connect(fakeDeps({ run }), { syncWaitMs: 0 });
    const handle = await client.callTool({ name: 'ambercast_run', arguments: {} });
    const jobId = (handle.structuredContent as { jobId: string }).jobId;
    try {
      await send({ method: 'internal/run-event' });
      await send({ method: 'notifications/progress', params: { progressToken: jobId, progress: 1, message: 'run: step one started' } });
      const status = await client.callTool({ name: 'ambercast_job_status', arguments: { jobId } });
      expect(status.structuredContent).toMatchObject({ progress: 1, statusMessage: 'run: step one started' });
    } finally { release(); }
  });

  it('stops forwarding progress after a handle while continuing record updates', async () => {
    let send!: Parameters<McpServerDeps['run']>[1]['sendNotification'];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const client = await connect(fakeDeps({ run: vi.fn(async (_input, progress) => {
      send = progress.sendNotification;
      await blocked;
      return { exitCode: 0, envelope: {} };
    }) }), { syncWaitMs: 0 });
    const received: unknown[] = [];
    const handle = await client.callTool({ name: 'ambercast_run', arguments: {} }, undefined, { onprogress: (notification) => { received.push(notification); } });
    const jobId = (handle.structuredContent as { jobId: string }).jobId;
    try {
      await send({ method: 'internal/run-event' });
      await send({ method: 'notifications/progress', params: { progressToken: jobId, progress: 1, message: 'run: later event' } });
      expect(received).toEqual([]);
      const status = await client.callTool({ name: 'ambercast_job_status', arguments: { jobId } });
      expect(status.structuredContent).toMatchObject({ progress: 1, statusMessage: 'run: later event' });
    } finally { release(); }
  });

  it('turns response rendering exceptions into failed jobs with the error name', async () => {
    const client = await connect(fakeDeps({ run: vi.fn(async () => ({ exitCode: 0, envelope: { toJSON: () => { throw new TypeError('secret detail'); } } })) }));
    const result = await client.callTool({ name: 'ambercast_run', arguments: {} });
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'JOB_FAILED: the job crashed unexpectedly (TypeError)' }], _meta: { job: { status: 'failed' } } });
  });

  it('reports a circular response rendering crash with the failed job identity (TEST-C2)', async () => {
    const envelope: Record<string, unknown> = {};
    envelope.self = envelope;
    const stderr = new PassThrough();
    const reportJobCrash = vi.fn(({ jobId, tool, name }: { jobId: string; tool: string; name: string }) => {
      stderr.write(`ambercast mcp: job ${jobId} (${tool}) crashed unexpectedly (${name}). Set AMBERCAST_DEBUG=1 to print the message and stack; they may contain sensitive data.\n`);
    });
    const client = await connect(fakeDeps({
      run: vi.fn(async () => ({ exitCode: 0, envelope })),
      stderr,
      reportJobCrash,
    }));

    const result = await client.callTool({ name: 'ambercast_run', arguments: {} });
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'JOB_FAILED: the job crashed unexpectedly (TypeError)' }],
      _meta: { job: { status: 'failed', tool: 'run' } },
    });
    const jobId = (result._meta as { job: { jobId: string } }).job.jobId;
    expect(reportJobCrash).toHaveBeenCalledTimes(1);
    expect(reportJobCrash).toHaveBeenCalledWith({ jobId, tool: 'run', name: 'TypeError' }, expect.any(TypeError));
    expect(stderr.read()?.toString()).toBe(`ambercast mcp: job ${jobId} (run) crashed unexpectedly (TypeError). Set AMBERCAST_DEBUG=1 to print the message and stack; they may contain sensitive data.\n`);
    expect(stderr.read()).toBeNull();
  });

  it('expires terminal jobs using monotonic time despite wall-clock changes', async () => {
    let elapsed = 0;
    let wall = new Date('2026-01-01T00:00:00.000Z');
    const clock: Clock = { now: () => wall, monotonicMs: () => elapsed, sleep: async () => {} };
    const client = await connect(fakeDeps(), { clock });
    const result = await client.callTool({ name: 'ambercast_run', arguments: {} });
    const jobId = (result._meta?.job as { jobId: string }).jobId;
    elapsed = 1_800_000;
    wall = new Date('2025-01-01T00:00:00.000Z');
    const status = await client.callTool({ name: 'ambercast_job_status', arguments: { jobId } });
    expect(status.content).toEqual([{ type: 'text', text: `JOB_NOT_FOUND: ${jobId}` }]);
  });

  it('cancels a queued job when its original request aborts before FIFO release', async () => {
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const running = new Promise<void>((resolve) => { started = resolve; });
    const healPreview = vi.fn(async () => ({ exitCode: 0, envelope: {} }));
    const client = await connect(fakeDeps({
      run: vi.fn(async () => { started(); await blocked; return { exitCode: 0, envelope: {} }; }),
      healPreview,
    }));
    const first = client.callTool({ name: 'ambercast_run', arguments: {} });
    await running;
    const controller = new AbortController();
    const second = client.callTool({ name: 'ambercast_heal', arguments: {} }, undefined, { signal: controller.signal });
    try {
      await setImmediate();
      controller.abort();
      await expect(second).rejects.toThrow();
      const listing = await client.callTool({ name: 'ambercast_job_status', arguments: {} });
      expect((listing.structuredContent as { jobs: Array<{ tool: string; status: string; statusMessage: string }> }).jobs)
        .toContainEqual(expect.objectContaining({ tool: 'heal', status: 'cancelled', statusMessage: 'cancelled before start' }));
      expect(healPreview).not.toHaveBeenCalled();
    } finally { release(); }
    await first;
  });

  it('does not cancel a queued job when the original request aborts after its handle was already returned', async () => {
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const running = new Promise<void>((resolve) => { started = resolve; });
    const healPreview = vi.fn(async () => ({ exitCode: 0, envelope: {} }));
    const client = await connect(fakeDeps({
      run: vi.fn(async () => { started(); await blocked; return { exitCode: 0, envelope: {} }; }),
      healPreview,
    }), { syncWaitMs: 0 });
    const first = client.callTool({ name: 'ambercast_run', arguments: {} });
    await running;
    const controller = new AbortController();
    try {
      const handle = await client.callTool({ name: 'ambercast_heal', arguments: {} }, undefined, { signal: controller.signal });
      const jobId = (handle.structuredContent as { jobId: string }).jobId;
      expect(jobId).toBeDefined();
      controller.abort();
      release();
      await vi.waitFor(async () => {
        const listing = await client.callTool({ name: 'ambercast_job_status', arguments: {} });
        expect((listing.structuredContent as { jobs: Array<{ jobId: string; status: string }> }).jobs)
          .toContainEqual(expect.objectContaining({ jobId, status: 'completed' }));
      });
      expect(healPreview).toHaveBeenCalled();
    } finally { release(); }
    await first;
  });

  it('routes a running original-request abort through job cancellation', async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const run = vi.fn(async (_input: unknown, _progress: unknown, signal?: AbortSignal) => {
      started();
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
      return { exitCode: 3, envelope: { errors: [{ scope: 'run', code: 'INTERRUPTED' }] } };
    });
    const client = await connect(fakeDeps({ run }));
    const controller = new AbortController();
    const pending = client.callTool({ name: 'ambercast_run', arguments: {} }, undefined, { signal: controller.signal });
    await running;
    controller.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(async () => {
      const listing = await client.callTool({ name: 'ambercast_job_status', arguments: {} });
      expect((listing.structuredContent as { jobs: Array<{ status: string }> }).jobs[0]?.status).toBe('cancelled');
    });
  });

  it('suppresses progress emitted while original-request cancellation is waiting (TEST-448-E2)', async () => {
    const forwarded = vi.fn();
    const register = McpServer.prototype.registerTool;
    const registration = vi.spyOn(McpServer.prototype, 'registerTool').mockImplementation(function (this: McpServer, ...args) {
      const tool = Reflect.apply(register, this, args) as ReturnType<typeof register>;
      if (args[0] === 'ambercast_run' && typeof tool.handler === 'function') {
        type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
        const handler = tool.handler as (input: unknown, extra: Extra) => CallToolResult | Promise<CallToolResult>;
        // Spy before the SDK independently suppresses transport sends on abort.
        tool.handler = ((input: unknown, extra: Extra) => handler(input, {
          ...extra,
          sendNotification: async (notification) => {
            forwarded(notification);
            await extra.sendNotification(notification);
          },
        })) as typeof tool.handler;
      }
      return tool;
    });
    const emitted = vi.fn();
    const run = vi.fn<McpServerDeps['run']>(async (_input, progress, signal) => {
      const aborted = new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
      await progress.sendNotification({ method: 'notifications/progress', params: { progress: 0 } });
      await aborted;
      await progress.sendNotification({ method: 'notifications/progress', params: { progress: 1 } });
      emitted();
      return { exitCode: 3, envelope: { errors: [{ scope: 'run', code: 'INTERRUPTED' }] } };
    });
    try {
      const client = await connect(fakeDeps({ run }));
      const controller = new AbortController();
      const request = client.callTool({ name: 'ambercast_run', arguments: {} }, undefined, {
        signal: controller.signal, timeout: 1500, onprogress: vi.fn(),
      });
      const rejected = expect(request).rejects.toThrow();
      try {
        await vi.waitFor(() => expect(forwarded).toHaveBeenCalledWith(
          expect.objectContaining({ method: 'notifications/progress', params: expect.objectContaining({ progress: 0 }) }),
        ));
        forwarded.mockClear();
      } finally {
        controller.abort();
        await rejected;
      }
      await vi.waitFor(() => expect(emitted).toHaveBeenCalledOnce());
      expect(forwarded).not.toHaveBeenCalled();
    } finally {
      registration.mockRestore();
    }
  });

  it('releases an aborted job_status long poll without cancelling its job', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const client = await connect(fakeDeps({ run: vi.fn(async () => { await blocked; return { exitCode: 0, envelope: {} }; }) }), { syncWaitMs: 0 });
    const handle = await client.callTool({ name: 'ambercast_run', arguments: {} });
    const jobId = (handle.structuredContent as { jobId: string }).jobId;
    const setTimer = vi.spyOn(globalThis, 'setTimeout');
    const clearTimer = vi.spyOn(globalThis, 'clearTimeout');
    const controller = new AbortController();
    try {
      const pending = client.callTool({ name: 'ambercast_job_status', arguments: { jobId, waitMs: 45_000 } }, undefined, { signal: controller.signal });
      await vi.waitFor(() => expect(setTimer.mock.calls.some(([, ms]) => typeof ms === 'number' && ms > 44_000)).toBe(true));
      const index = setTimer.mock.calls.findIndex(([, ms]) => typeof ms === 'number' && ms > 44_000);
      const timer = setTimer.mock.results[index]?.value;
      controller.abort();
      await expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(clearTimer).toHaveBeenCalledWith(timer));
      const status = await client.callTool({ name: 'ambercast_job_status', arguments: { jobId } });
      expect(status.structuredContent).toMatchObject({ status: 'working' });
    } finally {
      setTimer.mockRestore();
      clearTimer.mockRestore();
      release();
    }
  });

  it('marks queued jobs as server shutting down during drain', async () => {
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const running = new Promise<void>((resolve) => { started = resolve; });
    const drain = new AbortController();
    const client = await connect(fakeDeps({ run: vi.fn(async () => { started(); await blocked; return { exitCode: 0, envelope: {} }; }) }), { signal: drain.signal });
    const first = client.callTool({ name: 'ambercast_run', arguments: {} });
    await running;
    const second = client.callTool({ name: 'ambercast_heal', arguments: {} });
    try {
      await setImmediate();
      drain.abort();
      const listing = await client.callTool({ name: 'ambercast_job_status', arguments: {} });
      expect((listing.structuredContent as { jobs: Array<{ tool: string; status: string; statusMessage: string }> }).jobs)
        .toContainEqual(expect.objectContaining({ tool: 'heal', status: 'cancelled', statusMessage: 'server shutting down' }));
    } finally { release(); }
    await Promise.all([first, second]);
  });
  it('lists the six tools in the fixed order with explicit safety annotations (TEST-B3, TEST-C8)', async () => {
    const client = await connect(fakeDeps());
    const { tools } = await client.listTools();

    expect(tools.map(({ name }) => name)).toEqual(toolNames);
    expect(tools.map(({ annotations }) => annotations)).toEqual([
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ]);
    for (const tool of tools) {
      expect(tool.outputSchema).toBeUndefined();
      expect(tool.description?.length).toBeGreaterThan(0);
      expect(tool.description?.length).toBeLessThan(2048);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool._meta).toEqual(tool.name === 'ambercast_heal'
        ? { 'anthropic/requiresUserInteraction': true }
        : undefined);
    }
  });

  it('describes purpose and required input near the start of each tool description (TEST-B3)', async () => {
    const client = await connect(fakeDeps());
    const { tools } = await client.listTools();
    const purpose = [/generat/i, /run|replay/i, /check|validat/i, /heal|repair/i, /job|status/i, /job|cancel/i];
    expect(tools).toHaveLength(purpose.length);
    tools.forEach((tool, index) => {
      const opening = tool.description?.slice(0, 500) ?? '';
      expect(opening).toMatch(/ambercast/i);
      expect(opening).toMatch(purpose[index]!);
      expect(opening).toMatch(/(require|argument|input)/i);
    });
  });

  it.each(toolNames.slice(0, 4))('%s returns the SDK validation result for unknown input keys (TEST-B4)', async (name) => {
    const deps = fakeDeps();
    const client = await connect(deps);
    const result = await client.callTool({ name, arguments: { unknown: 1 } });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringMatching(/^MCP error -32602: Input validation error/) },
    ]);
    expect(deps.generate).not.toHaveBeenCalled();
    expect(deps.run).not.toHaveBeenCalled();
    expect(deps.check).not.toHaveBeenCalled();
    expect(deps.healPreview).not.toHaveBeenCalled();
  });

  it('returns an input validation error for malformed run grep (TEST-B4)', async () => {
    const deps = fakeDeps();
    const client = await connect(deps);
    const result = await client.callTool({ name: 'ambercast_run', arguments: { grep: '(' } });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringMatching(/^MCP error -32602: Input validation error/) },
    ]);
    expect(deps.run).not.toHaveBeenCalled();
  });

  it.each([
    ['ambercast_job_status', { jobId: 'job', unknown: 1 }],
    ['ambercast_job_cancel', { jobId: 'job', unknown: 1 }],
    ['ambercast_job_status', { jobId: 'job', waitMs: -1 }],
    ['ambercast_job_status', { jobId: 'job', waitMs: 1e9 }],
    ['ambercast_job_status', { jobId: '' }],
  ] as const)('%s rejects invalid job input through SDK validation (TEST-C2, TEST-C8)', async (name, args) => {
    const client = await connect(fakeDeps());
    const result = await client.callTool({ name, arguments: args });
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringMatching(/^MCP error -32602: Input validation error/) }],
    });
  });

  it.each([
    ['ambercast_generate', 'generate'],
    ['ambercast_run', 'run'],
    ['ambercast_check', 'check'],
    ['ambercast_heal', 'healPreview'],
  ] as const)('%s invokes only deps.%s with validated input (TEST-B5)', async (name, capability) => {
    const deps = fakeDeps();
    const client = await connect(deps);
    const result = await client.callTool({ name, arguments: {} });

    expect(result.isError).toBe(false);
    expect(deps[capability]).toHaveBeenCalledOnce();
    expect(vi.mocked(deps[capability]).mock.calls[0]?.[0]).toEqual({ allowEmpty: false });
    for (const other of ['generate', 'run', 'check', 'healPreview'] as const) {
      if (other !== capability) expect(deps[other]).not.toHaveBeenCalled();
    }
  });

  it('fills the generate allowEmpty default after validating omitted input (TEST-B4)', async () => {
    const deps = fakeDeps();
    const client = await connect(deps);
    await client.callTool({ name: 'ambercast_generate', arguments: {} });

    expect(vi.mocked(deps.generate).mock.calls[0]?.[0]).toEqual(expect.objectContaining({ allowEmpty: false }));
  });

  it('delivers a run progress notification through the tool call context (TEST-B7)', async () => {
    const received: unknown[] = [];
    const run = vi.fn(async (_input: unknown, progress: Parameters<McpServerDeps['run']>[1]) => {
      expect(progress.progressToken).toEqual(expect.any(Number));
      await progress.sendNotification({
        method: 'notifications/progress',
        params: { progressToken: progress.progressToken, progress: 1, message: 'run: step one started' },
      });
      return { exitCode: 0, envelope: { summary: 'ok' } };
    });
    const client = await connect(fakeDeps({ run }));

    const result = await client.callTool(
      { name: 'ambercast_run', arguments: {} },
      undefined,
      { onprogress: (notification) => { received.push(notification); } },
    );

    expect(result.isError).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(received).toEqual([{ progress: 1, message: 'run: step one started' }]);
  });

  it('returns a synchronous run result when the runtime finishes within the wait (TEST-C1)', async () => {
    const envelope = { summary: 'finished within wait' };
    const client = await connect(fakeDeps({ run: vi.fn(async () => ({ exitCode: 4, envelope })) }));
    const result = await client.callTool({ name: 'ambercast_run', arguments: {} });
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: `exitCode: 4\n${JSON.stringify(envelope)}` }],
      structuredContent: envelope,
      _meta: { exitCode: 4 },
    });
  });


  it.each([
    ['ambercast_generate', 'ambercast_run'],
    ['ambercast_run', 'ambercast_heal'],
    ['ambercast_heal', 'ambercast_generate'],
  ] as const)('serializes %s before %s while the first call is pending (TEST-B8)', async (firstName, secondName) => {
    const calls: string[] = [];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve; });
    const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const makeCall = (name: string) => async () => {
      calls.push(name);
      if (name === firstName) {
        firstStarted();
        await firstBlocked;
      }
      return { exitCode: 0, envelope: { name } };
    };
    const deps = fakeDeps({
      generate: makeCall('ambercast_generate'),
      run: makeCall('ambercast_run'),
      check: makeCall('ambercast_check'),
      healPreview: makeCall('ambercast_heal'),
    });
    const client = await connect(deps);
    const first = client.callTool({ name: firstName, arguments: {} });
    await firstStartedPromise;
    const second = client.callTool({ name: secondName, arguments: {} });

    try {
      await setImmediate();
      expect(calls).toEqual([firstName]);
    } finally {
      releaseFirst();
    }
    await Promise.all([first, second]);
    expect(calls).toEqual([firstName, secondName]);
  });

  it('skips a queued call cancelled by its client and starts the next call after release (TEST-B8)', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const blocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    const deps = fakeDeps({
      run: vi.fn(async () => {
        order.push('first');
        firstStarted();
        await blocked;
        return { exitCode: 0, envelope: {} };
      }),
      healPreview: vi.fn(async () => {
        order.push('cancelled');
        return { exitCode: 0, envelope: {} };
      }),
      generate: vi.fn(async () => {
        order.push('third');
        return { exitCode: 0, envelope: {} };
      }),
    });
    const client = await connect(deps);
    const first = client.callTool({ name: 'ambercast_run', arguments: {} });
    await started;
    const controller = new AbortController();
    const cancelled = client.callTool({ name: 'ambercast_heal', arguments: {} }, undefined, { signal: controller.signal });
    const third = client.callTool({ name: 'ambercast_generate', arguments: {} });
    controller.abort();
    try {
      await expect(cancelled).rejects.toThrow();
      expect(order).toEqual(['first']);
    } finally {
      releaseFirst();
    }
    await Promise.all([first, third]);
    expect(deps.healPreview).not.toHaveBeenCalled();
    expect(order).toEqual(['first', 'third']);
  });

  it('returns the same record to a queued run caller and job_cancel (TEST-A4)', async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const blocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    const run = vi.fn(async () => {
      firstStarted();
      await blocked;
      return { exitCode: 0, envelope: {} };
    });
    const client = await connect(fakeDeps({ run }));
    const first = client.callTool({ name: 'ambercast_run', arguments: {} });
    await started;
    const queued = client.callTool({ name: 'ambercast_run', arguments: {} });

    try {
      await setImmediate();
      const listing = await client.callTool({ name: 'ambercast_job_status', arguments: {} });
      const jobs = (listing.structuredContent as { jobs: Array<{ jobId: string; statusMessage: string }> }).jobs;
      const queuedJob = jobs.find((job) => job.statusMessage === 'queued behind 1');
      expect(queuedJob).toBeDefined();
      expect(run).toHaveBeenCalledTimes(1);

      const cancelled = await client.callTool({ name: 'ambercast_job_cancel', arguments: { jobId: queuedJob!.jobId } });
      const original = await queued;
      expect(original).toEqual(cancelled);
      expect(original).toMatchObject({
        isError: false,
        content: [{ type: 'text', text: `jobId: ${queuedJob!.jobId}\nstatus: cancelled\ncancelled before start` }],
        structuredContent: { jobId: queuedJob!.jobId, status: 'cancelled', statusMessage: 'cancelled before start' },
        _meta: { jobId: queuedJob!.jobId },
      });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      releaseFirst();
      await first;
    }
  });

  it('skips a queued call when server drain begins before its turn (TEST-B8, TEST-B9)', async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const blocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    const run = vi.fn(async () => {
      firstStarted();
      await blocked;
      return { exitCode: 0, envelope: {} };
    });
    const healPreview = vi.fn(async () => ({ exitCode: 0, envelope: {} }));
    const drainController = new AbortController();
    const client = await connect(fakeDeps({ run, healPreview }), { signal: drainController.signal });
    const first = client.callTool({ name: 'ambercast_run', arguments: {} });
    await started;
    const queued = client.callTool({ name: 'ambercast_heal', arguments: {} });

    try {
      await setImmediate();
      expect(healPreview).not.toHaveBeenCalled();
      drainController.abort();
    } finally {
      releaseFirst();
    }

    await expect(first).resolves.toMatchObject({ isError: false });
    await expect(queued).resolves.toMatchObject({
      isError: false,
      content: [{ type: 'text', text: expect.stringMatching(/^jobId: .+\nstatus: cancelled\nserver shutting down$/) }],
      structuredContent: { status: 'cancelled', statusMessage: 'server shutting down' },
      _meta: { jobId: expect.any(String) },
    });
    expect(healPreview).not.toHaveBeenCalled();
  });

  // TEST-B12: fake deps expose no interactive input capability, so this
  // adapter-level fixture structurally cannot prompt when stdin is not a TTY.
});

describe('mcp/server heal apply', () => {
  const token = 'a'.repeat(32);
  const applyArgs = { dryRun: false, applyToken: token };

  it('marks first delivery at the synchronous terminal response, and repeated reads preserve its time (TEST-D2)', async () => {
    let elapsed = 100;
    let wall = new Date('2026-01-01T00:00:00.000Z');
    const clock: Clock = { now: () => wall, monotonicMs: () => elapsed, sleep: async () => {} };
    const marks: number[] = [];
    const markHealDelivered = vi.fn(() => {
      marks.push(elapsed);
    });
    const healPreview = vi.fn(async () => {
      expect(markHealDelivered).not.toHaveBeenCalled();
      return { exitCode: 0, envelope: { summary: 'preview' }, applyToken: token };
    });
    const client = await connect(fakeDeps({ healPreview, markHealDelivered }), { clock });

    const preview = await client.callTool({ name: 'ambercast_heal', arguments: {} });
    expect(preview.content).toEqual([{ type: 'text', text: expect.stringContaining(`applyToken: ${token}`) }]);
    expect(preview._meta?.applyToken).toBe(token);
    expect(markHealDelivered).toHaveBeenCalledWith(token);
    expect(marks).toEqual([100]);
    const jobId = (preview._meta?.job as { jobId: string }).jobId;

    elapsed = 8_000;
    wall = new Date('2025-01-01T00:00:00.000Z');
    const again = await client.callTool({ name: 'ambercast_job_status', arguments: { jobId } });
    expect(again.content).toEqual([{ type: 'text', text: expect.stringContaining(`applyToken: ${token}`) }]);
    expect(marks).toEqual([100]);
  });

  it('waits for a terminal job_status read after an early handle before marking first delivery (TEST-D2)', async () => {
    let elapsed = 30;
    let wall = new Date('2026-01-01T00:00:00.000Z');
    const clock: Clock = { now: () => wall, monotonicMs: () => elapsed, sleep: async () => {} };
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const marks: number[] = [];
    const markHealDelivered = vi.fn(() => { marks.push(elapsed); });
    const client = await connect(fakeDeps({
      healPreview: vi.fn(async () => {
        await blocked;
        expect(markHealDelivered).not.toHaveBeenCalled();
        return { exitCode: 0, envelope: { summary: 'preview' }, applyToken: token };
      }),
      markHealDelivered,
    }), { clock, syncWaitMs: 0 });

    const handle = await client.callTool({ name: 'ambercast_heal', arguments: {} });
    const jobId = (handle.structuredContent as { jobId: string }).jobId;
    expect(marks).toEqual([]);
    try {
      release();
      await vi.waitFor(async () => {
        const listing = await client.callTool({ name: 'ambercast_job_status', arguments: {} });
        expect((listing.structuredContent as { jobs: Array<{ jobId: string; status: string }> }).jobs)
          .toContainEqual(expect.objectContaining({ jobId, status: 'completed' }));
      });
      expect(markHealDelivered).not.toHaveBeenCalled();

      elapsed = 300;
      const firstRead = await client.callTool({ name: 'ambercast_job_status', arguments: { jobId } });
      expect(firstRead.content).toEqual([{ type: 'text', text: expect.stringContaining(`applyToken: ${token}`) }]);
      expect(firstRead._meta?.applyToken).toBe(token);
      expect(markHealDelivered).toHaveBeenCalledWith(token);
      expect(marks).toEqual([300]);

      elapsed = 900;
      wall = new Date('2025-01-01T00:00:00.000Z');
      await client.callTool({ name: 'ambercast_job_status', arguments: { jobId } });
      expect(marks).toEqual([300]);
    } finally { release(); }
  });

  it('removes an aborted apply from the write FIFO and settles it as interrupted (TEST-D4)', async () => {
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const running = new Promise<void>((resolve) => { started = resolve; });
    let interrupted = false;
    const writes: string[] = [];
    const applyHeal = vi.fn(async (_token: string, confirm: 'authorized' | 'declined' | 'interrupted') => {
      if (confirm === 'interrupted') {
        interrupted = true;
        return { kind: 'report' as const, exitCode: 1, envelope: { summary: 'interrupted' } };
      }
      if (interrupted) return { kind: 'error' as const, code: 'TOKEN_CONSUMED', message: 'already interrupted' };
      if (confirm === 'authorized') writes.push(_token);
      return { kind: 'report' as const, exitCode: 0, envelope: { summary: 'applied' } };
    });
    const client = await connect(fakeDeps({
      run: vi.fn(async () => { started(); await blocked; return { exitCode: 0, envelope: {} }; }),
      applyHeal,
    }));
    const first = client.callTool({ name: 'ambercast_run', arguments: {} });
    await running;
    const controller = new AbortController();
    const pending = client.callTool({ name: 'ambercast_heal', arguments: applyArgs }, undefined, { signal: controller.signal });
    try {
      await setImmediate();
      controller.abort();
      await expect(pending).rejects.toThrow();
      const listing = await client.callTool({ name: 'ambercast_job_status', arguments: {} });
      expect((listing.structuredContent as { jobs: unknown[] }).jobs).toHaveLength(1);
      expect(applyHeal).not.toHaveBeenCalledWith(token, 'authorized');
    } finally {
      release();
      await first.catch(() => undefined);
    }
    const listing = await client.callTool({ name: 'ambercast_job_status', arguments: {} });
    expect((listing.structuredContent as { jobs: Array<{ tool: string }> }).jobs.map((job) => job.tool)).toEqual(['run']);
    expect(applyHeal).toHaveBeenCalledExactlyOnceWith(token, 'interrupted', expect.anything());
    await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    expect(writes).toEqual([]);
    expect(applyHeal).not.toHaveBeenCalledWith(token, 'authorized');
  });

  it('renders a preimage-changed settlement failure as an error outcome (TEST-D4)', async () => {
    const applyHeal = vi.fn(async (_token: string, _confirm: 'authorized' | 'declined' | 'interrupted') => ({ kind: 'error' as const, code: 'PREIMAGE_CHANGED', message: 'file changed after preview' }));
    const client = await connect(fakeDeps({ applyHeal }));
    const result = await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    expect(result.isError).toBe(true);
    expect(applyHeal).toHaveBeenCalledTimes(1);
  });

  it('omits metadata from invalid-token errors (TEST-D7)', async () => {
    const beginHealApply = vi.fn(async () => ({ proceed: false as const, outcome: {
      kind: 'error' as const, code: 'HEAL_APPLY_TOKEN_INVALID', message: 'unknown-token',
    } }));
    const client = await connect(fakeDeps({ beginHealApply }));
    const result = await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'HEAL_APPLY_TOKEN_INVALID: unknown-token' }] });
    expect(result).not.toHaveProperty('_meta');
  });

  it('renders a settlement throw as a D7 error without a job (TEST-D4)', async () => {
    const applyHeal = vi.fn(async (_token: string, _confirm: 'authorized' | 'declined' | 'interrupted'): Promise<never> => {
      throw new Error('preimage changed during settlement');
    });
    const client = await connect(fakeDeps({ applyHeal }));

    const result = await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    expect(applyHeal).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'HEAL_APPLY_FAILED: the apply crashed unexpectedly (Error)' }] });
    expect(result.structuredContent).toBeUndefined();
    expect(result).not.toHaveProperty('_meta');
  });

  it('stores a render failure as a replayable D7 error (TEST-D4, TEST-D6)', async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    let consumed = false;
    let saved: { kind: 'error'; code: string; message: string } | undefined;
    const beginHealApply = vi.fn(async () => {
      if (consumed) return { proceed: false as const, outcome: saved! };
      consumed = true;
      return { proceed: true as const, cases: [] };
    });
    const settleHealApply = vi.fn(async () => ({ kind: 'report' as const, exitCode: 0, envelope: circular }));
    const finalizeHealApply = vi.fn();
    const failHealApply = vi.fn(async (_token: string, error: unknown) => {
      saved = { kind: 'error', code: 'HEAL_APPLY_FAILED', message: `the apply crashed unexpectedly (${error instanceof Error ? error.name : 'Error'})` };
      return saved;
    });
    const client = await connect(fakeDeps({ beginHealApply, settleHealApply, failHealApply, finalizeHealApply }));
    const first = await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    const replay = await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    expect(first.content).toEqual([{ type: 'text', text: 'HEAL_APPLY_FAILED: the apply crashed unexpectedly (TypeError)' }]);
    expect(first).not.toHaveProperty('_meta');
    expect(replay).toEqual(first);
    expect(settleHealApply).toHaveBeenCalledTimes(1);
    expect(failHealApply).toHaveBeenCalledTimes(1);
    expect(finalizeHealApply).not.toHaveBeenCalled();
  });

  it('fails a heal apply with the actual circular response rendering error (TEST-C5)', async () => {
    const envelope: Record<string, unknown> = {};
    envelope.self = envelope;
    const healPreview = vi.fn(async () => ({ exitCode: 0, envelope: { summary: 'preview' }, applyToken: token }));
    const settleHealApply = vi.fn(async () => ({ kind: 'report' as const, exitCode: 0, envelope }));
    const failHealApply = vi.fn(async (_token: string, error: unknown) => ({
      kind: 'error' as const,
      code: 'HEAL_APPLY_FAILED',
      message: `the apply crashed unexpectedly (${error instanceof Error ? error.name : 'Error'})`,
    }));
    const client = await connect(fakeDeps({ healPreview, settleHealApply, failHealApply }));

    const preview = await client.callTool({ name: 'ambercast_heal', arguments: {} });
    const issuedToken = preview._meta?.applyToken;
    expect(issuedToken).toBe(token);
    const result = await client.callTool({ name: 'ambercast_heal', arguments: { dryRun: false, applyToken: issuedToken } });

    expect(settleHealApply).toHaveBeenCalledExactlyOnceWith(token, 'authorized', expect.anything(), expect.anything());
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'HEAL_APPLY_FAILED: the apply crashed unexpectedly (TypeError)' }],
    });
    expect(failHealApply).toHaveBeenCalledExactlyOnceWith(token, expect.any(TypeError));
    const renderingError = vi.mocked(failHealApply).mock.calls[0]![1];
    expect((renderingError as TypeError).message).toMatch(/circular/i);
  });

  it.each([
    ['accept with confirmed content', { action: 'accept' as const, content: { confirm: true } }, 'authorized'],
    ['accept without confirmation', { action: 'accept' as const, content: { confirm: false } }, 'declined'],
    ['decline', { action: 'decline' as const }, 'declined'],
    ['cancel', { action: 'cancel' as const }, 'interrupted'],
  ])('maps %s to settlement (TEST-D5)', async (_name, elicited, decision) => {
    const onElicit = vi.fn(async (_request: ElicitRequest): Promise<ElicitResult> => elicited);
    const applyHeal = vi.fn(async (_token: string, _confirm: 'authorized' | 'declined' | 'interrupted') => ({ kind: 'report' as const, exitCode: 0, envelope: { summary: 'settled' } }));
    const client = await connect(fakeDeps({ applyHeal }), undefined, { capabilities: { elicitation: { form: {} } }, onElicit });

    await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    expect(onElicit).toHaveBeenCalledTimes(1);
    expect(onElicit.mock.calls[0]?.[0]).toMatchObject({ method: 'elicitation/create', params: { mode: 'form' } });
    expect(applyHeal).toHaveBeenCalledTimes(1);
    expect(applyHeal.mock.calls[0]?.[1]).toBe(decision);
  });

  // The MCP SDK normalizes a bare elicitation capability to form support before
  // confirmHeal reads the client's capabilities. Confirmation must therefore
  // reach the client for this declaration too; treating the empty object as
  // absent would authorize an apply without asking the user.
  it.each([
    ['accept with confirmed content', { action: 'accept' as const, content: { confirm: true } }, 'authorized', { summary: 'applied' }],
    ['accept without confirmation', { action: 'accept' as const, content: { confirm: false } }, 'declined', { summary: 'declined' }],
    ['decline', { action: 'decline' as const }, 'declined', { summary: 'declined' }],
    ['cancel', { action: 'cancel' as const }, 'interrupted', { summary: 'interrupted' }],
  ])('maps %s to settlement with a bare elicitation capability (TEST-D5)', async (_name, elicited, decision, outcome) => {
    const onElicit = vi.fn(async (_request: ElicitRequest): Promise<ElicitResult> => elicited);
    const deps = fakeDeps();
    const client = await connect(deps, undefined, { capabilities: { elicitation: {} }, onElicit });

    const result = await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    expect(onElicit).toHaveBeenCalledTimes(1);
    expect(onElicit.mock.calls[0]?.[0]).toMatchObject({ method: 'elicitation/create', params: { mode: 'form' } });
    expect(vi.mocked(deps.applyHeal!).mock.calls[0]?.[1]).toBe(decision);
    expect(result.structuredContent).toEqual(outcome);
  });

  it('maps an elicitation request rejection to interrupted (TEST-D5)', async () => {
    const onElicit = vi.fn(async (): Promise<ElicitResult> => { throw new Error('client rejected elicitation'); });
    const applyHeal = vi.fn(async (_token: string, _confirm: 'authorized' | 'declined' | 'interrupted') => ({ kind: 'report' as const, exitCode: 0, envelope: { summary: 'interrupted' } }));
    const client = await connect(fakeDeps({ applyHeal }), undefined, { capabilities: { elicitation: { form: {} } }, onElicit });

    await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    expect(onElicit).toHaveBeenCalledTimes(1);
    expect(applyHeal.mock.calls[0]?.[1]).toBe('interrupted');
  });

  it('sends the exact form schema and every case summary with a 600-second timeout (TEST-D5)', async () => {
    const onElicit = vi.fn(async (_request: ElicitRequest): Promise<ElicitResult> => ({ action: 'decline' }));
    const beginHealApply = vi.fn(async () => ({ proceed: true as const, cases: [
      { file: 'one.test.md', healingSummary: 'repair one' },
      { file: 'two.test.md', healingSummary: 'repair two' },
    ] }));
    const deps = fakeDeps({ beginHealApply });
    const client = await connect(deps, undefined, { capabilities: { elicitation: { form: {} } }, onElicit });
    await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    expect(onElicit.mock.calls[0]?.[0]).toMatchObject({
      method: 'elicitation/create',
      params: {
        mode: 'form',
        message: 'Apply 2 repair(s) to plan/grounding files?\none.test.md: repair one\ntwo.test.md: repair two',
        requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean', title: 'Apply repairs' } }, required: ['confirm'] },
      },
    });
    expect((deps.stderr as PassThrough).read()?.toString()).toContain('heal apply declined');
  });

  it('forwards settlement progress through the apply request context (TEST-D4)', async () => {
    const received: unknown[] = [];
    const settleHealApply = vi.fn(async (_token: string, _decision: 'authorized' | 'declined' | 'interrupted', _signal?: AbortSignal, progress?: Parameters<NonNullable<McpServerDeps['settleHealApply']>>[3]) => {
      expect(progress?.progressToken).toEqual(expect.any(Number));
      await progress!.sendNotification({ method: 'notifications/progress', params: {
        progressToken: progress!.progressToken, progress: 1, message: 'heal: case repaired',
      } });
      return { kind: 'report' as const, exitCode: 0, envelope: { summary: 'applied' } };
    });
    const client = await connect(fakeDeps({ beginHealApply: vi.fn(async () => ({ proceed: true as const, cases: [] })), settleHealApply }));
    const result = await client.callTool({ name: 'ambercast_heal', arguments: applyArgs }, undefined,
      { onprogress: (notification) => { received.push(notification); } });
    expect(result.structuredContent).toEqual({ summary: 'applied' });
    expect(received).toEqual([{ progress: 1, message: 'heal: case repaired' }]);
  });

  it.each(['declined', 'interrupted'] as const)('settles %s without waiting for a busy write FIFO', async (decision) => {
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const running = new Promise<void>((resolve) => { entered = resolve; });
    const settleHealApply = vi.fn(async (_token: string, choice: string) => ({ kind: 'report' as const, exitCode: 1, envelope: { choice } }));
    const client = await connect(fakeDeps({
      run: vi.fn(async () => { entered(); await blocked; return { exitCode: 0, envelope: {} }; }),
      beginHealApply: vi.fn(async () => ({ proceed: true as const, cases: [] })),
      settleHealApply,
    }), undefined, { capabilities: { elicitation: { form: {} } }, onElicit: async () => decision === 'declined' ? { action: 'decline' } : { action: 'cancel' } });
    const first = client.callTool({ name: 'ambercast_run', arguments: {} });
    await running;
    try {
      const result = await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
      expect(result.structuredContent).toEqual({ choice: decision });
      expect(settleHealApply).toHaveBeenCalledTimes(1);
      expect((await client.callTool({ name: 'ambercast_job_status', arguments: {} })).structuredContent).toMatchObject({ jobs: [{ tool: 'run' }] });
    } finally { release(); await first; }
  });

  it('maps an explicit reject action to interrupted even though the SDK rejects that result shape (TEST-D5)', async () => {
    const onElicit = vi.fn(async (): Promise<ElicitResult> => ({ action: 'reject' } as unknown as ElicitResult));
    const applyHeal = vi.fn(async (_token: string, _confirm: 'authorized' | 'declined' | 'interrupted') => ({ kind: 'report' as const, exitCode: 0, envelope: { summary: 'interrupted' } }));
    const client = await connect(fakeDeps({ applyHeal }), undefined, { capabilities: { elicitation: { form: {} } }, onElicit });

    await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    expect(onElicit).toHaveBeenCalledTimes(1);
    expect(applyHeal.mock.calls[0]?.[1]).toBe('interrupted');
  });

  it('authorizes directly when the client has no form elicitation capability (TEST-D5)', async () => {
    const applyHeal = vi.fn(async (_token: string, _confirm: 'authorized' | 'declined' | 'interrupted') => ({ kind: 'report' as const, exitCode: 0, envelope: { summary: 'applied' } }));
    const onElicit = vi.fn(async (): Promise<ElicitResult> => ({ action: 'accept', content: { confirm: true } }));
    const client = await connect(fakeDeps({ applyHeal }), undefined, { capabilities: { elicitation: { url: {} } }, onElicit });

    const result = await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
    expect(result.isError).toBe(false);
    expect(applyHeal).toHaveBeenCalledTimes(1);
    expect(applyHeal.mock.calls[0]?.[1]).toBe('authorized');
    expect(onElicit).not.toHaveBeenCalled();
  });

  it('interrupts confirmation after its 600000 ms response deadline (TEST-D5)', async () => {
    let release!: () => void;
    const blocked = new Promise<ElicitResult>((resolve) => { release = () => resolve({ action: 'cancel' }); });
    const onElicit = vi.fn(async () => blocked);
    const applyHeal = vi.fn(async (_token: string, _confirm: 'authorized' | 'declined' | 'interrupted') => ({ kind: 'report' as const, exitCode: 0, envelope: { summary: 'interrupted' } }));
    const client = await connect(fakeDeps({ applyHeal }), undefined, { capabilities: { elicitation: { form: {} } }, onElicit });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = client.callTool({ name: 'ambercast_heal', arguments: applyArgs }, undefined, { timeout: 700_000 });
    try {
      for (let attempt = 0; attempt < 10 && onElicit.mock.calls.length === 0; attempt++) await setImmediate();
      expect(onElicit).toHaveBeenCalledTimes(1);
      expect(applyHeal).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(600_000);
      await pending;
      expect(applyHeal.mock.calls[0]?.[1]).toBe('interrupted');
    } finally {
      release();
      vi.useRealTimers();
      await pending.catch(() => undefined);
    }
  });

  it('keeps apply synchronous while confirmation exceeds the default 45-second job wait', async () => {
    let release!: () => void;
    const blocked = new Promise<ElicitResult>((resolve) => { release = () => resolve({ action: 'accept', content: { confirm: true } }); });
    const onElicit = vi.fn(async () => blocked);
    let applySignal: AbortSignal | undefined;
    const deps = fakeDeps({
      beginHealApply: vi.fn(async (_token, signal) => { applySignal = signal; return { proceed: true as const, cases: [] }; }),
      applyHeal: vi.fn(async () => ({ kind: 'report' as const, exitCode: 0, envelope: { summary: 'applied' } })),
    });
    const client = await connect(deps, undefined, { capabilities: { elicitation: { form: {} } }, onElicit });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let returned = false;
    const pending = client.callTool({ name: 'ambercast_heal', arguments: applyArgs }, undefined, { timeout: 700_000 }).then((result) => {
      returned = true;
      return result;
    });
    try {
      for (let attempt = 0; attempt < 10 && onElicit.mock.calls.length === 0; attempt++) await setImmediate();
      expect(onElicit).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(46_000);
      expect(returned).toBe(false);
      expect(applySignal?.aborted).toBe(false);
      release();
      const result = await pending;
      expect(result.structuredContent).toEqual({ summary: 'applied' });
      expect(result._meta).not.toHaveProperty('job');
    } finally {
      release();
      vi.useRealTimers();
      await pending.catch(() => undefined);
    }
  });

  it('interrupts confirmation on original-request abort before settlement starts (TEST-D4, TEST-D5)', async () => {
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<ElicitResult>((resolve) => { release = () => resolve({ action: 'accept', content: { confirm: true } }); });
    const onElicit = vi.fn(async () => { entered(); return blocked; });
    const applyHeal = vi.fn(async (_token: string, _confirm: 'authorized' | 'declined' | 'interrupted') => ({ kind: 'report' as const, exitCode: 0, envelope: { summary: 'interrupted' } }));
    const client = await connect(fakeDeps({ applyHeal }), undefined, { capabilities: { elicitation: { form: {} } }, onElicit });
    const controller = new AbortController();
    const pending = client.callTool({ name: 'ambercast_heal', arguments: applyArgs }, undefined, { signal: controller.signal });
    try {
      await vi.waitFor(() => expect(onElicit).toHaveBeenCalledTimes(1));
      await waiting;
      controller.abort();
      await expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(applyHeal.mock.calls[0]?.[1]).toBe('interrupted'));
    } finally {
      release();
      await pending.catch(() => undefined);
    }
  });

  it('keeps authorized settlement running after request abort without creating a job (TEST-D4)', async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const envelope = { summary: 'authorized write completed' };
    let stored: { kind: 'report'; exitCode: number; envelope: typeof envelope } | undefined;
    const beginHealApply = vi.fn(async () => stored === undefined
      ? { proceed: true as const, cases: [] }
      : { proceed: false as const, outcome: stored });
    const settleHealApply = vi.fn(async (_token: string, _confirm: 'authorized' | 'declined' | 'interrupted') => {
      entered();
      await blocked;
      stored = { kind: 'report', exitCode: 0, envelope };
      return stored;
    });
    const client = await connect(fakeDeps({ beginHealApply, settleHealApply }));
    const controller = new AbortController();
    const pending = client.callTool({ name: 'ambercast_heal', arguments: applyArgs }, undefined, { signal: controller.signal });
    try {
      await vi.waitFor(() => expect(settleHealApply).toHaveBeenCalledTimes(1));
      await started;
      expect(settleHealApply.mock.calls[0]?.[1]).toBe('authorized');
      controller.abort();
      await expect(pending).rejects.toThrow();
      release();
      const listing = await client.callTool({ name: 'ambercast_job_status', arguments: {} });
      expect((listing.structuredContent as { jobs: unknown[] }).jobs).toEqual([]);
      const replay = await client.callTool({ name: 'ambercast_heal', arguments: applyArgs });
      expect(replay.structuredContent).toEqual(envelope);
      expect(replay._meta).not.toHaveProperty('job');
      expect(settleHealApply).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await pending.catch(() => undefined);
    }
  });
});
