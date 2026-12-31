import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpProgressContext, McpServerDeps, ToolOutcome } from '#adapters/mcp/types.js';
import { createGuardedSend, runMcpCommand, type JobRecord } from '#runtime/mcp-command.js';
import * as mcpCommand from '#runtime/mcp-command.js';
import { runRunCommand, type RunCommandOutput } from '#runtime/run-command.js';
import { runCheckCommand } from '#runtime/check-command.js';
import { prepareHeal, type HealCommandOutput, type HealPreparation } from '#runtime/heal-command.js';
import { run } from '#usecases/run.js';
import { buildRunReport } from '#usecases/run-report.js';
import { createFakeAiExecutor } from '../../doubles/fake-ai-executor.js';
import { createFakeUiExecutor } from '../../doubles/fake-ui-executor.js';
import { createInMemoryStorage } from '../../doubles/create-in-memory-storage.js';
import { createFakeBrowserSession, createScenario, DEFAULT_OPTIONS, seedFreshArtifacts, writePrompt } from '../../support/run-scenario.js';
import { groundingHints } from '../../support/grounding-hints.js';
import { assertDiagnosable } from '../../support/report-assertions.js';
import * as configModule from '#config/load.js';
import * as healing from '#usecases/heal.js';
import { computeAccessibilityFingerprint } from '#core/ir/fingerprint.js';
import { GroundingDocument, PlanDocument, Step } from '#core/ir/schema.js';
import { ReportEnvelope } from '#report/schema.js';
import { elementRefKey } from '../../doubles/fake-browser-session.js';
import { committedIntent, createScenario as createHealScenario, FINGERPRINT, groundingEntry, healAccessibilityTree,
  OPTIONS as HEAL_OPTIONS, stage2Frontier, SUBMIT } from '../../support/heal-scenario.js';
import { loginGroundingChange, loginReplacement, noAcceptedRepair } from '../../support/repair-proposal-fixtures.js';

const serverFake = vi.hoisted(() => ({ connected: vi.fn(), called: vi.fn(), connectFailure: null as unknown, useReal: false, deps: undefined as McpServerDeps | undefined }));
const clockFake = vi.hoisted(() => ({ elapsed: undefined as number | undefined }));
const cryptoFake = vi.hoisted(() => ({ randomBytes: vi.fn<(size: number) => Buffer>() }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  cryptoFake.randomBytes.mockImplementation((size) => actual.randomBytes(size));
  return { ...actual, randomBytes: cryptoFake.randomBytes };
});
vi.mock('#adapters/mcp/server.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#adapters/mcp/server.js')>();
  return { createMcpServer: (deps: McpServerDeps, options: Parameters<typeof actual.createMcpServer>[1]) => {
    serverFake.deps = deps;
    if (serverFake.useReal) return actual.createMcpServer(deps, options);
    const server = new Server({ name: 'shutdown-test', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(CallToolRequestSchema, async () => {
      serverFake.called();
      const result = await deps.run({}, { progressToken: undefined, sendNotification: async () => {} });
      return { content: [{ type: 'text' as const, text: JSON.stringify(result.envelope) }] };
    });
    return {
      connect: async (transport: Parameters<typeof server.connect>[0]) => {
        if (serverFake.connectFailure !== null) throw serverFake.connectFailure;
        await server.connect(transport);
        serverFake.connected();
      },
      close: () => server.close(),
    };
  } };
});
vi.mock('#runtime/run-command.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#runtime/run-command.js')>();
  return { ...actual, runRunCommand: vi.fn(actual.runRunCommand) };
});
vi.mock('#runtime/check-command.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#runtime/check-command.js')>();
  return { ...actual, runCheckCommand: vi.fn(actual.runCheckCommand) };
});
vi.mock('#runtime/heal-command.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#runtime/heal-command.js')>();
  return { ...actual, prepareHeal: vi.fn(actual.prepareHeal) };
});
vi.mock('#adapters/system/system-clock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#adapters/system/system-clock.js')>();
  return { ...actual, createSystemClock: () => {
    const clock = actual.createSystemClock();
    return { now: clock.now, monotonicMs: () => clockFake.elapsed ?? clock.monotonicMs() };
  } };
});

const temporaryDirectories: string[] = [];
const openInputs: PassThrough[] = [];
const pendingReleases: Array<() => void> = [];

function trackRelease(resolve: (value: RunCommandOutput) => void): (value: RunCommandOutput) => void {
  pendingReleases.push(() => resolve({ exitCode: 0, envelope: { errors: [] } } as unknown as RunCommandOutput));
  return resolve;
}

async function fixtureDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ambercast-mcp-unit-'));
  temporaryDirectories.push(directory);
  return directory;
}

function streams() {
  const stdin = new PassThrough();
  openInputs.push(stdin);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let output = '';
  let errors = '';
  stdout.setEncoding('utf8');
  stderr.setEncoding('utf8');
  stdout.on('data', (chunk: string) => { output += chunk; });
  stderr.on('data', (chunk: string) => { errors += chunk; });
  return { stdin, stdout, stderr, output: () => output, errors: () => errors };
}

afterEach(async () => {
  for (const release of pendingReleases.splice(0)) release();
  for (const input of openInputs.splice(0)) input.end();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  serverFake.connectFailure = null;
  vi.clearAllMocks();
  vi.mocked(runRunCommand).mockReset();
  vi.mocked(runCheckCommand).mockReset();
  vi.mocked(prepareHeal).mockReset();
  clockFake.elapsed = undefined;
  serverFake.deps = undefined;
  serverFake.useReal = false;
});

function sendRequest(io: ReturnType<typeof streams>, id: number, name: string, args: Record<string, unknown> = {}): void {
  io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
}

async function initialize(io: ReturnType<typeof streams>, capabilities = {}): Promise<void> {
  io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1000, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities, clientInfo: { name: 'job-test', version: '1' } } })}\n`);
  await response(io, 1000);
  io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
}

async function response(io: ReturnType<typeof streams>, id: number): Promise<Record<string, unknown>> {
  let message: Record<string, unknown> | undefined;
  await vi.waitFor(() => {
    message = io.output().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.id === id);
    expect(message).toBeDefined();
  });
  return message!;
}

function responseNow(io: ReturnType<typeof streams>, id: number): Record<string, unknown> {
  const message = io.output().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    .find((entry) => entry.id === id);
  expect(message).toBeDefined();
  return message!;
}

async function responseSoon(io: ReturnType<typeof streams>, id: number): Promise<Record<string, unknown>> {
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  return responseNow(io, id);
}

function assertRecordResponse(result: unknown, expected: Pick<JobRecord, 'tool' | 'status' | 'statusMessage' | 'progress'>): JobRecord {
  const rendered = result as Record<string, unknown>;
  const record = rendered.structuredContent as JobRecord;
  expect(record).toEqual({
    jobId: expect.any(String),
    tool: expected.tool,
    status: expected.status,
    statusMessage: expected.statusMessage,
    progress: expected.progress,
    createdAt: expect.any(String),
    lastUpdatedAt: expect.any(String),
    pollIntervalMs: 2000,
    ttlMs: 1_800_000,
  });
  expect(record.jobId).not.toBe('');
  expect(Number.isNaN(Date.parse(record.createdAt))).toBe(false);
  expect(Number.isNaN(Date.parse(record.lastUpdatedAt))).toBe(false);
  expect(rendered).toMatchObject({ isError: false, _meta: { jobId: record.jobId } });
  expect(rendered.content).toEqual([{
    type: 'text',
    text: `jobId: ${record.jobId}\nstatus: ${record.status}\n${record.statusMessage}`,
  }]);
  return record;
}

function healOutput(exitCode = 0, errors: unknown[] = []): HealCommandOutput {
  return { exitCode, envelope: { errors } } as unknown as HealCommandOutput;
}

function interruptedRunOutput(): RunCommandOutput {
  return {
    exitCode: 3,
    envelope: {
      schemaVersion: '3.6', command: 'run', startedAt: '2026-08-09T00:00:00Z', durationMs: 0,
      summary: { total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 },
      errors: [{ scope: 'run', kind: 'environment', code: 'INTERRUPTED', message: 'Run interrupted.' }],
      results: [], reportPersistence: 'not-attempted',
    },
  } as unknown as RunCommandOutput;
}

function abortAfterOneMacrotask(): void {
  vi.mocked(runRunCommand).mockImplementation(({ signal }) => new Promise<RunCommandOutput>((resolve) => {
    const interrupted = () => { setTimeout(() => resolve(interruptedRunOutput()), 50); };
    if (signal?.aborted) interrupted();
    else signal?.addEventListener('abort', interrupted, { once: true });
  }));
}

function assertInterruptedRun(result: unknown): void {
  expect(result).toMatchObject({
    isError: true,
    structuredContent: interruptedRunOutput().envelope,
    _meta: { exitCode: 3 },
  });
  const text = ((result as Record<string, unknown>).content as { text: string }[])[0]!.text;
  expect(text.split('\n')[0]).toBe('exitCode: 3');
  expect(text).toContain('INTERRUPTED');
}

function queuePreparation(settle = vi.fn(async () => healOutput()), preview = healOutput()) {
  const preparation: HealPreparation = {
    hasCommits: true,
    cases: [{ caseId: 'case-1', file: 'sample.test.md', healingSummary: 'repair' }],
    preview: () => preview,
    settle,
  };
  vi.mocked(prepareHeal).mockResolvedValueOnce(preparation);
  return { preparation, settle };
}

async function proposalSession(useHandler = false) {
  const io = streams();
  const directory = await fixtureDirectory();
  const previousConnections = serverFake.connected.mock.calls.length;
  serverFake.useReal = useHandler;
  const running = runMcpCommand({ dir: directory, syncWaitMs: useHandler ? 45_000 : 1, ...io });
  if (useHandler) await initialize(io, { elicitation: { form: {} } });
  else await vi.waitFor(() => expect(serverFake.connected.mock.calls.length).toBeGreaterThan(previousConnections));
  const deps = serverFake.deps!;
  return { deps, io, close: async () => { io.stdin.end(); expect(await running).toBe(0); } };
}

const noProgress = { progressToken: undefined, sendNotification: async () => {} };

describe('TEST-380-E9/E10 MCP repair proposal settlement', () => {
  it.each(['apply-and-replay', 'changed-preimage', 'summary-unavailable', 'declined', 'interrupted', 'already-passing',
    'step-replacement', 'plan-regeneration', 'partial-write', 'first-write-failure', 'trace-update', 'deadline'] as const)(
    'measures a real repair through prepareHeal and settles %s', async mode => {
      const file = HEAL_OPTIONS.files[0]!;
      const changesPlan = mode === 'step-replacement' || mode === 'plan-regeneration' || mode === 'partial-write' || mode === 'first-write-failure';
      const useHandler = mode === 'apply-and-replay' || mode === 'summary-unavailable';
      const providerRaw = '{"providerText":"provider-raw-sentinel"}';
      const traceCase = mode === 'trace-update' || mode === 'deadline';
      const verification = { type: 'assert', check: 'text-visible', text: 'Dashboard' } as const;
      let elapsed = 0;
      const key = elementRefKey(SUBMIT);
      const entries = new Map([[key, { exists: true, currentFingerprint: FINGERPRINT }]]);
      const fingerprint = computeAccessibilityFingerprint(healAccessibilityTree(entries), SUBMIT, []);
      if (fingerprint.kind !== 'ok') throw new Error('The test page must expose one Submit button.');
      entries.set(key, { exists: true, currentFingerprint: fingerprint.fingerprint });
      let bindings = 0;
      const executor = createFakeAiExecutor({ async executeAgentic(request) {
        if (mode === 'deadline') {
          elapsed = 2;
          return { outcome: 'failure' };
        }
        await request.controller.perform({ type: 'navigate', url: '/dashboard' });
        await request.controller.evaluateAssert(verification, 'dashboard-reached');
        return { outcome: 'success' };
      }, execute: async request => {
        if (changesPlan) {
          const id = mode === 'plan-regeneration' ? stage2Frontier(request) ? 'wrong-id' : 'regenerated' : 'start';
          return { data: { steps: [{ id, kind: 'action', target: 'web', action: 'navigate', url: '/dashboard' }], ambiguities: [] }, raw: '{}' };
        }
        return {
          data: { proposal: bindings++ === 0 ? { outcome: 'none' } : { outcome: 'found', role: SUBMIT.role, name: SUBMIT.name } },
          raw: providerRaw,
        };
      } });
      const base = createInMemoryStorage();
      let rejectWriteTo: string | undefined;
      const storage = { ...base, writeText: async (path: string, value: string) => {
        if (path === rejectWriteTo) throw new Error('injected artifact write failure');
        await base.writeText(path, value);
      } };
      const scenario = await createHealScenario({
        storage, steps: traceCase ? [Step.parse({
          id: 'verify', kind: 'ai', target: 'web', instruction: 'Verify Dashboard.',
          instructionCoverage: [{ id: 'dashboard-reached', kind: 'success', sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 56 } }],
        })] : changesPlan ? [
          Step.parse({ id: 'start', kind: 'action', target: 'web', action: 'navigate', url: 'http://[' }),
        ] : [
          Step.parse({ id: 'click-submit', kind: 'action', target: 'web', action: 'click', intent: committedIntent(SUBMIT) }),
          Step.parse({ id: 'confirm-submit', kind: 'assert', target: 'web', check: 'url-matches', pattern: '/dashboard', confirms: ['click-submit'] }),
        ], grounding: traceCase ? { verify: { kind: 'ai', trace: {
          events: [{ type: 'navigate', url: '/{{address}}' }], verification: [verification], verificationCoverage: { 'dashboard-reached': 0 },
        } } } : changesPlan ? {} : { 'click-submit': groundingEntry(SUBMIT, mode === 'already-passing' ? fingerprint.fingerprint : FINGERPRINT) },
        sessionEntries: entries, aiExecutor: executor,
      });
      const plan = scenario.deps.layout.planPathFor(file);
      const grounding = scenario.deps.layout.groundingPathFor(file);
      const initialPlan = await scenario.storage.readText(plan);
      const initialGrounding = await scenario.storage.readText(grounding);
      const initialPlanBytes = await scenario.storage.readBinary(plan);
      const initialGroundingBytes = await scenario.storage.readBinary(grounding);
      const originalLoad = configModule.loadConfig;
      const config = vi.spyOn(configModule, 'loadConfig').mockImplementation(async args => {
        const loaded = await originalLoad(args);
        return { ...loaded, resolved: { ...loaded.resolved, projectRoot: '/workspace', ci: { ...loaded.resolved.ci, heal: true } } };
      });
      const measure = healing.heal;
      const measured = vi.spyOn(healing, 'heal').mockImplementation(async (_deps, options) => {
        const deps = mode === 'deadline' ? {
          ...scenario.deps, clock: { ...scenario.deps.clock, monotonicMs: () => elapsed },
          config: { ...scenario.deps.config, heal: { caseTimeoutMs: 1 } },
        } : scenario.deps;
        const batch = await measure(deps, { ...options, files: [file] });
        if (mode !== 'summary-unavailable') return batch;
        const candidate = batch.commits.get(file);
        if (!candidate) throw new Error('The repair must be commit-capable.');
        const unavailable = { ...candidate, proposalChanges: () => { throw new Error('proposal-only-sentinel'); } };
        return { ...batch, commits: new Map([[file, unavailable]]) };
      });
      vi.mocked(prepareHeal).mockImplementation((await vi.importActual<typeof import('#runtime/heal-command.js')>('#runtime/heal-command.js')).prepareHeal);
      const session = await proposalSession(useHandler);
      try {
        const wirePreview = useHandler ? await (async () => {
          sendRequest(session.io, 1, 'ambercast_heal', { dryRun: true });
          return (await response(session.io, 1)).result as {
            structuredContent: HealCommandOutput['envelope']; _meta: { applyToken?: string; exitCode: number };
          };
        })() : undefined;
        const preview = wirePreview === undefined ? await session.deps.healPreview({}, noProgress) : {
          envelope: wirePreview.structuredContent, applyToken: wirePreview._meta.applyToken, exitCode: wirePreview._meta.exitCode,
        };
        if (mode === 'already-passing' || mode === 'deadline') {
          expect(preview).not.toHaveProperty('applyToken');
          expect(preview).toMatchObject({ exitCode: mode === 'deadline' ? 1 : 0 });
          if (!('envelope' in preview)) throw new Error('Expected a finalized report.');
          assertDiagnosable(ReportEnvelope.parse(preview.envelope));
          const state = mode === 'deadline'
            ? { repairOutcome: 'unresolved', application: 'not-eligible', stopReason: 'deadline' }
            : { repairOutcome: 'no-changes-needed', application: 'no-artifact-change' };
          expect(preview.envelope).toMatchObject({ results: [{ ...state, repairProposal: noAcceptedRepair }] });
          return;
        }
        if (!('applyToken' in preview) || !preview.applyToken) throw new Error('The repair preview must issue an apply token.');
        const token = preview.applyToken;
        expect(token).toMatch(/^[0-9a-f]{32}$/);
        expect(await scenario.storage.readText(plan)).toBe(initialPlan);
        expect(await scenario.storage.readText(grounding)).toBe(initialGrounding);
        const { stepId: _stepId, ...planFields } = loginReplacement;
        const expectedChanges = mode === 'summary-unavailable' ? []
          : mode === 'plan-regeneration' ? [{
            ...planFields, kind: 'plan-regeneration', reasonCode: 'plan-unusable', changeFacets: ['step-added', 'step-removed'],
          }]
          : changesPlan ? [loginReplacement]
          : mode === 'trace-update' ? [{ ...loginGroundingChange, kind: 'trace-update', reasonCode: 'trace-mismatch',
            stepId: 'verify', changeFacets: ['trace-mapping-changed'] }]
          : [{ ...loginGroundingChange, changeFacets: ['entry-value-changed'] }];
        const expectedExplanation = mode === 'summary-unavailable' ? 'proposal-unavailable' : 'changes-available';
        expect.soft(preview.envelope).toMatchObject({ command: 'heal', results: [{
          file: 'tests/login.test.md', application: 'preview-only', repairProposal: {
            application: 'planned', changes: expectedChanges, explanationCode: expectedExplanation,
          },
        }] });
        assertDiagnosable(ReportEnvelope.parse(preview.envelope));
        if (!useHandler) session.deps.markHealDelivered!(token);
        if (mode === 'changed-preimage') await scenario.storage.writeText(grounding, initialGrounding + '\n');
        if (mode === 'partial-write') rejectWriteTo = grounding;
        if (mode === 'first-write-failure') rejectWriteTo = plan;
        scenario.textWrites.mockClear();
        const confirmation = mode === 'declined' || mode === 'interrupted' ? mode : 'authorized';
        const wireApply = useHandler ? await (async () => {
          sendRequest(session.io, 2, 'ambercast_heal', { dryRun: false, applyToken: token });
          let elicitation: Record<string, unknown> | undefined;
          await vi.waitFor(() => {
            elicitation = session.io.output().split('\n').filter(Boolean)
              .map(line => JSON.parse(line) as Record<string, unknown>)
              .find(message => message.method === 'elicitation/create');
            expect(elicitation).toBeDefined();
          });
          expect.soft(elicitation!.params).toEqual({
            mode: 'form',
            message: `Apply 1 repair(s) to plan/grounding files?\n${file}: re-resolved a changed page element`,
            requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean', title: 'Apply repairs' } }, required: ['confirm'] },
          });
          session.io.stdin.write(JSON.stringify({
            jsonrpc: '2.0', id: elicitation!.id, result: { action: 'accept', content: { confirm: true } },
          }) + '\n');
          return (await response(session.io, 2)).result as {
            structuredContent: HealCommandOutput['envelope']; _meta: { exitCode: number };
          };
        })() : undefined;
        const applied = wireApply === undefined ? await session.deps.applyHeal!(token, confirmation) : {
          kind: 'report' as const, envelope: wireApply.structuredContent, exitCode: wireApply._meta.exitCode,
        };
        if (useHandler) {
          expect(session.io.output()).not.toContain('proposal-only-sentinel');
          expect(session.io.output()).not.toContain('provider-raw-sentinel');
        }
        expect(applied.kind).toBe('report');
        if (applied.kind !== 'report') throw new Error('Expected a finalized report.');
        assertDiagnosable(ReportEnvelope.parse(applied.envelope));
        if (mode === 'changed-preimage') {
          expect(applied.exitCode).not.toBe(0);
          expect.soft(applied.envelope).toMatchObject({ results: [{
            application: 'apply-failed', repairProposal: { application: 'none', explanationCode: 'apply-failed', changes: [] },
          }] });
          expect(await scenario.storage.readText(grounding)).toBe(initialGrounding + '\n');
          expect(scenario.textWrites).not.toHaveBeenCalled();
        } else if (mode === 'declined' || mode === 'interrupted') {
          expect(applied.exitCode).not.toBe(0);
          expect.soft(applied.envelope).toMatchObject({ results: [{
            application: mode === 'declined' ? 'declined' : 'not-applied-interrupted',
            repairProposal: { application: 'none', explanationCode: mode, changes: [] },
          }] });
          expect(await scenario.storage.readText(grounding)).toBe(initialGrounding);
          expect(scenario.textWrites).not.toHaveBeenCalled();
        } else if (mode === 'first-write-failure') {
          expect(applied.exitCode).toBe(3);
          expect.soft(applied.envelope).toMatchObject({
            results: [{ application: 'apply-failed', repairProposal: {
              application: 'none', changes: [], explanationCode: 'apply-failed',
            } }],
            errors: [{ code: 'FS_IO_ERROR', details: { partiallyWritten: [] } }],
          });
          expect(await scenario.storage.readBinary(plan)).toEqual(initialPlanBytes);
          expect(await scenario.storage.readBinary(grounding)).toEqual(initialGroundingBytes);
          expect(scenario.textWrites.mock.calls.map(([path]) => path)).toEqual([plan]);
        } else if (changesPlan) {
          const persisted = PlanDocument.parse(JSON.parse(await scenario.storage.readText(plan)));
          expect(persisted.steps).toMatchObject([{ id: mode === 'plan-regeneration' ? 'regenerated' : 'start', action: 'navigate', url: '/dashboard' }]);
          expect(persisted.steps).not.toEqual(scenario.plan.steps);
          if (mode === 'partial-write') {
            expect(applied.exitCode).toBe(3);
            expect(await scenario.storage.readText(grounding)).toBe(initialGrounding);
            expect.soft(applied.envelope).toMatchObject({
              results: [{ application: 'partially-applied', repairProposal: {
                application: 'partially-applied', changes: expectedChanges, explanationCode: 'partial-apply-failed',
              } }],
              errors: [{ code: 'FS_IO_ERROR', details: { partiallyWritten: ['plan'] } }],
            });
          } else {
            expect(applied.exitCode).toBe(0);
            expect.soft(applied.envelope).toMatchObject({ results: [{
              application: 'applied', repairProposal: { application: 'applied', changes: expectedChanges, explanationCode: expectedExplanation },
            }] });
          }
        } else {
          expect(applied.exitCode).toBe(0);
          expect.soft(applied.envelope).toMatchObject({ results: [{
            application: 'applied', repairProposal: { application: 'applied', changes: expectedChanges, explanationCode: expectedExplanation },
          }] });
          expect(await scenario.storage.readText(plan)).toBe(initialPlan);
          const id = mode === 'trace-update' ? 'verify' : 'click-submit';
          const before = GroundingDocument.parse(JSON.parse(initialGrounding)).entries[id];
          const after = GroundingDocument.parse(JSON.parse(await scenario.storage.readText(grounding))).entries[id];
          expect(after).not.toEqual(before);
          expect(after).toMatchObject(mode === 'trace-update' ? {
            kind: 'ai', trace: { events: [{ type: 'navigate', url: '/dashboard' }], verification: [verification] },
          } : { kind: 'element', locator: SUBMIT });
          expect(scenario.textWrites.mock.calls.map(([path]) => path)).toEqual([grounding]);
        }
        const writes = scenario.textWrites.mock.calls.slice();
        const requests = executor.structuredRequests.length;
        const sessions = scenario.sessionFactory.mock.calls.length;
        expect(await session.deps.applyHeal!(token, 'authorized')).toEqual(applied);
        expect(measured).toHaveBeenCalledOnce();
        expect(executor.structuredRequests).toHaveLength(requests);
        expect(scenario.sessionFactory).toHaveBeenCalledTimes(sessions);
        expect(scenario.textWrites.mock.calls).toEqual(writes);
      } finally {
        measured.mockRestore();
        config.mockRestore();
        await session.close();
      }
    },
  );
});

async function crashedRun(cause: unknown, debug?: string) {
  const oldDebug = process.env.AMBERCAST_DEBUG;
  if (debug === undefined) delete process.env.AMBERCAST_DEBUG;
  else process.env.AMBERCAST_DEBUG = debug;
  serverFake.useReal = true;
  vi.mocked(runRunCommand).mockRejectedValueOnce(cause);
  const io = streams();
  const directory = await fixtureDirectory();
  const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
  try {
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    const result = (await response(io, 1)).result as Record<string, unknown>;
    return { result, errors: io.errors().slice(`ambercast mcp: serving ${directory}\n`.length), output: io.output() };
  } finally {
    io.stdin.end();
    expect(await running).toBe(0);
    if (oldDebug === undefined) delete process.env.AMBERCAST_DEBUG;
    else process.env.AMBERCAST_DEBUG = oldDebug;
  }
}

function crashLine(jobId: string, name: string): string {
  return `ambercast mcp: job ${jobId} (run) crashed unexpectedly (${name}). Set AMBERCAST_DEBUG=1 to print the message and stack; they may contain sensitive data.\n`;
}

describe('MCP crash diagnostics (SPEC-C)', () => {
  it.each([
    { cause: { name: 'Boom', message: 'x' }, name: 'Error' },
    { cause: new TypeError('secret'), name: 'TypeError' },
  ])('reports a newly saved heal settlement crash once and replays silently (TEST-C5: $name)', async ({ cause, name }) => {
    const session = await proposalSession();
    try {
      queuePreparation(vi.fn(async (): Promise<HealCommandOutput> => { throw cause; }));
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      const beforeCrash = session.io.errors();
      const first = await session.deps.applyHeal!(token, 'authorized');
      expect(first).toEqual({ kind: 'error', code: 'HEAL_APPLY_FAILED', message: `the apply crashed unexpectedly (${name})` });
      const line = `ambercast mcp: heal apply crashed unexpectedly (${name}). Set AMBERCAST_DEBUG=1 to print the message and stack; they may contain sensitive data.\n`;
      expect(session.io.errors()).toBe(beforeCrash + line);
      const beforeReplay = session.io.errors();
      expect(await session.deps.applyHeal!(token, 'authorized')).toEqual(first);
      expect(session.io.errors()).toBe(beforeReplay);
    } finally { await session.close(); }
  });

  it('does not report a successful interrupted heal settlement as a crash (TEST-C5)', async () => {
    const session = await proposalSession();
    try {
      const settle = vi.fn(async () => healOutput(1));
      queuePreparation(settle);
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      const before = session.io.errors();
      expect(await session.deps.applyHeal!(token, 'interrupted')).toMatchObject({ kind: 'report', exitCode: 1 });
      expect(settle).toHaveBeenCalledExactlyOnceWith('interrupted');
      expect(session.io.errors()).toBe(before);
    } finally { await session.close(); }
  });

  it('reports a new fail after a circular heal apply response (TEST-C5)', async () => {
    const session = await proposalSession();
    try {
      const envelope: Record<string, unknown> = {};
      envelope.self = envelope;
      queuePreparation(vi.fn(async () => ({ exitCode: 0, envelope } as HealCommandOutput)));
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      expect(await session.deps.beginHealApply!(token)).toMatchObject({ proceed: true });
      const report = await session.deps.settleHealApply!(token, 'authorized');
      expect(report.kind).toBe('report');
      expect(() => JSON.stringify((report as { envelope: unknown }).envelope)).toThrow(TypeError);
      const beforeCrash = session.io.errors();
      const saved = await session.deps.failHealApply!(token, new TypeError('circular response'));
      expect(saved).toEqual({ kind: 'error', code: 'HEAL_APPLY_FAILED', message: 'the apply crashed unexpectedly (TypeError)' });
      const line = 'ambercast mcp: heal apply crashed unexpectedly (TypeError). Set AMBERCAST_DEBUG=1 to print the message and stack; they may contain sensitive data.\n';
      expect(session.io.errors()).toBe(beforeCrash + line);
      const beforeReplay = session.io.errors();
      expect(await session.deps.failHealApply!(token, new Error('later'))).toEqual(saved);
      expect(session.io.errors()).toBe(beforeReplay);
    } finally { await session.close(); }
  });
  it('writes one safe line for a crashed real-server run (TEST-C1)', async () => {
    const { result, errors } = await crashedRun(Object.assign(new TypeError('secret /tmp/x'), {}));
    const jobId = ((result._meta as { job: JobRecord }).job).jobId;
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'JOB_FAILED: the job crashed unexpectedly (TypeError)' }], _meta: { job: { status: 'failed' } } });
    expect(errors).toBe(crashLine(jobId, 'TypeError'));
    expect(errors).not.toMatch(/secret|\/tmp\/x/);
  });

  it('prints escaped details only for debug 1 without changing the response (TEST-C3)', async () => {
    const makeCause = () => new TypeError('secret /tmp/x \u001b[31m');
    const normal = await crashedRun(makeCause());
    const debug = await crashedRun(makeCause(), '1');
    const normalResult = normal.result;
    const debugResult = debug.result;
    const normalJobId = ((normalResult._meta as { job: JobRecord }).job).jobId;
    const debugJobId = ((debugResult._meta as { job: JobRecord }).job).jobId;
    expect(normal.errors).toBe(crashLine(normalJobId, 'TypeError'));
    expect(debug.errors.startsWith(crashLine(debugJobId, 'TypeError'))).toBe(true);
    expect(debug.errors).toContain('cause message: secret /tmp/x \\u001b[31m\n');
    expect(debug.errors).toContain('cause stack:\n');
    expect(debug.errors).not.toContain('\u001b');
    const normalized = (result: Record<string, unknown>) => {
      const copy = structuredClone(result);
      const job = (copy._meta as { job: JobRecord }).job as unknown as Record<string, unknown>;
      job.jobId = '<jobId>';
      job.createdAt = '<createdAt>';
      job.lastUpdatedAt = '<lastUpdatedAt>';
      return copy;
    };
    expect(normalized(debugResult)).toEqual(normalized(normalResult));
    const normalizedOutput = (output: string, result: Record<string, unknown>) => {
      const job = (result._meta as { job: JobRecord }).job;
      return output.replaceAll(job.jobId, '<jobId>')
        .replace(/"createdAt":"[^"]+"/g, '"createdAt":"<createdAt>"')
        .replace(/"lastUpdatedAt":"[^"]+"/g, '"lastUpdatedAt":"<lastUpdatedAt>"');
    };
    expect(normalizedOutput(debug.output, debugResult)).toBe(normalizedOutput(normal.output, normalResult));
  });

  it.each(['0', 'false', ''])('treats AMBERCAST_DEBUG=%j as disabled (TEST-C3)', async (debug) => {
    const { result, errors } = await crashedRun(new TypeError('secret /tmp/x'), debug);
    expect(errors).toBe(crashLine(((result._meta as { job: JobRecord }).job).jobId, 'TypeError'));
  });

  it('uses Error for a string throw and omits debug details (TEST-C4)', async () => {
    const { result, errors } = await crashedRun('boom', '1');
    expect(result.content).toEqual([{ type: 'text', text: 'JOB_FAILED: the job crashed unexpectedly (Error)' }]);
    expect(errors).toBe(crashLine(((result._meta as { job: JobRecord }).job).jobId, 'Error'));
  });

  it('survives a throwing message getter (TEST-C4)', async () => {
    const cause = new Error('hidden');
    Object.defineProperty(cause, 'message', { get: () => { throw new Error('getter crashed'); } });
    const { result, errors } = await crashedRun(cause, '1');
    expect(errors).toContain(crashLine(((result._meta as { job: JobRecord }).job).jobId, 'Error'));
    expect(errors).not.toContain('cause message:');
  });

  it('uses Error for a throwing name getter without a secondary crash (TEST-C4)', async () => {
    const cause = Object.defineProperty({}, 'name', { get: () => { throw new Error('getter crashed'); } });
    const { result, errors } = await crashedRun(cause);
    expect(result.content).toEqual([{ type: 'text', text: 'JOB_FAILED: the job crashed unexpectedly (Error)' }]);
    expect(errors).toBe(crashLine(((result._meta as { job: JobRecord }).job).jobId, 'Error'));
  });

  it('reads a changing name getter once for the response and diagnostic (TEST-C4)', async () => {
    let reads = 0;
    const cause = Object.defineProperty({}, 'name', { get: () => ++reads === 1 ? 'First' : undefined });
    const { result, errors } = await crashedRun(cause);
    expect(reads).toBe(1);
    expect(result.content).toEqual([{ type: 'text', text: 'JOB_FAILED: the job crashed unexpectedly (First)' }]);
    expect(errors).toBe(crashLine(((result._meta as { job: JobRecord }).job).jobId, 'First'));
  });

  it('escapes control characters in the reported name onto one line (TEST-C4)', async () => {
    const cause = new Error('hidden');
    cause.name = 'Odd\u001b\nName';
    const { result, errors } = await crashedRun(cause);
    expect(errors).toBe(crashLine(((result._meta as { job: JobRecord }).job).jobId, 'Odd\\u001b\\nName'));
    expect(result.content).toEqual([{ type: 'text', text: 'JOB_FAILED: the job crashed unexpectedly (Odd\u001b\nName)' }]);
    expect(errors.split('\n')).toHaveLength(2);
  });
});

async function issuedToken(deps: McpServerDeps): Promise<string> {
  const result = await deps.healPreview({}, noProgress);
  const token = 'applyToken' in result ? result.applyToken : undefined;
  expect(token).toMatch(/^[0-9a-f]{32}$/);
  return token!;
}

function expectTokenError(outcome: Awaited<ReturnType<NonNullable<McpServerDeps['applyHeal']>>>, state: string): void {
  expect(outcome.kind).toBe('error');
  expect(JSON.stringify(outcome)).toMatch(new RegExp(state, 'i'));
}

function expectNoRetainedClosures(record: unknown, preparation: HealPreparation, setProgress: unknown): void {
  expect(record).toBeDefined();
  const seen = new Set<object>();
  function visit(value: unknown): void {
    expect(value).not.toBe(preparation);
    expect(value).not.toBe(setProgress);
    expect(typeof value).not.toBe('function');
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (value instanceof Map) for (const [key, entry] of value) { visit(key); visit(entry); }
    if (value instanceof Set) for (const entry of value) visit(entry);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if ('value' in descriptor) visit(descriptor.value);
      else {
        expect(descriptor.get).toBeUndefined();
        expect(descriptor.set).toBeUndefined();
      }
    }
  }
  visit(record);
}

describe('runtime/mcp-command', () => {
  describe('bounded heal proposal store (TEST-448)', () => {
    function fixture() {
      let now = 0;
      const stderr = streams().stderr;
      const store = new (mcpCommand as unknown as {
        HealProposalStore: new (clock: () => number, stderr: NodeJS.WritableStream) => {
          reserve(): {
            issue(preparation: HealPreparation, progress?: (context: McpProgressContext) => () => Promise<void>): string;
            release(): void;
          } | undefined;
          markDelivered(token: string): void;
          consume: NonNullable<McpServerDeps['beginHealApply']>;
          settle(token: string, confirm: 'authorized' | 'declined' | 'interrupted', progress?: McpProgressContext): Promise<ToolOutcome>;
          apply: NonNullable<McpServerDeps['applyHeal']>;
          fail: NonNullable<McpServerDeps['failHealApply']>;
          finalize(token: string): void;
          proposals: Map<string, unknown>;
          diagnostics: Map<string, unknown>;
        };
      }).HealProposalStore(() => now, stderr);
      const settle = vi.fn(async () => healOutput());
      const preparation: HealPreparation = { hasCommits: true, cases: [], preview: healOutput, settle };
      const issue = () => store.reserve()!.issue(preparation);
      return { store, settle, preparation, issue, stderr, at: (time: number) => { now = time; } };
    }

    it('reserves seven, admits the eighth and refuses the ninth (D1)', async () => {
      const { store, issue, preparation } = fixture();
      const token = issue();
      expect((await store.consume(token)).proceed).toBe(true);
      const slots = Array.from({ length: 6 }, () => store.reserve()!);
      const eighth = store.reserve()!;
      expect(eighth).toBeDefined();
      expect(store.reserve()).toBeUndefined();
      eighth.release();
      eighth.release();
      expect(() => eighth.issue(preparation)).toThrow();
      const replacement = store.reserve()!;
      const pending = replacement.issue(preparation);
      expect(() => replacement.issue(preparation)).toThrow();
      replacement.release();
      expect(store.reserve()).toBeUndefined();
      expect((await store.consume(pending)).proceed).toBe(true);
      slots.forEach((slot) => slot.release());
    });

    it('preserves a pending token and returns the slot when token generation throws', async () => {
      const { store, issue } = fixture();
      const token = issue();
      const slots = Array.from({ length: 6 }, () => store.reserve()!);
      cryptoFake.randomBytes.mockImplementationOnce(() => { throw new Error('entropy unavailable'); });
      expect(issue).toThrow('entropy unavailable');
      const replacement = store.reserve();
      expect(replacement).toBeDefined();
      expect(store.reserve()).toBeUndefined();
      expect(await store.apply(token, 'authorized')).toMatchObject({ kind: 'report' });
      replacement!.release();
      slots.forEach((slot) => slot.release());
    });

    it('sweeps expired proposals on reservation release and retains a cleanup timer', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { store, issue, at } = fixture();
        const token = issue();
        const slot = store.reserve()!;
        at(600_001);
        slot.release();
        expect(store.proposals.has(token)).toBe(false);
        expect(store.diagnostics.get(token)).toMatchObject({ kind: 'expired' });
        expect(vi.getTimerCount()).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([600_000, 600_001])('checks first delivery at issued age %i (D3)', async (age) => {
      const { store, preparation, at, settle } = fixture();
      const setProgress = () => async () => {};
      const token = store.reserve()!.issue(preparation, setProgress);
      at(age);
      store.markDelivered(token);
      if (age === 600_000) {
        at(age + 600_000);
        expect(await store.apply(token, 'authorized')).toMatchObject({ kind: 'report' });
        expect(settle).toHaveBeenCalledOnce();
        expect(store.proposals.get(token)).not.toHaveProperty('preparation');
        expect(store.proposals.get(token)).not.toHaveProperty('setProgress');
        expectNoRetainedClosures(store.proposals.get(token), preparation, setProgress);
      } else {
        expectTokenError(await store.apply(token, 'authorized'), 'expired');
        expect(settle).not.toHaveBeenCalled();
        expect(store.proposals.has(token)).toBe(false);
      }
    });

    it.each([600_000, 600_001])('checks undelivered consumption at issued age %i (D3)', async (age) => {
      const { store, issue, at, settle } = fixture();
      const token = issue();
      at(age);
      const outcome = await store.apply(token, 'authorized');
      if (age === 600_000) {
        expect(outcome).toMatchObject({ kind: 'report' });
        expect(settle).toHaveBeenCalledOnce();
      } else {
        expect(outcome).toEqual({ kind: 'error', code: 'HEAL_APPLY_TOKEN_INVALID', message: 'expired' });
        expect(settle).not.toHaveBeenCalled();
        expect(store.proposals.has(token)).toBe(false);
      }
    });

    it.each([600_000, 600_001])('retains superseded diagnostics at age %i (D3)', async (age) => {
      const { store, issue, at, settle } = fixture();
      const token = issue();
      at(12);
      issue();
      at(12 + age);
      expectTokenError(await store.apply(token, 'authorized'), age === 600_000 ? 'superseded' : 'unknown-token');
      expect(store.proposals.has(token)).toBe(false);
      expect(settle).not.toHaveBeenCalled();
    });

    it('evicts only the oldest diagnostic at the diagnostic cap (D7)', async () => {
      const { store, issue, settle, preparation } = fixture();
      const completed = issue();
      const report = await store.apply(completed, 'authorized');
      expect(report).toMatchObject({ kind: 'report' });
      expect(settle).toHaveBeenCalledOnce();
      settle.mockClear();
      const oldest = issue();
      const setProgress = () => async () => {};
      const next = store.reserve()!.issue(preparation, setProgress);
      let last = next;
      for (let index = 0; index < 1024; index++) last = issue();
      expect(store.diagnostics.size).toBe(1024);
      expectNoRetainedClosures(store.diagnostics.get(next), preparation, setProgress);
      expectTokenError(await store.apply(oldest, 'authorized'), 'unknown-token');
      expectTokenError(await store.apply(next, 'authorized'), 'superseded');
      expect(await store.apply(completed, 'authorized')).toEqual(report);
      expect(settle).not.toHaveBeenCalled();
      expect(await store.apply(last, 'authorized')).toMatchObject({ kind: 'report' });
      expect(settle).toHaveBeenCalledOnce();
    });

    it('retains 63 outcomes and refuses to borrow the last pending slot (D7)', async () => {
      const { store, issue, at, settle } = fixture();
      const outcomes = [];
      for (let index = 0; index < 63; index++) {
        const token = issue();
        outcomes.push({ token, outcome: await store.apply(token, 'authorized') });
      }
      const pending = issue();
      expect(store.reserve()).toBeUndefined();
      at(600_000);
      for (const { token, outcome } of outcomes) expect(await store.apply(token, 'authorized')).toEqual(outcome);
      expect(await store.apply(pending, 'authorized')).toMatchObject({ kind: 'report' });
      expect(settle).toHaveBeenCalledTimes(64);
      at(600_001);
      expect(store.reserve()).toBeDefined();
    });

    it('keeps 56 results and eight admitted results through burst settlement (D7)', async () => {
      const { store, issue, at, settle } = fixture();
      const results = [];
      for (let index = 0; index < 56; index++) {
        const token = issue();
        results.push({ token, outcome: await store.apply(token, 'authorized') });
      }
      const live = [];
      for (let index = 0; index < 8; index++) {
        const token = issue();
        expect((await store.consume(token)).proceed).toBe(true);
        live.push(token);
      }
      expect(store.reserve()).toBeUndefined();
      results.push(...await Promise.all(live.map(async (token) => {
        const outcome = await store.settle(token, 'authorized');
        expect(outcome).toMatchObject({ kind: 'report' });
        store.finalize(token);
        return { token, outcome };
      })));
      expect(store.reserve()).toBeUndefined();
      at(600_000);
      for (const { token, outcome } of results) {
        expect(await store.consume(token)).toEqual({ proceed: false, outcome });
      }
      expect(settle).toHaveBeenCalledTimes(64);
    });

    it.each([62, 61])('preserves the new pending token on post-issue failure with %i completed results (E3)', async (completed) => {
      const { store } = fixture();
      const prototype = Object.getPrototypeOf(store) as Pick<typeof store, 'reserve'>;
      const reserve = prototype.reserve;
      const session = await proposalSession();
      try {
        for (let index = 0; index < completed; index++) {
          queuePreparation();
          await session.deps.applyHeal!(await issuedToken(session.deps), 'declined');
        }
        const { settle: oldSettle } = queuePreparation();
        const old = await issuedToken(session.deps);
        const { settle } = queuePreparation();
        let next: string | undefined;
        const spy = vi.spyOn(prototype, 'reserve').mockImplementationOnce(function (this: typeof store) {
          const reservation = reserve.call(this)!;
          return {
            issue: (...args) => {
              next = reservation.issue(...args);
              throw new Error('after issue');
            },
            release: () => reservation.release(),
          };
        });
        try {
          await expect(session.deps.healPreview({}, noProgress)).rejects.toThrow('after issue');
        } finally {
          spy.mockRestore();
        }
        expect(next).toMatch(/^[0-9a-f]{32}$/);
        expectTokenError(await session.deps.applyHeal!(old, 'authorized'), 'superseded');
        expect(oldSettle).not.toHaveBeenCalled();
        if (completed === 62) {
          expect(await session.deps.applyHeal!(next!, 'authorized')).toMatchObject({ kind: 'report' });
          expect(settle).toHaveBeenCalledOnce();
          queuePreparation();
          await issuedToken(session.deps);
        } else {
          queuePreparation();
          await issuedToken(session.deps);
          expectTokenError(await session.deps.applyHeal!(next!, 'authorized'), 'superseded');
          expect(settle).not.toHaveBeenCalled();
        }
      } finally {
        await session.close();
      }
    });

    it('returns the first failure without invoking preparation (E1)', async () => {
      const { store, issue, settle } = fixture();
      const token = issue();
      expect((await store.consume(token)).proceed).toBe(true);
      const failure = await store.fail(token, new TypeError('private'));
      expect(failure).toEqual({ kind: 'error', code: 'HEAL_APPLY_FAILED', message: 'the apply crashed unexpectedly (TypeError)' });
      expect(await store.settle(token, 'authorized')).toEqual(failure);
      expect(await store.consume(token)).toEqual({ proceed: false, outcome: failure });
      expect(settle).not.toHaveBeenCalled();
    });

    it('publishes a render failure before stderr can finalize the saved report', async () => {
      const { store, issue, stderr } = fixture();
      const token = issue();
      expect((await store.consume(token)).proceed).toBe(true);
      expect(await store.settle(token, 'authorized')).toMatchObject({ kind: 'report' });
      const waiting = store.consume(token);
      const write = vi.spyOn(stderr, 'write').mockImplementationOnce(() => {
        store.finalize(token);
        return true;
      });
      const failure = await store.fail(token, new TypeError('private'));
      expect(write).toHaveBeenCalled();
      expect(failure).toMatchObject({ kind: 'error', code: 'HEAL_APPLY_FAILED' });
      expect(await waiting).toEqual({ proceed: false, outcome: failure });
      expect(await store.consume(token)).toEqual({ proceed: false, outcome: failure });
    });

    it('joins running settlement and publishes only after finalize (D4)', async () => {
      const { store, issue, settle } = fixture();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      settle.mockImplementationOnce(async () => {
        await gate;
        return healOutput();
      });
      const token = issue();
      expect((await store.consume(token)).proceed).toBe(true);
      const first = store.settle(token, 'authorized');
      const returned = vi.fn();
      const replay = store.consume(token).then(returned);
      let joined: Promise<ToolOutcome[]>;
      try {
        await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce());
        joined = Promise.all([first, store.settle(token, 'declined'), store.fail(token, new Error('later'))]);
      } finally {
        release();
      }
      const results = await joined;
      expect(results[0]).toMatchObject({ kind: 'report' });
      expect(results).toEqual([results[0], results[0], results[0]]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(returned).not.toHaveBeenCalled();
      store.finalize(token);
      await replay;
      expect(returned).toHaveBeenCalledExactlyOnceWith({ proceed: false, outcome: results[0] });
      expect(await store.consume(token)).toEqual({ proceed: false, outcome: results[0] });
      expect(settle).toHaveBeenCalledOnce();
    });

    it.each([false, true])('keeps rendering protected and releases precisely one live slot (E5, failure: %s)', async (fails) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { store, issue, at, settle, stderr } = fixture();
        const token = issue();
        expect((await store.consume(token)).proceed).toBe(true);
        const report = await store.settle(token, 'authorized');
        const slots = Array.from({ length: 7 }, () => store.reserve()!);
        expect(store.reserve()).toBeUndefined();
        at(600_001);
        vi.advanceTimersByTime(600_001);
        expect(store.proposals.has(token)).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        expect(store.reserve()).toBeUndefined();
        const replay = store.consume(token);
        const returned = vi.fn();
        void replay.then(returned);
        // Let both consume and its observer run if replay is already available.
        await Promise.resolve();
        await Promise.resolve();
        expect(returned).not.toHaveBeenCalled();
        let published = report;
        if (fails) {
          const record = store.proposals.get(token) as { settlement: { outcome: ToolOutcome } };
          const diagnostic = vi.spyOn(stderr, 'write').mockImplementation(() => { throw new Error('stderr unavailable'); });
          published = await store.fail(token, new TypeError('render detail'));
          expect(record.settlement.outcome).toEqual(report);
          expect(diagnostic).toHaveBeenCalled();
          expect(published).toEqual({ kind: 'error', code: 'HEAL_APPLY_FAILED', message: 'the apply crashed unexpectedly (TypeError)' });
        }
        store.finalize(token);
        expect(await replay).toEqual({ proceed: false, outcome: published });
        expectTokenError(await store.apply(token, 'authorized'), 'expired');
        expect(store.reserve()).toBeDefined();
        expect(store.reserve()).toBeUndefined();
        expect(settle).toHaveBeenCalledOnce();
        slots.forEach((slot) => slot.release());
      } finally {
        vi.useRealTimers();
      }
    });

    it('saves a synchronous progress setup failure (D4)', async () => {
      const { store, preparation, settle } = fixture();
      const token = store.reserve()!.issue(preparation, () => { throw new RangeError('private'); });
      expect((await store.consume(token)).proceed).toBe(true);
      const failure = await store.settle(token, 'authorized', noProgress);
      expect(failure).toEqual({ kind: 'error', code: 'HEAL_APPLY_FAILED', message: 'the apply crashed unexpectedly (RangeError)' });
      store.finalize(token);
      expect(await store.consume(token)).toEqual({ proceed: false, outcome: failure });
      expect(settle).not.toHaveBeenCalled();
    });

    it('rearms an early idle timer and moves the deadline on first delivery (D5)', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const timer = vi.spyOn(globalThis, 'setTimeout');
      try {
        const { store, preparation, at } = fixture();
        const setProgress = () => async () => {};
        const token = store.reserve()!.issue(preparation, setProgress);
        expect(vi.getTimerCount()).toBe(1);
        expect(timer.mock.results.at(-1)?.value.hasRef()).toBe(false);
        at(100);
        vi.advanceTimersByTime(600_001);
        expect(store.proposals.has(token)).toBe(true);
        expect(vi.getTimerCount()).toBe(1);
        at(600_000);
        store.markDelivered(token);
        at(1_200_000);
        vi.advanceTimersByTime(600_000);
        expect(store.proposals.has(token)).toBe(true);
        at(1_200_001);
        vi.advanceTimersByTime(1);
        expect(store.proposals.has(token)).toBe(false);
        expect(store.diagnostics.has(token)).toBe(true);
        expectNoRetainedClosures(store.diagnostics.get(token), preparation, setProgress);
        expect(vi.getTimerCount()).toBe(1);
      } finally {
        timer.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  describe('guarded transport send (TEST-B1)', () => {
    const responseMessage = { jsonrpc: '2.0' as const, id: 7, result: {} };
    const notification = { jsonrpc: '2.0' as const, method: 'notifications/progress' };
    const request = { jsonrpc: '2.0' as const, id: 8, method: 'elicitation/create' };

    it.each([
      [responseMessage, 'ambercast mcp: failed to send a response\n', 7],
      [notification, 'ambercast mcp: failed to send a notification (notifications/progress)\n', undefined],
      [request, 'ambercast mcp: failed to send a request (elicitation/create)\n', undefined],
      [{ jsonrpc: '2.0' as const, method: 'notice\u001b[31m' }, 'ambercast mcp: failed to send a notification (notice\\u001b[31m)\n', undefined],
    ])('logs one line and resolves for a rejected lower send %#', async (message, line, responseId) => {
      const stderr = streams().stderr;
      let written = '';
      stderr.on('data', (chunk: Buffer | string) => { written += String(chunk); });
      const onResponse = vi.fn();
      const send = vi.fn(async () => { throw new Error('send failed'); });
      await expect(createGuardedSend(send, { stderr, isClosed: () => false, onResponse })(message)).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledOnce();
      expect(written).toBe(line);
      expect(onResponse.mock.calls).toEqual(responseId === undefined ? [] : [[responseId]]);
    });

    it('logs once and reports an error response id when the lower send rejects', async () => {
      const io = streams();
      const onResponse = vi.fn();
      const send = vi.fn(async () => { throw new Error('send failed'); });
      const errorResponse = { jsonrpc: '2.0' as const, id: 9, error: { code: -32603, message: 'Internal error' } };

      await expect(createGuardedSend(send, { stderr: io.stderr, isClosed: () => false, onResponse })(errorResponse)).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledOnce();
      expect(io.errors()).toBe('ambercast mcp: failed to send a response\n');
      expect(onResponse).toHaveBeenCalledExactlyOnceWith(9);
    });

    it('keeps successful sends silent and reports only response ids', async () => {
      const io = streams();
      const onResponse = vi.fn();
      const send = vi.fn(async () => {});
      const guarded = createGuardedSend(send, { stderr: io.stderr, isClosed: () => false, onResponse });
      await guarded(responseMessage);
      await guarded(notification);
      await guarded(request);
      expect(send).toHaveBeenCalledTimes(3);
      expect(onResponse.mock.calls).toEqual([[7]]);
      expect(io.errors()).toBe('');
    });

    it('does not call the lower send or log after close', async () => {
      const io = streams();
      const send = vi.fn(async () => {});
      const onResponse = vi.fn();
      await createGuardedSend(send, { stderr: io.stderr, isClosed: () => true, onResponse })(responseMessage);
      expect(send).not.toHaveBeenCalled();
      expect(onResponse).not.toHaveBeenCalled();
      expect(io.errors()).toBe('');
    });

    it('resolves and logs once when the lower send throws synchronously', async () => {
      const io = streams();
      const order: string[] = [];
      const send = vi.fn((): Promise<void> => { order.push('send'); throw new Error('sync failure'); });
      const onResponse = vi.fn((id: string | number) => { order.push(`response:${id}`); });
      const guarded = createGuardedSend(send, { stderr: io.stderr, isClosed: () => false, onResponse });
      const result = guarded(responseMessage);
      expect(order).toEqual(['send', 'response:7']);
      await expect(result).resolves.toBeUndefined();
      expect(io.errors()).toBe('ambercast mcp: failed to send a response\n');
      expect(onResponse).toHaveBeenCalledExactlyOnceWith(7);
    });

    it('resolves when stderr.write throws', async () => {
      const stderr = { write: () => { throw new Error('log failure'); } } as unknown as NodeJS.WritableStream;
      await expect(createGuardedSend(async () => { throw new Error('send failure'); }, {
        stderr, isClosed: () => false,
      })(notification)).resolves.toBeUndefined();
    });

    it('calls onResponse immediately after invoking a pending lower send', async () => {
      let rejectSend!: (reason: Error) => void;
      const order: string[] = [];
      const send = vi.fn(() => {
        order.push('send');
        return new Promise<void>((_resolve, reject) => { rejectSend = reject; });
      });
      const io = streams();
      const guarded = createGuardedSend(send, {
        stderr: io.stderr, isClosed: () => false, onResponse: (id) => { order.push(`response:${id}`); },
      });
      const result = guarded(responseMessage);
      expect(order).toEqual(['send', 'response:7']);
      expect(io.errors()).toBe('');
      rejectSend(new Error('later failure'));
      await expect(result).resolves.toBeUndefined();
      expect(io.errors()).toBe('ambercast mcp: failed to send a response\n');
    });
  });

  it('continues progress after the second transport send fails (TEST-B2)', async () => {
    serverFake.useReal = true;
    const attempts: string[] = [];
    const originalSend = StdioServerTransport.prototype.send;
    let progressCount = 0;
    const sendSpy = vi.spyOn(StdioServerTransport.prototype, 'send').mockImplementation(function (this: StdioServerTransport, message) {
      if ('method' in message && message.method === 'notifications/progress') {
        progressCount += 1;
        attempts.push(`progress:${progressCount}`);
        if (progressCount === 2) return Promise.reject(new Error('progress send failed'));
      } else if ('id' in message && message.id === 1 && 'result' in message) attempts.push('response');
      return originalSend.call(this, message);
    });
    let releaseRun!: (value: RunCommandOutput) => void;
    vi.mocked(runRunCommand).mockImplementationOnce(({ events }) => new Promise<RunCommandOutput>((resolve) => {
      releaseRun = trackRelease(resolve);
      events?.emit({ type: 'step-start', stepId: 'one' });
      events?.emit({ type: 'step-start', stepId: 'two' });
      events?.emit({ type: 'step-start', stepId: 'three' });
    }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    try {
      await initialize(io);
      const stderrBeforeCall = io.errors();
      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'ambercast_run', arguments: {}, _meta: { progressToken: 'run-progress' },
      } })}\n`);
      await vi.waitFor(() => expect(progressCount).toBe(3));
      releaseRun({ exitCode: 0, envelope: { errors: [] } } as unknown as RunCommandOutput);
      await response(io, 1);
      expect(attempts).toEqual(['progress:1', 'progress:2', 'progress:3', 'response']);
      const messages = io.output().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      const progress = messages.filter((message) => message.method === 'notifications/progress');
      expect(progress.map((message) => (message.params as Record<string, unknown>).progress)).toEqual([1, 3]);
      expect(messages.findIndex((message) => message.id === 1)).toBeGreaterThan(messages.findIndex((message) =>
        message.method === 'notifications/progress' && (message.params as Record<string, unknown>).progress === 3));
      expect(io.errors().slice(stderrBeforeCall.length)).toBe('ambercast mcp: failed to send a notification (notifications/progress)\n');
    } finally {
      sendSpy.mockRestore();
      io.stdin.end();
      await running;
    }
  });
  it.each([
    [new TypeError('connection refused'), 'TypeError'],
    ['connection refused', 'Error'],
  ])('reports a connect rejection as one startup error with exit 3 (%s) (TEST-B2)', async (failure, name) => {
    serverFake.connectFailure = failure;
    const io = streams();
    const directory = await fixtureDirectory();
    const stdinEndListeners = io.stdin.listenerCount('end');
    const sigtermListeners = process.listenerCount('SIGTERM');
    const sigintListeners = process.listenerCount('SIGINT');

    const exitCode = await runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });

    expect(exitCode).toBe(3);
    expect(io.errors()).toBe(`ambercast mcp: failed to start (${name})\n`);
    expect(io.output()).toBe('');
    expect(io.stdin.listenerCount('end')).toBe(stdinEndListeners);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermListeners);
    expect(process.listenerCount('SIGINT')).toBe(sigintListeners);
    expect(serverFake.connected).not.toHaveBeenCalled();
  });

  it.each([
    ['candidate-changed', groundingHints.candidateChanged],
    ['proposal-rejected', groundingHints.zero],
  ] as const)('TEST-637-2 returns the mapped %s hint and exit code over MCP', async (reason, hint) => {
    const session = createFakeBrowserSession(new Map());
    const children = reason === 'candidate-changed' ? [{ role: 'button', name: 'Submit', children: [] }] : [];
    vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue({
      tree: { role: 'root', name: '', children }, rawYaml: '', scalarValues: [],
    });
    vi.spyOn(session, 'resolveGrounded').mockResolvedValue({ kind: 'miss', reason: 'element-not-found' });
    const executor = createFakeAiExecutor({ execute: () => ({
      data: { proposal: { outcome: 'found', role: 'button', name: 'Submit' } }, raw: '',
    }) });
    const scenario = createScenario({
      uiExecutor: () => createFakeUiExecutor(() => session),
      resolveAiExecutor: async () => executor,
    });
    const storage = scenario.recordingStorage.storage;
    const file = await writePrompt(storage);
    await seedFreshArtifacts(storage, file, [{
      id: 'submit', kind: 'action', action: 'click',
      intent: { description: 'Submit control', roleHint: 'button',
        sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 56 } },
    }], {});
    vi.mocked(runRunCommand).mockImplementationOnce(async () => buildRunReport({
      startedAt: '2026-11-20T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false },
      outcome: await run(scenario.deps, DEFAULT_OPTIONS),
    }) as RunCommandOutput);

    serverFake.useReal = true;
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1000, ...io });
    try {
      await initialize(io);
      sendRequest(io, 1, 'ambercast_run', { resolve: true });
      const result = (await response(io, 1)).result as { structuredContent: RunCommandOutput['envelope'] };
      assertDiagnosable(result.structuredContent);
      expect(result).toMatchObject({
        _meta: { exitCode: 4 },
        structuredContent: { errors: [{ code: 'GROUNDING_UNRESOLVED', hint, details: {
          reason,
          ...(reason === 'proposal-rejected'
            ? { proposalMatchCount: 0, rejection: 'not-unique', suggestedFix: 'check-page-state' }
            : { verification: 'element-not-found' }),
        } }] },
      });
    } finally {
      io.stdin.end();
      expect(await running).toBe(0);
    }
  });

  it('returns a non-terminal job handle, then the terminal run response with job metadata (TEST-C1, TEST-C2)', async () => {
    serverFake.useReal = true;
    let release!: (value: RunCommandOutput) => void;
    vi.mocked(runRunCommand).mockImplementationOnce(() => new Promise<RunCommandOutput>((resolve) => { release = resolve; }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    const handle = (await response(io, 1)).result as Record<string, unknown>;
    const job = assertRecordResponse(handle, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
    sendRequest(io, 2, 'ambercast_job_status', { jobId: job.jobId, waitMs: 0 });
    assertRecordResponse((await response(io, 2)).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
    const envelope = { summary: 'completed', errors: [] };
    release({ exitCode: 0, envelope } as unknown as RunCommandOutput);
    sendRequest(io, 3, 'ambercast_job_status', { jobId: job.jobId, waitMs: 1000 });
    expect((await response(io, 3)).result).toMatchObject({
      isError: false, structuredContent: envelope, _meta: { exitCode: 0, job: { jobId: job.jobId, status: 'completed' } },
    });
    io.stdin.end();
    expect(await running).toBe(0);
  });

  it('reports missing job IDs for status and cancel (TEST-C2, TEST-C3)', async () => {
    serverFake.useReal = true;
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    for (const [id, name] of [[1, 'ambercast_job_status'], [2, 'ambercast_job_cancel']] as const) {
      sendRequest(io, id, name, { jobId: 'missing-job' });
      const result = (await response(io, id)).result as Record<string, unknown>;
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: expect.stringMatching(/^JOB_NOT_FOUND: missing-job/) }]);
    }
    io.stdin.end();
    expect(await running).toBe(0);
  });

  it('runs check synchronously while a write job is working (TEST-C6)', async () => {
    serverFake.useReal = true;
    let release!: (value: RunCommandOutput) => void;
    vi.mocked(runRunCommand).mockImplementationOnce(() => new Promise<RunCommandOutput>((resolve) => { release = resolve; }));
    vi.mocked(runCheckCommand).mockResolvedValueOnce({ exitCode: 0, envelope: { summary: 'checked' } } as unknown as Awaited<ReturnType<typeof runCheckCommand>>);
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    sendRequest(io, 2, 'ambercast_check');
    try {
      expect((await response(io, 2)).result).toMatchObject({ isError: false, structuredContent: { summary: 'checked' }, _meta: { exitCode: 0 } });
      expect(runCheckCommand).toHaveBeenCalledTimes(1);
    } finally {
      release({ exitCode: 0, envelope: { errors: [] } } as unknown as RunCommandOutput);
      io.stdin.end();
      await running;
    }
  });

  it('cancels a running job by aborting its runtime signal (TEST-C3)', async () => {
    serverFake.useReal = true;
    let aborted = false;
    vi.mocked(runRunCommand).mockImplementationOnce(({ signal }) => new Promise<RunCommandOutput>((resolve) => {
      signal?.addEventListener('abort', () => {
        aborted = true;
        resolve({ exitCode: 4, envelope: { errors: [{ scope: 'run', code: 'INTERRUPTED' }] } } as unknown as RunCommandOutput);
      }, { once: true });
    }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    const handle = (await response(io, 1)).result as Record<string, unknown>;
    const jobId = (handle.structuredContent as Record<string, unknown>).jobId;
    sendRequest(io, 2, 'ambercast_job_cancel', { jobId });
    assertRecordResponse((await response(io, 2)).result, { tool: 'run', status: 'cancelled', statusMessage: 'cancelled', progress: 0 });
    expect(aborted).toBe(true);
    io.stdin.end();
    expect(await running).toBe(0);
  });

  it('uses the first settlement at the sync wait boundary in both orders (TEST-C1)', async () => {
    for (const order of ['runtime-first', 'timer-first'] as const) {
    serverFake.useReal = true;
    let releaseRun!: (value: RunCommandOutput) => void;
    let runStarted!: () => void;
    const started = new Promise<void>((resolve) => { runStarted = resolve; });
    vi.mocked(runRunCommand).mockImplementationOnce(() => {
      runStarted();
      return new Promise<RunCommandOutput>((resolve) => { releaseRun = trackRelease(resolve); });
    });
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 20, ...io });
    await initialize(io);
    vi.useFakeTimers();
    try {
      sendRequest(io, 1, 'ambercast_run');
      await vi.advanceTimersByTimeAsync(0);
      await started;
      const output = { exitCode: 0, envelope: { summary: 'done', errors: [] } } as unknown as RunCommandOutput;
      if (order === 'runtime-first') {
        releaseRun(output);
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(20);
        expect((await response(io, 1)).result).toMatchObject({ structuredContent: output.envelope, _meta: { exitCode: 0 } });
      } else {
        await vi.advanceTimersByTimeAsync(20);
        assertRecordResponse(responseNow(io, 1).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
        releaseRun(output);
      }
    } finally {
      releaseRun?.({ exitCode: 0, envelope: { errors: [] } } as unknown as RunCommandOutput);
      vi.useRealTimers();
      io.stdin.end();
      await running;
    }
    }
  });

  it('returns status immediately at waitMs zero and long-polls until completion (TEST-C2)', async () => {
    serverFake.useReal = true;
    let releaseRun!: (value: RunCommandOutput) => void;
    vi.mocked(runRunCommand).mockImplementationOnce(() => new Promise<RunCommandOutput>((resolve) => { releaseRun = trackRelease(resolve); }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    const job = assertRecordResponse((await responseSoon(io, 1)).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
    vi.useFakeTimers();
    try {
      const beforeStatus = Date.now();
      sendRequest(io, 2, 'ambercast_job_status', { jobId: job.jobId, waitMs: 0 });
      await vi.advanceTimersByTimeAsync(0);
      assertRecordResponse(responseNow(io, 2).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
      sendRequest(io, 4, 'ambercast_job_status', { jobId: job.jobId });
      await vi.advanceTimersByTimeAsync(0);
      assertRecordResponse(responseNow(io, 4).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
      expect(Date.now()).toBe(beforeStatus);
      sendRequest(io, 3, 'ambercast_job_status', { jobId: job.jobId, waitMs: 5000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(io.output()).not.toMatch(/"id":3[,}]/);
      releaseRun({ exitCode: 0, envelope: { summary: 'done', errors: [] } } as unknown as RunCommandOutput);
      await vi.advanceTimersByTimeAsync(0);
      expect(responseNow(io, 3).result).toMatchObject({ _meta: { exitCode: 0, job: { jobId: job.jobId, status: 'completed', statusMessage: 'completed' } } });
    } finally {
      releaseRun?.({ exitCode: 0, envelope: { errors: [] } } as unknown as RunCommandOutput);
      vi.useRealTimers();
      io.stdin.end();
      await running;
    }
  });

  it('cancels queued work without invoking its runtime and preserves terminal cancellation (TEST-C3)', async () => {
    serverFake.useReal = true;
    let releaseFirst!: (value: RunCommandOutput) => void;
    vi.mocked(runRunCommand).mockImplementationOnce(() => new Promise<RunCommandOutput>((resolve) => { releaseFirst = trackRelease(resolve); }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    await responseSoon(io, 1);
    sendRequest(io, 2, 'ambercast_run');
    const queued = (await responseSoon(io, 2)).result as Record<string, unknown>;
    const queuedId = (queued.structuredContent as JobRecord).jobId;
    expect((queued.structuredContent as JobRecord).status).toBe('working');
    expect(runRunCommand).toHaveBeenCalledTimes(1);
    sendRequest(io, 3, 'ambercast_job_cancel', { jobId: queuedId });
    const cancelled = assertRecordResponse((await response(io, 3)).result, { tool: 'run', status: 'cancelled', statusMessage: 'cancelled before start', progress: 0 });
    expect(cancelled.jobId).toBe(queuedId);
    sendRequest(io, 4, 'ambercast_job_cancel', { jobId: queuedId });
    expect((await response(io, 4)).result).toEqual((await response(io, 3)).result);
    expect(runRunCommand).toHaveBeenCalledTimes(1);
    releaseFirst({ exitCode: 0, envelope: { errors: [] } } as unknown as RunCommandOutput);
    io.stdin.end();
    expect(await running).toBe(0);
    expect(runRunCommand).toHaveBeenCalledTimes(1);
  });

  it('returns cancel requested while an active runtime ignores abort (TEST-C3)', async () => {
    serverFake.useReal = true;
    let releaseRun!: (value: RunCommandOutput) => void;
    vi.mocked(runRunCommand).mockImplementationOnce(() => new Promise<RunCommandOutput>((resolve) => { releaseRun = trackRelease(resolve); }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    const job = (await responseSoon(io, 1)).result as Record<string, unknown>;
    const jobId = (job.structuredContent as JobRecord).jobId;
    vi.useFakeTimers();
    try {
      sendRequest(io, 2, 'ambercast_job_cancel', { jobId });
      await vi.advanceTimersByTimeAsync(10_000);
      assertRecordResponse(responseNow(io, 2).result, { tool: 'run', status: 'working', statusMessage: 'cancel requested', progress: 0 });
      releaseRun({ exitCode: 4, envelope: { errors: [{ scope: 'run', code: 'INTERRUPTED' }] } } as unknown as RunCommandOutput);
      sendRequest(io, 3, 'ambercast_job_cancel', { jobId });
      await vi.advanceTimersByTimeAsync(0);
      assertRecordResponse(responseNow(io, 3).result, { tool: 'run', status: 'cancelled', statusMessage: 'cancelled', progress: 0 });
    } finally {
      releaseRun?.({ exitCode: 4, envelope: { errors: [{ scope: 'run', code: 'INTERRUPTED' }] } } as unknown as RunCommandOutput);
      vi.useRealTimers();
      io.stdin.end();
      await running;
    }
  });

  it.each([
    ['completed', { exitCode: 0, envelope: { errors: [] } }],
    ['cancelled', { exitCode: 4, envelope: { errors: [{ scope: 'run', code: 'INTERRUPTED' }] } }],
  ] as const)('keeps the %s terminal record unchanged on repeated cancel (TEST-C3)', async (status, output) => {
    serverFake.useReal = true;
    let releaseRun!: (value: RunCommandOutput) => void;
    vi.mocked(runRunCommand).mockImplementationOnce(() => new Promise<RunCommandOutput>((resolve) => { releaseRun = trackRelease(resolve); }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    const first = assertRecordResponse((await responseSoon(io, 1)).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
    const jobId = first.jobId;
    releaseRun(output as unknown as RunCommandOutput);
    sendRequest(io, 4, 'ambercast_job_status', { jobId, waitMs: 1000 });
    await response(io, 4);
    sendRequest(io, 2, 'ambercast_job_cancel', { jobId });
    const cancelled = assertRecordResponse((await response(io, 2)).result, { tool: 'run', status, statusMessage: status, progress: 0 });
    sendRequest(io, 3, 'ambercast_job_cancel', { jobId });
    expect((await response(io, 3)).result).toEqual((await response(io, 2)).result);
    expect(cancelled.jobId).toBe(jobId);
    io.stdin.end();
    expect(await running).toBe(0);
  });

  it('keeps natural completion when it settles before an abort request (TEST-C3)', async () => {
    serverFake.useReal = true;
    let releaseRun!: (value: RunCommandOutput) => void;
    vi.mocked(runRunCommand).mockImplementationOnce(() => new Promise<RunCommandOutput>((resolve) => { releaseRun = trackRelease(resolve); }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    const job = assertRecordResponse((await responseSoon(io, 1)).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
    releaseRun({ exitCode: 0, envelope: { errors: [] } } as unknown as RunCommandOutput);
    sendRequest(io, 2, 'ambercast_job_status', { jobId: job.jobId, waitMs: 1000 });
    expect((await response(io, 2)).result).toMatchObject({ _meta: { job: { status: 'completed', statusMessage: 'completed' } } });
    sendRequest(io, 3, 'ambercast_job_cancel', { jobId: job.jobId });
    assertRecordResponse((await response(io, 3)).result, { tool: 'run', status: 'completed', statusMessage: 'completed', progress: 0 });
    io.stdin.end();
    expect(await running).toBe(0);
  });

  it('keeps a failed terminal record unchanged on cancel (TEST-C3)', async () => {
    serverFake.useReal = true;
    let rejectRun!: (error: Error) => void;
    vi.mocked(runRunCommand).mockImplementationOnce(() => new Promise<RunCommandOutput>((_resolve, reject) => {
      rejectRun = reject;
      pendingReleases.push(() => reject(new Error('cleanup')));
    }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    const job = assertRecordResponse((await responseSoon(io, 1)).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
    rejectRun(new Error('runtime failed'));
    sendRequest(io, 4, 'ambercast_job_status', { jobId: job.jobId, waitMs: 1000 });
    await response(io, 4);
    sendRequest(io, 2, 'ambercast_job_cancel', { jobId: job.jobId });
    assertRecordResponse((await response(io, 2)).result, { tool: 'run', status: 'failed', statusMessage: 'failed', progress: 0 });
    sendRequest(io, 3, 'ambercast_job_cancel', { jobId: job.jobId });
    expect((await response(io, 3)).result).toEqual((await response(io, 2)).result);
    io.stdin.end();
    expect(await running).toBe(0);
  });

  it('retains terminal jobs until TTL and never prunes a working job (TEST-C2)', async () => {
    serverFake.useReal = true;
    let releaseTerminal!: (value: RunCommandOutput) => void;
    let releaseWorking!: (value: RunCommandOutput) => void;
    vi.mocked(runRunCommand)
      .mockImplementationOnce(() => new Promise<RunCommandOutput>((resolve) => { releaseTerminal = trackRelease(resolve); }))
      .mockImplementationOnce(() => new Promise<RunCommandOutput>((resolve) => { releaseWorking = trackRelease(resolve); }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    vi.useFakeTimers();
    try {
      sendRequest(io, 1, 'ambercast_run');
      await vi.advanceTimersByTimeAsync(1);
      const terminal = assertRecordResponse(responseNow(io, 1).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
      const terminalId = terminal.jobId;
      releaseTerminal({ exitCode: 0, envelope: { errors: [] } } as unknown as RunCommandOutput);
      await vi.advanceTimersByTimeAsync(0);
      sendRequest(io, 2, 'ambercast_run');
      await vi.advanceTimersByTimeAsync(1);
      const working = assertRecordResponse(responseNow(io, 2).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
      await vi.advanceTimersByTimeAsync(1_799_997);
      sendRequest(io, 3, 'ambercast_job_status', { jobId: terminalId });
      await vi.advanceTimersByTimeAsync(0);
      expect(responseNow(io, 3).result).toMatchObject({ _meta: { job: { jobId: terminalId, status: 'completed' } } });
      await vi.advanceTimersByTimeAsync(2);
      sendRequest(io, 4, 'ambercast_job_status', { jobId: terminalId });
      sendRequest(io, 5, 'ambercast_job_status', { jobId: working.jobId });
      await vi.advanceTimersByTimeAsync(0);
      expect(responseNow(io, 4).result).toMatchObject({ isError: true, content: [{ type: 'text', text: `JOB_NOT_FOUND: ${terminalId}` }] });
      assertRecordResponse(responseNow(io, 5).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
    } finally {
      releaseTerminal?.({ exitCode: 0, envelope: { errors: [] } } as unknown as RunCommandOutput);
      releaseWorking?.({ exitCode: 0, envelope: { errors: [] } } as unknown as RunCommandOutput);
      vi.useRealTimers();
      io.stdin.end();
      await running;
    }
  });

  it('counts runtime events without a progress token and collapses terminal statusMessage (TEST-C1)', async () => {
    serverFake.useReal = true;
    let releaseRun!: (value: RunCommandOutput) => void;
    let emitEvent!: (event: unknown) => void;
    vi.mocked(runRunCommand).mockImplementationOnce((input) => {
      emitEvent = (event) => { void input.events?.emit(event as Parameters<NonNullable<typeof input.events>['emit']>[0]); };
      return new Promise<RunCommandOutput>((resolve) => { releaseRun = trackRelease(resolve); });
    });
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    const job = assertRecordResponse((await responseSoon(io, 1)).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
    emitEvent({ type: 'step-start', stepId: 'step-1' });
    sendRequest(io, 2, 'ambercast_job_status', { jobId: job.jobId });
    expect(((await response(io, 2)).result as Record<string, unknown>).structuredContent).toMatchObject({
      progress: 1, statusMessage: 'run: step step-1 started',
    });
    emitEvent({ type: 'step-result', stepId: 'step-1', via: 'grounding' });
    sendRequest(io, 3, 'ambercast_job_status', { jobId: job.jobId });
    expect(((await response(io, 3)).result as Record<string, unknown>).structuredContent).toMatchObject({
      progress: 2, statusMessage: 'run: step step-1 started',
    });
    releaseRun({ exitCode: 0, envelope: { errors: [] } } as unknown as RunCommandOutput);
    sendRequest(io, 5, 'ambercast_job_status', { jobId: job.jobId, waitMs: 1000 });
    await response(io, 5);
    sendRequest(io, 4, 'ambercast_job_cancel', { jobId: job.jobId });
    assertRecordResponse((await response(io, 4)).result, { tool: 'run', status: 'completed', statusMessage: 'completed', progress: 2 });
    io.stdin.end();
    expect(await running).toBe(0);
  });

  it('does not queue job listing or missing-job cancellation behind a pending write (TEST-C6)', async () => {
    serverFake.useReal = true;
    let releaseRun!: (value: RunCommandOutput) => void;
    vi.mocked(runRunCommand).mockImplementationOnce(() => new Promise<RunCommandOutput>((resolve) => { releaseRun = trackRelease(resolve); }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    const job = assertRecordResponse((await responseSoon(io, 1)).result, { tool: 'run', status: 'working', statusMessage: 'running', progress: 0 });
    sendRequest(io, 2, 'ambercast_job_status');
    sendRequest(io, 3, 'ambercast_job_cancel', { jobId: 'missing-job' });
    try {
      expect((await responseSoon(io, 2)).result).toMatchObject({ isError: false });
      expect((await responseSoon(io, 3)).result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'JOB_NOT_FOUND: missing-job' }] });
      expect(runRunCommand).toHaveBeenCalledTimes(1);
      expect(job.status).toBe('working');
    } finally {
      releaseRun({ exitCode: 0, envelope: { errors: [] } } as unknown as RunCommandOutput);
      io.stdin.end();
      await running;
    }
  });

  it('aborts the running job and skips queued work during shutdown (TEST-C4)', async () => {
    serverFake.useReal = true;
    let aborted = false;
    vi.mocked(runRunCommand).mockImplementationOnce(({ signal }) => new Promise<RunCommandOutput>((resolve) => {
      signal?.addEventListener('abort', () => {
        aborted = true;
        resolve({ exitCode: 4, envelope: { errors: [{ scope: 'run', code: 'INTERRUPTED' }] } } as unknown as RunCommandOutput);
      }, { once: true });
    }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    await response(io, 1);
    sendRequest(io, 2, 'ambercast_run');
    await response(io, 2);
    process.emit('SIGTERM');
    expect(await running).toBe(0);
    expect(aborted).toBe(true);
    expect(runRunCommand).toHaveBeenCalledTimes(1);
  });

  it('sends an interrupted heal apply response before leaving elicitation drain (TEST-A1)', async () => {
    serverFake.useReal = true;
    const interrupted = {
      exitCode: 4,
      envelope: { results: [{ id: 'sample.test.md', application: 'interrupted' }], errors: [{ scope: 'heal', code: 'INTERRUPTED' }] },
    } as unknown as HealCommandOutput;
    const settle = vi.fn(async (confirm: 'authorized' | 'declined' | 'interrupted') => {
      expect(confirm).toBe('interrupted');
      return interrupted;
    });
    vi.mocked(prepareHeal).mockResolvedValueOnce({
      hasCommits: true,
      cases: [{ caseId: 'case-1', file: 'sample.test.md', healingSummary: 'repair' }],
      preview: () => healOutput(),
      settle,
    });
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1000, method: 'initialize', params: {
      protocolVersion: '2025-03-26', capabilities: { elicitation: { form: {} } }, clientInfo: { name: 'job-test', version: '1' },
    } })}\n`);
    await response(io, 1000);
    io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    sendRequest(io, 1, 'ambercast_heal', { dryRun: true });
    const preview = (await response(io, 1)).result as Record<string, unknown>;
    const token = (preview._meta as Record<string, unknown>).applyToken;
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    sendRequest(io, 2, 'ambercast_heal', { dryRun: false, applyToken: token });
    await vi.waitFor(() => expect(io.output()).toContain('"method":"elicitation/create"'));
    const started = Date.now();
    process.emit('SIGTERM');
    expect(await running).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    const applyResponses = io.output().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((message) => message.id === 2);
    expect(applyResponses).toHaveLength(1);
    expect((applyResponses[0]!.result as Record<string, unknown>).structuredContent).toEqual(interrupted.envelope);
    expect(settle).toHaveBeenCalledExactlyOnceWith('interrupted');
  });

  it('sends an interrupted heal apply response before leaving write FIFO drain (TEST-A1)', async () => {
    serverFake.useReal = true;
    abortAfterOneMacrotask();
    const interrupted = {
      exitCode: 4,
      envelope: { results: [{ id: 'sample.test.md', application: 'interrupted' }], errors: [{ scope: 'heal', code: 'INTERRUPTED' }] },
    } as unknown as HealCommandOutput;
    const settle = vi.fn(async (confirm: 'authorized' | 'declined' | 'interrupted') => {
      expect(confirm).toBe('interrupted');
      return interrupted;
    });
    vi.mocked(prepareHeal).mockResolvedValueOnce({
      hasCommits: true,
      cases: [{ caseId: 'case-1', file: 'sample.test.md', healingSummary: 'repair' }],
      preview: () => healOutput(),
      settle,
    });
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_heal', { dryRun: true });
    const preview = (await response(io, 1)).result as Record<string, unknown>;
    const token = (preview._meta as Record<string, unknown>).applyToken;
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    sendRequest(io, 2, 'ambercast_run');
    await vi.waitFor(() => expect(runRunCommand).toHaveBeenCalledTimes(1));
    sendRequest(io, 3, 'ambercast_heal', { dryRun: false, applyToken: token });
    await vi.waitFor(() => expect(io.errors()).toContain('heal apply authorized'));
    expect(settle).not.toHaveBeenCalled();
    expect(io.output()).not.toMatch(/"id":3[,}]/);
    const started = Date.now();
    process.emit('SIGTERM');
    expect(await running).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    const applyResponses = io.output().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((message) => message.id === 3);
    expect(applyResponses).toHaveLength(1);
    expect((applyResponses[0]!.result as Record<string, unknown>).structuredContent).toEqual(interrupted.envelope);
    expect(settle).toHaveBeenCalledExactlyOnceWith('interrupted');
    assertInterruptedRun(responseNow(io, 2).result);
  });

  it('waits through a delayed runtime abort and sends its synchronous run response (TEST-A2)', async () => {
    serverFake.useReal = true;
    abortAfterOneMacrotask();
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    await vi.waitFor(() => expect(runRunCommand).toHaveBeenCalledTimes(1));
    process.emit('SIGTERM');
    expect(await running).toBe(0);
    assertInterruptedRun(responseNow(io, 1).result);
  });

  it('sends the active interrupted run and a queued shutdown record (TEST-A3)', async () => {
    serverFake.useReal = true;
    abortAfterOneMacrotask();
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    await vi.waitFor(() => expect(runRunCommand).toHaveBeenCalledTimes(1));
    sendRequest(io, 2, 'ambercast_run');
    expect(runRunCommand).toHaveBeenCalledTimes(1);
    process.emit('SIGTERM');
    expect(await running).toBe(0);
    assertInterruptedRun(responseNow(io, 1).result);
    assertRecordResponse(responseNow(io, 2).result, {
      tool: 'run', status: 'cancelled', statusMessage: 'server shutting down', progress: 0,
    });
    expect(runRunCommand).toHaveBeenCalledTimes(1);
  });

  it('removes a valid client-cancelled request before the runtime abort settles (TEST-A5)', async () => {
    serverFake.useReal = true;
    abortAfterOneMacrotask();
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    await vi.waitFor(() => expect(runRunCommand).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    let returned: number | undefined;
    void running.then((code) => { returned = code; });
    try {
      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, reason: 'client cancelled' } })}\n`);
      await vi.advanceTimersByTimeAsync(0);
      sendRequest(io, 2, 'ambercast_run');
      await vi.advanceTimersByTimeAsync(0);
      process.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(51);
      expect(returned).toBe(0);
      expect(io.output().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>).filter((message) => message.id === 1)).toEqual([]);
      assertRecordResponse(responseNow(io, 2).result, {
        tool: 'run', status: 'cancelled', statusMessage: 'server shutting down', progress: 0,
      });
    } finally {
      await vi.advanceTimersByTimeAsync(10_001);
      vi.useRealTimers();
      await running;
    }
  });

  it('ignores cancellation with requestId zero and sends that request before exit (TEST-A5)', async () => {
    serverFake.useReal = true;
    abortAfterOneMacrotask();
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    await initialize(io);
    sendRequest(io, 0, 'ambercast_run');
    await vi.waitFor(() => expect(runRunCommand).toHaveBeenCalledTimes(1));
    io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 0 } })}\n`);
    process.emit('SIGTERM');
    expect(await running).toBe(0);
    assertInterruptedRun(responseNow(io, 0).result);
  });

  it('retains one response for two requests sharing an id after one cancellation (TEST-A5)', async () => {
    serverFake.useReal = true;
    abortAfterOneMacrotask();
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    await vi.waitFor(() => expect(runRunCommand).toHaveBeenCalledTimes(1));
    sendRequest(io, 1, 'ambercast_run');
    io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })}\n`);
    process.emit('SIGTERM');
    expect(await running).toBe(0);
    const replies = io.output().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((message) => message.id === 1);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toHaveProperty('result');
  });

  it('keeps a request forwarded in the same synchronous call as SIGTERM in flight (TEST-A6)', async () => {
    serverFake.useReal = true;
    abortAfterOneMacrotask();
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    await initialize(io);
    const sendAndDrain = (): void => {
      sendRequest(io, 1, 'ambercast_run');
      process.emit('SIGTERM');
    };
    sendAndDrain();
    expect(await running).toBe(0);
    expect(responseNow(io, 1)).toHaveProperty('result');
  });

  it('does not retain invalid or non-request lines in the shutdown ledger (TEST-A6)', async () => {
    serverFake.useReal = true;
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_unknown');
    sendRequest(io, 2, 'ambercast_run', { bogus: 1 });
    const unknown = await response(io, 1);
    const invalidArguments = await response(io, 2);
    expect(unknown).toMatchObject({ result: { isError: true } });
    expect(invalidArguments).toMatchObject({ result: { isError: true } });
    expect(unknown).not.toHaveProperty('error');
    expect(invalidArguments).not.toHaveProperty('error');
    const started = Date.now();
    process.emit('SIGTERM');
    expect(await running).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(runRunCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['broken JSON', '{broken json\n', undefined],
    ['missing jsonrpc', `${JSON.stringify({ id: 3, method: 'tools/call', params: { name: 'ambercast_run', arguments: {} } })}\n`, 3],
    ['fractional id', `${JSON.stringify({ jsonrpc: '2.0', id: 1.5, method: 'tools/call', params: { name: 'ambercast_run', arguments: {} } })}\n`, 1.5],
  ])('does not count %s as a request during drain (TEST-A6)', async (_label, line, invalidId) => {
    serverFake.useReal = true;
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    await initialize(io);
    io.stdin.write(line);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const started = Date.now();
    process.emit('SIGTERM');
    expect(await running).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    const replies = io.output().split('\n').filter(Boolean).map((entry) => JSON.parse(entry) as Record<string, unknown>);
    expect(replies.filter((message) => message.id === invalidId)).toEqual([]);
    expect(runRunCommand).not.toHaveBeenCalled();
  });

  it('leaves the ledger after invoking a lower send whose write never completes (TEST-A6)', async () => {
    serverFake.useReal = true;
    const writes: string[] = [];
    let hold = false;
    const pending = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) {
      writes.push(String(chunk));
      if (!hold) callback();
    } });
    const io = { ...streams(), stdout: pending as unknown as PassThrough, output: () => writes.join('') };
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    await initialize(io);
    hold = true;
    sendRequest(io, 1, 'ambercast_unknown');
    await vi.waitFor(() => expect(writes.some((line) => line.includes('"id":1'))).toBe(true));
    process.emit('SIGTERM');
    expect(await running).toBe(0);
    const atClose = writes.length;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writes).toHaveLength(atClose);
    expect((responseNow(io, 1).result as Record<string, unknown>).isError).toBe(true);
  });

  it('sends the interrupted terminal job_status response before drain returns (TEST-A7)', async () => {
    serverFake.useReal = true;
    abortAfterOneMacrotask();
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    const job = assertRecordResponse((await responseSoon(io, 1)).result, {
      tool: 'run', status: 'working', statusMessage: 'running', progress: 0,
    });
    sendRequest(io, 2, 'ambercast_job_status', { jobId: job.jobId, waitMs: 45_000 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(io.output()).not.toMatch(/"id":2[,}]/);
    process.emit('SIGTERM');
    expect(await running).toBe(0);
    const result = responseNow(io, 2).result as Record<string, unknown>;
    assertInterruptedRun(result);
    expect(result).toMatchObject({ _meta: { job: { jobId: job.jobId, status: 'cancelled' } } });
  });

  it('sends an interrupted run response before EOF-triggered drain returns (TEST-A9)', async () => {
    serverFake.useReal = true;
    abortAfterOneMacrotask();
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    await initialize(io);
    sendRequest(io, 1, 'ambercast_run');
    await vi.waitFor(() => expect(runRunCommand).toHaveBeenCalledTimes(1));
    io.stdin.end();
    expect(await running).toBe(0);
    assertInterruptedRun(responseNow(io, 1).result);
  });
  it('waits for an in-flight heal apply settlement before shutdown completes (TEST-B9)', async () => {
    const session = await proposalSession();
    let release!: (output: HealCommandOutput) => void;
    const blocked = new Promise<HealCommandOutput>((resolve) => { release = resolve; });
    const { settle } = queuePreparation(vi.fn(async () => blocked));
    const token = await issuedToken(session.deps);
    expect(await session.deps.beginHealApply!(token)).toMatchObject({ proceed: true });
    const pending = session.deps.settleHealApply!(token, 'authorized');
    await vi.waitFor(() => expect(settle).toHaveBeenCalledTimes(1));
    let closed = false;
    const closing = session.close().then(() => { closed = true; });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
    } finally {
      release(healOutput());
      await pending;
      await closing;
    }
  });
  it('aborts an active call on SIGTERM and returns its INTERRUPTED envelope with exit 0 (TEST-B9)', async () => {
    vi.mocked(runRunCommand).mockImplementationOnce(({ signal }) => new Promise<RunCommandOutput>((resolve) => {
      signal?.addEventListener('abort', () => resolve({
        exitCode: 4,
        envelope: {
          schemaVersion: '3.6', command: 'run', startedAt: '2026-08-09T00:00:00Z', durationMs: 0,
          summary: { total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 },
          errors: [{ scope: 'run', kind: 'environment', code: 'INTERRUPTED', message: 'Run interrupted.' }],
          results: [], reportPersistence: 'not-attempted',
        },
      } as unknown as RunCommandOutput), { once: true });
    }));
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io }).then((code) => ({ code }), (error: unknown) => ({ error }));
    await vi.waitFor(() => expect(serverFake.connected).toHaveBeenCalled());
    io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })}\n`);
    io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ambercast_run', arguments: {} } })}\n`);
    await vi.waitFor(() => expect(serverFake.called).toHaveBeenCalledTimes(1));
    process.emit('SIGTERM');
    expect(await running).toEqual({ code: 0 });
    expect(io.output()).toContain('INTERRUPTED');
  });

  it('returns exit 3 when an active call ignores abort beyond ten seconds (TEST-B9)', async () => {
    vi.mocked(runRunCommand).mockImplementationOnce(() => new Promise<RunCommandOutput>(() => {}));
    vi.useFakeTimers();
    try {
      const io = streams();
      const directory = await fixtureDirectory();
      const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io }).then((code) => ({ code }), (error: unknown) => ({ error }));
      await vi.waitFor(() => expect(serverFake.connected).toHaveBeenCalled());
      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ambercast_run', arguments: {} } })}\n`);
      await vi.waitFor(() => expect(serverFake.called).toHaveBeenCalledTimes(1));
      process.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await running).toEqual({ code: 3 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps draining after a repeated SIGTERM until the active call settles (TEST-B9)', async () => {
    let settleCall: ((value: RunCommandOutput) => void) | undefined;
    vi.mocked(runRunCommand).mockImplementationOnce(() => new Promise<RunCommandOutput>((resolve) => {
      settleCall = resolve;
    }));
    const io = streams();
    const directory = await fixtureDirectory();
    const initialListeners = process.listenerCount('SIGTERM');
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io });
    await vi.waitFor(() => expect(serverFake.connected).toHaveBeenCalled());
    io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ambercast_run', arguments: {} } })}\n`);
    await vi.waitFor(() => expect(serverFake.called).toHaveBeenCalledTimes(1));

    process.emit('SIGTERM');
    process.emit('SIGTERM');
    expect(process.listenerCount('SIGTERM')).toBe(initialListeners + 1);
    settleCall?.({ exitCode: 0, envelope: { schemaVersion: '3.6', command: 'run', startedAt: '2026-08-09T00:00:00Z', durationMs: 0, summary: { total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 }, errors: [], results: [], reportPersistence: 'not-attempted' } } as unknown as RunCommandOutput);
    expect(await running).toBe(0);
    expect(process.listenerCount('SIGTERM')).toBe(initialListeners);
  });

  it('rejects a new call during drain before it reaches the tool handler and logs its count (TEST-B9)', async () => {
    const io = streams();
    const directory = await fixtureDirectory();
    const running = runMcpCommand({ dir: directory, syncWaitMs: 45_000, ...io }).then((code) => ({ code }), (error: unknown) => ({ error }));
    await vi.waitFor(() => expect(serverFake.connected).toHaveBeenCalled());
    process.emit('SIGTERM');
    io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ambercast_run', arguments: {} } })}\n`);
    expect(await running).toEqual({ code: 0 });
    expect(serverFake.called).not.toHaveBeenCalled();
    expect(io.errors().trim().split('\n')).toEqual([
      `ambercast mcp: serving ${directory}`,
      expect.stringMatching(/1.*reject|reject.*1/i),
    ]);
  });
  it('rejects a missing --dir with the resolved path and exit 2 (TEST-B1)', async () => {
    const directory = await fixtureDirectory();
    const missing = join(directory, 'missing');
    const io = streams();
    io.stdin.end();

    const exitCode = await runMcpCommand({ dir: relative(process.cwd(), missing), syncWaitMs: 45_000, ...io });

    expect(exitCode).toBe(2);
    expect(io.errors()).toBe(`ambercast mcp: --dir ${missing} is not a directory.\n`);
    expect(io.output()).toBe('');
  });

  it('rejects a file supplied as --dir with exit 2 (TEST-B1)', async () => {
    const directory = await fixtureDirectory();
    const file = join(directory, 'not-a-directory');
    await writeFile(file, 'fixture');
    const io = streams();
    io.stdin.end();

    const exitCode = await runMcpCommand({ dir: file, syncWaitMs: 45_000, ...io });

    expect(exitCode).toBe(2);
    expect(io.errors()).toBe(`ambercast mcp: --dir ${file} is not a directory.\n`);
    expect(io.output()).toBe('');
  });

  it('starts without a config and accepts the smallest positive sync wait (TEST-B5, TEST-B10)', async () => {
    const directory = await fixtureDirectory();
    const io = streams();
    io.stdin.end();

    const exitCode = await runMcpCommand({ dir: directory, syncWaitMs: 1, ...io });

    expect(exitCode).toBe(0);
    expect(io.errors()).toBe(`ambercast mcp: serving ${directory}\n`);
    expect(io.output()).toBe('');
  });

  it.each(['no commits', 'exception', 'abort', 'abort during preparation'])('returns the reservation before issue on %s at R−1 (E3)', async (reason) => {
    const session = await proposalSession();
    try {
      for (let index = 0; index < 62; index++) {
        queuePreparation();
        expect(await session.deps.applyHeal!(await issuedToken(session.deps), 'declined')).toMatchObject({ kind: 'report' });
      }
      const { settle } = queuePreparation();
      const old = await issuedToken(session.deps);
      const controller = new AbortController();
      const preview = () => session.deps.healPreview({}, noProgress, controller.signal);
      if (reason === 'exception') {
        vi.mocked(prepareHeal).mockRejectedValueOnce(new Error('prepare failed'));
        await expect(preview()).rejects.toThrow('prepare failed');
      } else if (reason === 'abort during preparation') {
        let release!: (value: HealPreparation) => void;
        const gate = new Promise<HealPreparation>((resolve) => { release = resolve; });
        const preparation = { hasCommits: true, cases: [], preview: healOutput, settle: vi.fn(async () => healOutput()) };
        const calls = vi.mocked(prepareHeal).mock.calls.length;
        vi.mocked(prepareHeal).mockReturnValueOnce(gate);
        const pending = preview();
        try {
          await vi.waitFor(() => expect(prepareHeal).toHaveBeenCalledTimes(calls + 1));
          controller.abort();
        } finally {
          release(preparation);
        }
        expect(await pending).not.toHaveProperty('applyToken');
        expect(preparation.settle).not.toHaveBeenCalled();
      } else {
        if (reason === 'abort') {
          queuePreparation();
          controller.abort();
        } else {
          vi.mocked(prepareHeal).mockResolvedValueOnce({
            hasCommits: false, cases: [], preview: healOutput, settle: vi.fn(async () => healOutput()),
          });
        }
        expect(await preview()).not.toHaveProperty('applyToken');
      }
      expect(await session.deps.applyHeal!(old, 'declined')).toMatchObject({ kind: 'report' });
      expect(settle).toHaveBeenCalledOnce();
      queuePreparation();
      await issuedToken(session.deps);
    } finally {
      await session.close();
    }
  });

  it('counts a pending preparation against the live cap while duplicates join an existing apply (D1, D7)', async () => {
    const session = await proposalSession();
    let release!: (value: HealPreparation) => void;
    const gate = new Promise<HealPreparation>((resolve) => { release = resolve; });
    const preparation = { hasCommits: true, cases: [], preview: healOutput, settle: vi.fn(async () => healOutput()) };
    let pending: ReturnType<McpServerDeps['healPreview']> | undefined;
    try {
      const tokens: string[] = [];
      for (let index = 0; index < 7; index++) {
        queuePreparation();
        const token = await issuedToken(session.deps);
        expect((await session.deps.beginHealApply!(token)).proceed).toBe(true);
        tokens.push(token);
      }
      const calls = vi.mocked(prepareHeal).mock.calls.length;
      vi.mocked(prepareHeal).mockReturnValueOnce(gate);
      pending = session.deps.healPreview({}, noProgress);
      await vi.waitFor(() => expect(prepareHeal).toHaveBeenCalledTimes(calls + 1));
      // A broken admission path must fail with an assertion, without joining the gate.
      vi.mocked(prepareHeal).mockResolvedValueOnce({ ...preparation, hasCommits: false });
      expect(await session.deps.healPreview({}, noProgress)).toMatchObject({
        kind: 'error', code: 'HEAL_PROPOSAL_CAPACITY',
      });
      expect(prepareHeal).toHaveBeenCalledTimes(calls + 1);
      const token = tokens[0]!;
      const returned = vi.fn();
      const duplicate = session.deps.beginHealApply!(token).then((outcome) => {
        returned(outcome);
        return outcome;
      });
      const report = await session.deps.settleHealApply!(token, 'authorized');
      expect(report).toMatchObject({ kind: 'report' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(returned).not.toHaveBeenCalled();
      await session.deps.finalizeHealApply!(token);
      expect(await duplicate).toEqual({ proceed: false, outcome: report });
    } finally {
      release(preparation);
      try {
        if (pending) expect(await pending).toHaveProperty('applyToken');
      } finally {
        await session.close();
      }
    }
  });

  it('preserves all 64 outcomes through real tool calls and recovers after expiry (E4)', async () => {
    serverFake.useReal = true;
    clockFake.elapsed = 0;
    const io = streams();
    const running = runMcpCommand({ dir: await fixtureDirectory(), syncWaitMs: 45_000, ...io });
    let id = 0;
    async function call(name: string, args: Record<string, unknown> = {}) {
      const requestId = ++id;
      sendRequest(io, requestId, name, args);
      return (await response(io, requestId)).result as {
        isError?: boolean; content: unknown; structuredContent?: unknown;
        _meta: { job?: JobRecord; applyToken?: string };
      };
    }
    try {
      await initialize(io);
      const results = [];
      for (let index = 0; index < 64; index++) {
        const { settle } = queuePreparation();
        const token = (await call('ambercast_heal', { dryRun: true }))._meta.applyToken;
        expect(token).toMatch(/^[0-9a-f]{32}$/);
        const result = await call('ambercast_heal', { dryRun: false, applyToken: token });
        expect(settle).toHaveBeenCalledOnce();
        results.push({ token, result, settle });
      }
      const next = queuePreparation();
      const before = vi.mocked(prepareHeal).mock.calls.length;
      const refused = await call('ambercast_heal', { dryRun: true });
      expect(refused).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'HEAL_PROPOSAL_CAPACITY: too many heal proposals are retained; answer pending confirmations, or retry after up to 10 minutes' }],
        _meta: { job: { jobId: expect.any(String), status: 'completed' } },
      });
      expect(refused).not.toHaveProperty('structuredContent');
      expect(refused._meta).not.toHaveProperty('applyToken');
      expect(await call('ambercast_job_status', { jobId: refused._meta.job!.jobId })).toEqual(refused);
      expect(prepareHeal).toHaveBeenCalledTimes(before);
      expect(next.settle).not.toHaveBeenCalled();
      expect(io.errors()).not.toContain('crashed unexpectedly');
      clockFake.elapsed = 600_000;
      for (const { token, result, settle } of results) {
        expect(await call('ambercast_heal', { dryRun: false, applyToken: token })).toEqual(result);
        expect(settle).toHaveBeenCalledOnce();
      }
      clockFake.elapsed = 600_001;
      expect((await call('ambercast_heal', { dryRun: true }))._meta.applyToken).toMatch(/^[0-9a-f]{32}$/);
      expect(prepareHeal).toHaveBeenCalledTimes(before + 1);
    } finally {
      io.stdin.end();
      expect(await running).toBe(0);
    }
  }, 30_000);

  it.each([
    { age: 1_200_001, diagnostic: 'expired' },
    { age: 1_200_002, diagnostic: 'unknown-token' },
  ])('returns a cached undelivered token as $diagnostic on first status delivery (E6)', async ({ age, diagnostic }) => {
    serverFake.useReal = true;
    clockFake.elapsed = 0;
    const io = streams();
    const running = runMcpCommand({ dir: await fixtureDirectory(), syncWaitMs: 1, ...io });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const settle = vi.fn(async () => healOutput());
    vi.mocked(prepareHeal).mockImplementationOnce(async () => {
      await gate;
      return { hasCommits: true, cases: [], preview: healOutput, settle };
    });
    try {
      await initialize(io);
      sendRequest(io, 1, 'ambercast_heal', { dryRun: true });
      const handle = (await response(io, 1)).result as { structuredContent: JobRecord };
      expect(handle.structuredContent.status).toBe('working');
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      sendRequest(io, 2, 'ambercast_job_status');
      expect((await response(io, 2)).result).toMatchObject({
        structuredContent: { jobs: [expect.objectContaining({ jobId: handle.structuredContent.jobId, status: 'completed' })] },
      });
      clockFake.elapsed = 600_001;
      const unrelated = 'unrelated';
      expectTokenError(await serverFake.deps!.applyHeal!(unrelated, 'authorized'), 'unknown-token');
      clockFake.elapsed = age;
      sendRequest(io, 3, 'ambercast_job_status', { jobId: handle.structuredContent.jobId });
      const fetched = (await response(io, 3)).result as { _meta: { applyToken?: string } };
      expect(fetched._meta.applyToken).toMatch(/^[0-9a-f]{32}$/);
      sendRequest(io, 4, 'ambercast_heal', { dryRun: false, applyToken: fetched._meta.applyToken });
      expect((await response(io, 4)).result).toMatchObject({
        isError: true, content: [{ type: 'text', text: `HEAL_APPLY_TOKEN_INVALID: ${diagnostic}` }],
      });
      expect(settle).not.toHaveBeenCalled();
    } finally {
      release();
      io.stdin.end();
      expect(await running).toBe(0);
    }
  });

  it('refuses at eight live tokens with both unanswered and queued applies (E4)', async () => {
    serverFake.useReal = true;
    const io = streams();
    const running = runMcpCommand({ dir: await fixtureDirectory(), syncWaitMs: 45_000, ...io });
    const block = vi.fn(async () => new Promise<RunCommandOutput>(trackRelease));
    vi.mocked(runRunCommand).mockImplementationOnce(block);
    const messages = () => io.output().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    const elicitations = () => messages().filter((message) => message.method === 'elicitation/create');
    const answer = (index: number, authorized: boolean) => {
      const result = authorized ? { action: 'accept', content: { confirm: true } } : { action: 'decline' };
      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: elicitations()[index]!.id, result })}\n`);
    };
    try {
      await initialize(io, { elicitation: { form: {} } });
      const preparations = [];
      for (let index = 0; index < 8; index++) {
        preparations.push(queuePreparation());
        sendRequest(io, index + 1, 'ambercast_heal', { dryRun: true });
        const preview = (await response(io, index + 1)).result as { _meta: { applyToken: string } };
        expect(preview._meta.applyToken).toMatch(/^[0-9a-f]{32}$/);
        sendRequest(io, index + 11, 'ambercast_heal', { dryRun: false, applyToken: preview._meta.applyToken });
        await vi.waitFor(() => expect(elicitations()).toHaveLength(index + 1));
      }
      sendRequest(io, 21, 'ambercast_run');
      await vi.waitFor(() => expect(block).toHaveBeenCalledOnce());
      const next = queuePreparation();
      sendRequest(io, 22, 'ambercast_heal', { dryRun: true });
      sendRequest(io, 23, 'ambercast_job_status');
      expect((await response(io, 23)).result).toMatchObject({
        structuredContent: { jobs: expect.arrayContaining([expect.objectContaining({ tool: 'heal', status: 'working' })]) },
      });
      answer(0, true);
      await vi.waitFor(() => expect(io.errors()).toContain('heal apply authorized'));
      expect(preparations[0]!.settle).not.toHaveBeenCalled();
      pendingReleases.splice(0).forEach((release) => release());
      const refused = (await response(io, 22)).result as { _meta: { job: JobRecord } };
      expect(refused).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'HEAL_PROPOSAL_CAPACITY: too many heal proposals are retained; answer pending confirmations, or retry after up to 10 minutes' }],
        _meta: { job: { status: 'completed' } },
      });
      expect(refused).not.toHaveProperty('structuredContent');
      expect(refused._meta).not.toHaveProperty('applyToken');
      sendRequest(io, 24, 'ambercast_job_status', { jobId: refused._meta.job.jobId });
      expect((await response(io, 24)).result).toEqual(refused);
      expect(prepareHeal).toHaveBeenCalledTimes(8);
      expect(next.settle).not.toHaveBeenCalled();
      expect(io.errors()).not.toContain('crashed unexpectedly');
      await response(io, 11);
      expect(preparations[0]!.settle).toHaveBeenCalledExactlyOnceWith('authorized');
      sendRequest(io, 25, 'ambercast_heal', { dryRun: true });
      expect((await response(io, 25)).result).toMatchObject({ _meta: { applyToken: expect.stringMatching(/^[0-9a-f]{32}$/) } });
      for (let index = 1; index < 8; index++) {
        expect(preparations[index]!.settle).not.toHaveBeenCalled();
        answer(index, false);
        await response(io, index + 11);
        expect(preparations[index]!.settle).toHaveBeenCalledExactlyOnceWith('declined');
      }
    } finally {
      pendingReleases.splice(0).forEach((release) => release());
      io.stdin.end();
      expect(await running).toBe(0);
    }
  });

  it('refuses preview at 63 retained outcomes plus one pending token (D7)', async () => {
    const session = await proposalSession();
    try {
      for (let index = 0; index < 63; index++) {
        queuePreparation();
        const token = await issuedToken(session.deps);
        expect(await session.deps.applyHeal!(token, 'declined')).toMatchObject({ kind: 'report' });
      }
      const { settle } = queuePreparation();
      const pending = await issuedToken(session.deps);
      queuePreparation();
      const prepareCount = vi.mocked(prepareHeal).mock.calls.length;
      await expect(session.deps.healPreview({}, noProgress)).resolves.toEqual({
        kind: 'error', code: 'HEAL_PROPOSAL_CAPACITY',
        message: 'too many heal proposals are retained; answer pending confirmations, or retry after up to 10 minutes',
      });
      expect(prepareHeal).toHaveBeenCalledTimes(prepareCount);
      expect(await session.deps.applyHeal!(pending, 'authorized')).toMatchObject({ kind: 'report' });
      expect(settle).toHaveBeenCalledExactlyOnceWith('authorized');
    } finally {
      await session.close();
    }
  });

  it('issues a 32-character lowercase hex token whenever preparation has commits (TEST-D1)', async () => {
    clockFake.elapsed = 100;
    const session = await proposalSession();
    try {
      queuePreparation();
      const token = await issuedToken(session.deps);
      expect(token).toMatch(/^[0-9a-f]{32}$/);
      vi.mocked(prepareHeal).mockResolvedValueOnce({
        hasCommits: false, cases: [], preview: () => healOutput(),
        settle: vi.fn(async () => healOutput()),
      });
      const unchanged = await session.deps.healPreview({}, noProgress);
      expect('applyToken' in unchanged ? unchanged.applyToken : undefined).toBeUndefined();
      queuePreparation(vi.fn(async () => healOutput()), healOutput(2, [{ code: 'PREVIEW_FAILED' }]));
      const failed = await session.deps.healPreview({}, noProgress);
      const failedToken = 'applyToken' in failed ? failed.applyToken : undefined;
      expect(failedToken).toMatch(/^[0-9a-f]{32}$/);
      vi.mocked(prepareHeal).mockResolvedValueOnce({
        hasCommits: true, cases: [],
        preview: () => { throw new Error('preview rendering crashed'); },
        settle: vi.fn(async () => healOutput()),
      });
      await expect(session.deps.healPreview({}, noProgress)).rejects.toThrow('preview rendering crashed');
      vi.mocked(prepareHeal).mockRejectedValueOnce(new Error('preview crashed'));
      await expect(session.deps.healPreview({}, noProgress)).rejects.toThrow('preview crashed');
      expectTokenError(await session.deps.applyHeal!(token, 'declined'), 'superseded');
      expect(await session.deps.applyHeal!(failedToken!, 'declined')).toMatchObject({ kind: 'report' });
    } finally {
      await session.close();
    }
  });

  it('supersedes older pending tokens at issuance even if their delivery TTL later elapses (TEST-D1, TEST-D4)', async () => {
    clockFake.elapsed = 1_000;
    const session = await proposalSession();
    try {
      const first = queuePreparation();
      const oldToken = await issuedToken(session.deps);
      session.deps.markHealDelivered!(oldToken);
      queuePreparation();
      const newToken = await issuedToken(session.deps);
      expect(newToken).not.toBe(oldToken);
      clockFake.elapsed = 601_000;
      expectTokenError(await session.deps.applyHeal!(oldToken, 'authorized'), 'superseded');
      expect(first.settle).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it('reports a missing token as unknown before any expiry or consumption check (TEST-D4)', async () => {
    clockFake.elapsed = 700_000;
    const session = await proposalSession();
    try {
      expect(await session.deps.applyHeal!('f'.repeat(32), 'authorized')).toEqual({
        kind: 'error', code: 'HEAL_APPLY_TOKEN_INVALID', message: 'unknown-token',
      });
    } finally {
      await session.close();
    }
  });

  it('settles a token consumed before confirmation even after the pending TTL passes', async () => {
    clockFake.elapsed = 1_000;
    const session = await proposalSession();
    try {
      const { settle } = queuePreparation();
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      expect(await session.deps.beginHealApply!(token)).toEqual({
        proceed: true, cases: [{ file: 'sample.test.md', healingSummary: 'repair' }],
      });
      clockFake.elapsed = 601_001;
      expect(await session.deps.settleHealApply!(token, 'authorized')).toMatchObject({ kind: 'report', exitCode: 0 });
      expect(settle).toHaveBeenCalledExactlyOnceWith('authorized');
    } finally {
      await session.close();
    }
  });

  it.each([
    { offset: 599_999, expired: false },
    { offset: 600_000, expired: false },
    { offset: 600_001, expired: true },
  ])('uses the exact deliveredAt TTL boundary at $offset ms (TEST-D4)', async ({ offset, expired }) => {
    clockFake.elapsed = 2_000;
    const session = await proposalSession();
    try {
      const { settle } = queuePreparation();
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      clockFake.elapsed = 2_000 + offset;
      const outcome = await session.deps.applyHeal!(token, 'authorized');
      if (expired) {
        expectTokenError(outcome, 'expired');
        expect(settle).not.toHaveBeenCalled();
      } else {
        expect(outcome).toMatchObject({ kind: 'report', exitCode: 0 });
        expect(settle).toHaveBeenCalledExactlyOnceWith('authorized');
      }
    } finally {
      await session.close();
    }
  });

  it('keeps the first deliveredAt when the same token is marked delivered again (TEST-D2)', async () => {
    clockFake.elapsed = 1_000;
    const session = await proposalSession();
    try {
      const { settle } = queuePreparation();
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      clockFake.elapsed = 500_000;
      session.deps.markHealDelivered!(token);
      clockFake.elapsed = 601_001;
      expectTokenError(await session.deps.applyHeal!(token, 'authorized'), 'expired');
      expect(settle).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it('returns an error outcome if settlement throws (TEST-D4)', async () => {
    clockFake.elapsed = 1_000;
    const session = await proposalSession();
    try {
      const settle = vi.fn(async (): Promise<HealCommandOutput> => { throw new TypeError('secret path: preimage changed'); });
      queuePreparation(settle);
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      const outcome = await session.deps.applyHeal!(token, 'authorized');
      expect(outcome).toEqual({
        kind: 'error', code: 'HEAL_APPLY_FAILED', message: 'the apply crashed unexpectedly (TypeError)',
      });
      expect(await session.deps.applyHeal!(token, 'authorized')).toEqual(outcome);
      expect(settle).toHaveBeenCalledExactlyOnceWith('authorized');
    } finally {
      await session.close();
    }
  });

  it('preserves a partial preimage failure report as an error exit, never a successful apply (TEST-D4)', async () => {
    clockFake.elapsed = 1_000;
    const session = await proposalSession();
    try {
      const partial = healOutput(2, [{ caseId: 'case-1', code: 'PREIMAGE_CHANGED' }]);
      queuePreparation(vi.fn(async () => partial));
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      expect(await session.deps.applyHeal!(token, 'authorized')).toMatchObject({
        kind: 'report', exitCode: 2, envelope: { errors: [{ code: 'PREIMAGE_CHANGED' }] },
      });
    } finally {
      await session.close();
    }
  });

  it('settles interrupted before authorization when its signal is already aborted (TEST-D4)', async () => {
    clockFake.elapsed = 1_000;
    const session = await proposalSession();
    try {
      const { settle } = queuePreparation();
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      const controller = new AbortController();
      controller.abort();
      await session.deps.applyHeal!(token, 'authorized', controller.signal);
      expect(settle).toHaveBeenCalledExactlyOnceWith('interrupted');
      expect(settle).not.toHaveBeenCalledWith('authorized');
    } finally {
      await session.close();
    }
  });

  it('keeps authorized settlement running after a later abort and stores the final output (TEST-D4, TEST-D6)', async () => {
    clockFake.elapsed = 1_000;
    const session = await proposalSession();
    let finish: ((value: HealCommandOutput) => void) | undefined;
    try {
      const settle = vi.fn(() => new Promise<HealCommandOutput>((resolve) => { finish = resolve; }));
      queuePreparation(settle);
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      const controller = new AbortController();
      const applying = session.deps.applyHeal!(token, 'authorized', controller.signal);
      await vi.waitFor(() => expect(settle).toHaveBeenCalledExactlyOnceWith('authorized'));
      controller.abort();
      const report = healOutput();
      finish!(report);
      expect(await applying).toEqual({ kind: 'report', ...report });
      expect(await session.deps.applyHeal!(token, 'authorized')).toEqual({ kind: 'report', ...report });
      expect(settle).toHaveBeenCalledTimes(1);
    } finally {
      finish?.(healOutput());
      await session.close();
    }
  });

  it('replays a consumed token without invoking settle a second time (TEST-D6)', async () => {
    clockFake.elapsed = 1_000;
    const session = await proposalSession();
    try {
      const { settle } = queuePreparation();
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      const first = await session.deps.applyHeal!(token, 'authorized');
      clockFake.elapsed = 2_000;
      const replay = await session.deps.applyHeal!(token, 'declined');
      expect(replay).toEqual(first);
      expect(settle).toHaveBeenCalledExactlyOnceWith('authorized');
    } finally {
      await session.close();
    }
  });

  it('coalesces a concurrent apply into the first in-flight settlement (TEST-D6)', async () => {
    clockFake.elapsed = 1_000;
    const session = await proposalSession();
    let finish: ((value: HealCommandOutput) => void) | undefined;
    try {
      const settle = vi.fn(() => new Promise<HealCommandOutput>((resolve) => { finish = resolve; }));
      queuePreparation(settle);
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      const first = session.deps.applyHeal!(token, 'authorized');
      const second = session.deps.applyHeal!(token, 'authorized');
      await vi.waitFor(() => expect(settle).toHaveBeenCalledTimes(1));
      finish!(healOutput());
      expect(await second).toEqual(await first);
      expect(settle).toHaveBeenCalledTimes(1);
    } finally {
      finish?.(healOutput());
      await session.close();
    }
  });

  it('keeps consumed-token replay pending throughout confirmation before settlement (TEST-D6)', async () => {
    const session = await proposalSession();
    try {
      const { settle } = queuePreparation();
      const token = await issuedToken(session.deps);
      expect((await session.deps.beginHealApply!(token)).proceed).toBe(true);
      let replayReturned = false;
      const replay = session.deps.beginHealApply!(token).then((value) => { replayReturned = true; return value; });
      await Promise.resolve();
      expect(replayReturned).toBe(false);
      expect(settle).not.toHaveBeenCalled();
      const first = await session.deps.settleHealApply!(token, 'declined');
      expect(replayReturned).toBe(false);
      session.deps.finalizeHealApply!(token);
      expect(await replay).toEqual({ proceed: false, outcome: first });
      expect(settle).toHaveBeenCalledExactlyOnceWith('declined');
    } finally {
      await session.close();
    }
  });

  it('stores unexpected confirmation failures for consumed-token replay without exposing error text (TEST-D4, TEST-D6)', async () => {
    const session = await proposalSession();
    try {
      const { settle } = queuePreparation();
      const token = await issuedToken(session.deps);
      expect((await session.deps.beginHealApply!(token)).proceed).toBe(true);
      const failure = await session.deps.failHealApply!(token, new RangeError('private provider output'));
      expect(failure).toEqual({ kind: 'error', code: 'HEAL_APPLY_FAILED', message: 'the apply crashed unexpectedly (RangeError)' });
      expect(await session.deps.beginHealApply!(token)).toEqual({ proceed: false, outcome: failure });
      expect(settle).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it('publishes a render failure and returns the public error on subsequent settlement calls (TEST-448-D4)', async () => {
    const session = await proposalSession();
    try {
      queuePreparation();
      const token = await issuedToken(session.deps);
      expect((await session.deps.beginHealApply!(token)).proceed).toBe(true);
      expect(await session.deps.settleHealApply!(token, 'authorized')).toMatchObject({ kind: 'report', exitCode: 0 });
      const failure = await session.deps.failHealApply!(token, new SyntaxError('private rendering details'));
      expect(failure).toEqual({
        kind: 'error', code: 'HEAL_APPLY_FAILED', message: 'the apply crashed unexpectedly (SyntaxError)',
      });
      expect(await session.deps.beginHealApply!(token)).toEqual({ proceed: false, outcome: failure });
      expect(await session.deps.settleHealApply!(token, 'authorized')).toEqual(failure);
      expect(await session.deps.failHealApply!(token, new TypeError('later failure'))).toEqual(failure);
    } finally {
      await session.close();
    }
  });

  it.each([false, true])('holds concurrent replay past expiry until rendering finishes (E5, render failure: %s)', async (renderFails) => {
    clockFake.elapsed = 0;
    const session = await proposalSession();
    try {
      const { settle } = queuePreparation();
      const token = await issuedToken(session.deps);
      expect((await session.deps.beginHealApply!(token)).proceed).toBe(true);
      const report = await session.deps.settleHealApply!(token, 'authorized');
      clockFake.elapsed += 600_001;
      let replayReturned = false;
      const replay = session.deps.beginHealApply!(token).then((value) => { replayReturned = true; return value; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(replayReturned).toBe(false);
      let published = report;
      if (renderFails) {
        published = await session.deps.failHealApply!(token, new SyntaxError('private'));
        expect(published).toEqual({ kind: 'error', code: 'HEAL_APPLY_FAILED', message: 'the apply crashed unexpectedly (SyntaxError)' });
      } else {
        await session.deps.finalizeHealApply!(token);
      }
      expect(await replay).toEqual({ proceed: false, outcome: published });
      expectTokenError(await session.deps.applyHeal!(token, 'authorized'), 'expired');
      expect(settle).toHaveBeenCalledOnce();
    } finally {
      await session.close();
    }
  });

  it.each([false, true])('replies identically to duplicate MCP callers after delayed publication (E5, render failure: %s)', async (fails) => {
    serverFake.useReal = true;
    clockFake.elapsed = 0;
    const io = streams();
    const running = runMcpCommand({ dir: await fixtureDirectory(), syncWaitMs: 45_000, ...io });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const rendered = healOutput();
    if (fails) Object.defineProperty(rendered.envelope, 'toJSON', {
      value: () => { throw new SyntaxError('private rendering details'); },
    });
    const { settle } = queuePreparation(vi.fn(async () => rendered));
    try {
      await initialize(io);
      const deps = serverFake.deps!;
      const finalize = deps.finalizeHealApply!;
      const fail = deps.failHealApply!;
      const begin = vi.spyOn(deps, 'beginHealApply');
      const publish = vi.spyOn(deps, fails ? 'failHealApply' : 'finalizeHealApply');
      if (fails) {
        vi.spyOn(deps, 'failHealApply').mockImplementation(async (token, error) => {
          await gate;
          return fail(token, error);
        });
      } else {
        vi.spyOn(deps, 'finalizeHealApply').mockImplementation(async (token) => {
          await gate;
          await finalize(token);
        });
      }
      sendRequest(io, 1, 'ambercast_heal', { dryRun: true });
      const preview = (await response(io, 1)).result as { _meta: { applyToken: string } };
      const args = { dryRun: false, applyToken: preview._meta.applyToken };
      expect(args.applyToken).toMatch(/^[0-9a-f]{32}$/);
      sendRequest(io, 2, 'ambercast_heal', args);
      await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
      clockFake.elapsed = 600_001;
      sendRequest(io, 3, 'ambercast_heal', args);
      await vi.waitFor(() => expect(begin).toHaveBeenCalledTimes(2));
      expect(io.output().split('\n').filter(Boolean).map((line) => JSON.parse(line))).not.toContainEqual(
        expect.objectContaining({ id: 3 }),
      );
      release();
      const first = (await response(io, 2)).result;
      expect(first).toMatchObject(fails
        ? { isError: true, content: [{ type: 'text', text: 'HEAL_APPLY_FAILED: the apply crashed unexpectedly (SyntaxError)' }] }
        : { isError: false, structuredContent: rendered.envelope });
      expect((await response(io, 3)).result).toEqual(first);
      expect(settle).toHaveBeenCalledOnce();
      expect(publish).toHaveBeenCalledOnce();
    } finally {
      release();
      io.stdin.end();
      expect(await running).toBe(0);
    }
  });

  it('forwards settlement events to the apply request progress token (TEST-B7, TEST-D4)', async () => {
    const session = await proposalSession();
    try {
      vi.mocked(prepareHeal).mockImplementationOnce(async (input) => ({
        hasCommits: true,
        cases: [{ caseId: 'case-1', file: 'sample.test.md', healingSummary: 'repair' }],
        preview: () => healOutput(),
        settle: vi.fn(async () => {
          input.events?.emit({ type: 'ai-result', callId: 'call-1', durationMs: 1, outcome: 'ok' });
          return healOutput();
        }),
      }));
      const token = await issuedToken(session.deps);
      expect((await session.deps.beginHealApply!(token)).proceed).toBe(true);
      const notifications: unknown[] = [];
      await session.deps.settleHealApply!(token, 'authorized', undefined, {
        progressToken: 'apply-progress',
        sendNotification: async (notification) => { notifications.push(notification); },
      });
      expect(notifications).toContainEqual({
        method: 'notifications/progress',
        params: { progressToken: 'apply-progress', progress: 1, message: 'heal: ai call done (ok)' },
      });
    } finally {
      await session.close();
    }
  });

  it.each([
    { offset: 599_999, expired: false },
    { offset: 600_000, expired: false },
    { offset: 600_001, expired: true },
  ])('anchors consumed replay to settledAt at $offset ms, independently of deliveredAt (TEST-D6)', async ({ offset, expired }) => {
    clockFake.elapsed = 1_000;
    const session = await proposalSession();
    try {
      const { settle } = queuePreparation();
      const token = await issuedToken(session.deps);
      session.deps.markHealDelivered!(token);
      clockFake.elapsed = 500_000;
      const first = await session.deps.applyHeal!(token, 'authorized');
      clockFake.elapsed = 500_000 + offset;
      const replay = await session.deps.applyHeal!(token, 'authorized');
      if (expired) expectTokenError(replay, 'expired');
      else expect(replay).toEqual(first);
      expect(settle).toHaveBeenCalledTimes(1);
    } finally {
      await session.close();
    }
  });

  // Each runMcpCommand session creates a local HealProposalStore. Two calls
  // model separate MCP processes with independent stores and no shared token state.
  it('treats a token from an independent process-like MCP session store as unknown (TEST-D7)', async () => {
    clockFake.elapsed = 1_000;
    const first = await proposalSession();
    try {
      queuePreparation();
      const token = await issuedToken(first.deps);
      first.deps.markHealDelivered!(token);
      const second = await proposalSession();
      try {
        expectTokenError(await second.deps.applyHeal!(token, 'authorized'), 'unknown');
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  });
});
