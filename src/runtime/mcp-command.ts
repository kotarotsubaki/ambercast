import { stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { isJSONRPCNotification, isJSONRPCRequest, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import { createMcpServer } from '#adapters/mcp/server.js';
import { createSystemClock } from '#adapters/system/system-clock.js';
import { createMcpProgressSink } from '#adapters/mcp/progress-sink.js';
import { escapeControlChars } from '#adapters/system/control-chars.js';
import { writeDebugCause } from '#adapters/system/crash-diagnostics.js';
import type { McpProgressContext, McpServerDeps } from '#adapters/mcp/types.js';
import { runCheckCommand, type CheckCommandInput } from '#runtime/check-command.js';
import { runGenerateCommand, type GenerateCommandInput } from '#runtime/generate-command.js';
import { prepareHeal, type HealCommandInput, type HealPreparation } from '#runtime/heal-command.js';
import { runRunCommand, type RunCommandInput } from '#runtime/run-command.js';

/**
 * Process-independent inputs for MCP command composition.
 *
 * @remarks
 * Explicit directory, timeout, and streams let tests replace the CLI process
 * boundary while exercising the same transport and shutdown composition.
 */
export interface RunMcpCommandInput {
  readonly dir: string;
  readonly syncWaitMs: number;
  readonly stdin: NodeJS.ReadableStream;
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
}

/**
 * Job record for write operations (generate/run/heal-preview).
 *
 * @remarks
 * A write call creates a record on enqueue. Queued and running jobs both
 * retain working status: a read derives `queued behind <N>` in statusMessage
 * for a queued job, so queue position does not require another status value.
 * statusMessage is always non-empty: while running it is `running` until the
 * first RunEvent, then the latest fixed progress phrase. At termination it
 * becomes the terminal status, except for cancellation before invocation
 * (`cancelled before start`) and shutdown of a queued job
 * (`server shutting down`). Terminal status remains fixed.
 * A running cancellation settles when the
 * runtime returns; cancelling before invocation settles through FIFO removal.
 * Progress counts every RunEvent emitted by the runtime, regardless of
 * whether the client supplied a progressToken or received a notification.
 * The polling recommendation and post-terminal retention period are fixed
 * protocol contracts, so neither varies by job: pollIntervalMs is 2000 ms
 * and ttlMs is 1800000 ms.
 */
export interface JobRecord {
  readonly jobId: string;
  readonly tool: 'generate' | 'run' | 'heal';
  readonly status: 'working' | 'completed' | 'failed' | 'cancelled';
  readonly statusMessage: string;
  readonly progress: number;
  readonly createdAt: string;
  readonly lastUpdatedAt: string;
  readonly pollIntervalMs: number;
  readonly ttlMs: number;
}

type ToolOutcome = import('#adapters/mcp/types.js').ToolOutcome;

function inflightKey(id: string | number): string { return `${typeof id}:${String(id)}`; }

/**
 * Wraps a transport send so failed deliveries can be reported without changing
 * the caller's completion path.
 *
 * @remarks
 * A response is identified by its id and result or error, while a method with
 * no id is a notification and a method with an id is a request. Distinct
 * diagnostics identify which protocol action was lost without making the
 * caller infer it from an absent reply. The method is escaped with
 * `escapeControlChars` imported from `#adapters/system/control-chars.js`,
 * following this runtime module's existing dependency direction toward
 * system adapters, so diagnostic text cannot contain raw control characters.
 *
 * The lower send call and stderr write each need their own try boundary:
 * a synchronous throw and a rejected send are both delivery failures, while
 * a failing diagnostic must never escape or prevent the returned promise from
 * resolving. Node terminates the process for an asynchronous stream error
 * without a listener, so stderr needs an error listener as well.
 * `context.onResponse` connects the session's in-flight ledger
 * decrement to this wrapper immediately after invoking the lower send, before
 * awaiting its promise and even if the call throws synchronously. Once
 * `context.isClosed()` is true, this wrapper neither invokes the lower send
 * nor writes to stderr, preserving the closed transport's silent behavior.
 * Each failed delivery writes exactly one stderr line. This wrapper is the
 * sole authoritative owner of send-failure diagnostics; `createMcpProgressSink`
 * has no stderr output, avoiding duplicate reports for a failed notification.
 */
export function createGuardedSend(
  send: (message: JSONRPCMessage, options?: TransportSendOptions) => Promise<void>,
  context: { stderr: NodeJS.WritableStream; isClosed: () => boolean; onResponse?: (id: string | number) => void },
): typeof send {
  context.stderr.on?.('error', () => undefined);
  return async (message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> => {
    if (context.isClosed()) return;

    const hasId = 'id' in message;
    const isResponse = hasId && ('result' in message || 'error' in message);
    const isNotification = 'method' in message && !hasId;
    const method = 'method' in message ? message.method : undefined;

    const writeError = (kind: string, method?: string): void => {
      try {
        const methodText = method !== undefined ? ` (${escapeControlChars(method)})` : '';
        context.stderr.write(`ambercast mcp: failed to send a ${kind}${methodText}\n`);
      } catch {
        /* Logging cannot block shutdown. */
      }
    };

    let sent: Promise<void> | undefined;
    try {
      sent = options !== undefined ? send(message, options) : send(message);
    } catch {
      if (isResponse && context.onResponse) {
        try {
          const responseId = message.id;
          if (responseId !== undefined) context.onResponse(responseId as string | number);
        } catch {
          /* Ledger accounting is secondary to reporting the failed send. */
        }
      }
      writeError(isResponse ? 'response' : isNotification ? 'notification' : 'request', method);
      return;
    }

    if (isResponse && context.onResponse) {
      try {
        const responseId = message.id;
        if (responseId !== undefined) context.onResponse(responseId as string | number);
      } catch {
        /* Ledger accounting cannot interrupt send completion or diagnostics. */
      }
    }

    try {
      await sent;
    } catch {
      writeError(isResponse ? 'response' : isNotification ? 'notification' : 'request', method);
    }
  };
}

function invalidHealToken(reason: 'missing' | 'unknown-token' | 'superseded' | 'expired'): ToolOutcome {
  return { kind: 'error', code: 'HEAL_APPLY_TOKEN_INVALID', message: reason };
}

/**
 * A newly caught settlement failure or newly saved fail() outcome writes a
 * diagnostic once. Replaying a stored error does not write it again.
 */
function healCrashName(error: unknown): string {
  try {
    return error instanceof Error ? error.name : 'Error';
  } catch {
    return 'Error';
  }
}

function failedHealApply(name: string): ToolOutcome {
  return {
    kind: 'error', code: 'HEAL_APPLY_FAILED',
    message: `the apply crashed unexpectedly (${name})`,
  };
}

const MAX_LIVE = 8, MAX_REPLAY = 64, MAX_DIAGNOSTIC = 1024, TTL_MS = 600_000;

type Progress = (context: McpProgressContext) => () => Promise<void>;
type Settlement =
  | { phase: 'ready'; preparation: HealPreparation; setProgress?: Progress }
  | { phase: 'running'; done: Promise<ToolOutcome> }
  | { phase: 'settled'; outcome: ToolOutcome };
type Proposal =
  | { state: 'pending'; preparation: HealPreparation; setProgress?: Progress; issuedAt: number; deliveredAt?: number }
  | { state: 'consumed'; settlement: Settlement; settledAt?: number; completion: Promise<ToolOutcome>; finish: (outcome: ToolOutcome) => void }
  | { state: 'completed'; outcome: ToolOutcome; settledAt: number };

/**
 * Keeps write authority and replay inside one local MCP session. Admission
 * atomically reserves both slots before provider work so completion never needs
 * to evict an unexpired result. The live limit of MAX_LIVE covers reservations,
 * pending proposals, and consumed work through rendering. The replay limit of
 * MAX_REPLAY covers reservations and all proposal records. Completed records retain
 * only the public outcome and its settlement timestamp.
 *
 * Operations sweep elapsed windows before acting and re-arm a single unref
 * timer for the next eligible expiry so idle sessions release references too.
 * The sweep samples the monotonic clock again when the timer fires. Each
 * window includes the exact ten-minute boundary, so an early firing re-arms
 * for the remaining time through the first millisecond past the boundary.
 * Consumed records are protected until publication.
 *
 * Expiry and supersession release the proposal's slots and retain only token
 * identity, diagnostic kind, and transition time. Diagnostics have their own
 * window of TTL_MS and a limit of MAX_DIAGNOSTIC,
 * with oldest-first eviction in map insertion order. A sweep visits records
 * in insertion order for tied transition times. Tokens whose diagnostics are
 * gone are unknown and cannot authorize another apply.
 */
export class HealProposalStore {
  private readonly proposals = new Map<string, Proposal>();
  private readonly diagnostics = new Map<string, { kind: 'superseded' | 'expired'; at: number }>();
  private reservations = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly monotonicMs: () => number, private readonly stderr: NodeJS.WritableStream) {}

  private diagnose(token: string, kind: 'superseded' | 'expired'): void {
    this.proposals.delete(token);
    this.diagnostics.set(token, { kind, at: this.monotonicMs() });
    while (this.diagnostics.size > MAX_DIAGNOSTIC) {
      const firstKey = this.diagnostics.keys().next().value;
      if (firstKey !== undefined) this.diagnostics.delete(firstKey);
    }
  }

  private sweep(): void {
    const now = this.monotonicMs();
    for (const [token, proposal] of this.proposals) {
      const since = proposal.state === 'pending' ? proposal.deliveredAt ?? proposal.issuedAt
        : proposal.state === 'completed' ? proposal.settledAt : undefined;
      if (since !== undefined && now - since > TTL_MS) this.diagnose(token, 'expired');
    }
    for (const [token, diagnostic] of this.diagnostics) {
      if (now - diagnostic.at > TTL_MS) this.diagnostics.delete(token);
    }
    this.rearm(now);
  }

  private rearm(now: number): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    let deadline = Infinity;
    for (const proposal of this.proposals.values()) {
      if (proposal.state === 'pending') deadline = Math.min(deadline, (proposal.deliveredAt ?? proposal.issuedAt) + TTL_MS);
      if (proposal.state === 'completed') deadline = Math.min(deadline, proposal.settledAt + TTL_MS);
    }
    for (const diagnostic of this.diagnostics.values()) deadline = Math.min(deadline, diagnostic.at + TTL_MS);
    if (deadline !== Infinity) {
      this.timer = setTimeout(() => this.sweep(), Math.max(1, deadline - now + 1));
      this.timer.unref();
    }
  }

  /**
   * Reserves one live and one replay slot if neither limit is exceeded.
   * Returns undefined if either pool is full; otherwise returns an object
   * with issue() and release() methods. Release is idempotent and a no-op
   * after issue().
   */
  reserve(): { issue(preparation: HealPreparation, setProgress?: Progress): string; release(): void } | undefined {
    this.sweep();
    let live = this.reservations;
    for (const proposal of this.proposals.values()) {
      if (proposal.state !== 'completed') live++;
    }
    if (live >= MAX_LIVE || this.reservations + this.proposals.size >= MAX_REPLAY) return undefined;

    let open = true;
    const reservation = {
      issue: (preparation: HealPreparation, setProgress?: Progress): string => {
        if (!open) throw new Error('heal reservation already used');
        open = false;
        this.reservations--;
        this.sweep();
        const token = randomBytes(16).toString('hex');
        // Keep older proposals usable if token generation fails.
        for (const [token, proposal] of this.proposals) {
          if (proposal.state === 'pending') {
            this.diagnose(token, 'superseded');
          }
        }
        const now = this.monotonicMs();
        this.proposals.set(token, {
          state: 'pending', preparation, issuedAt: now,
          ...(setProgress === undefined ? {} : { setProgress }),
        });
        this.rearm(now);
        return token;
      },
      release: () => {
        if (open) {
          open = false;
          this.reservations--;
        }
        this.sweep();
      },
    };
    this.reservations++;
    return reservation;
  }

  /**
   * Gives an eligible pending token one delivery-based window. Before delivery
   * its window starts at issuance, so fetching a cached response late cannot
   * revive an expired token or extend an earlier delivery window.
   */
  markDelivered(token: string): void {
    this.sweep();
    const proposal = this.proposals.get(token);
    if (proposal?.state === 'pending' && proposal.deliveredAt === undefined) {
      this.proposals.set(token, { ...proposal, deliveredAt: this.monotonicMs() });
      this.rearm(this.monotonicMs());
    }
  }

  /**
   * Claims a live pending token before confirmation. Duplicates of a consumed
   * token join its public completion even when rendering outlasts the replay
   * window. Completed tokens replay the saved outcome until expiry.
   */
  async consume(token: string): Promise<{ proceed: true; cases: readonly { file: string; healingSummary: string }[] } | { proceed: false; outcome: ToolOutcome }> {
    this.sweep();
    const proposal = this.proposals.get(token);
    if (proposal?.state === 'completed') return { proceed: false, outcome: proposal.outcome };
    if (proposal?.state === 'consumed') return { proceed: false, outcome: await proposal.completion };
    if (proposal === undefined) {
      const reason = this.diagnostics.get(token)?.kind ?? (token === '' ? 'missing' : 'unknown-token');
      return { proceed: false, outcome: invalidHealToken(reason) };
    }

    const { preparation, setProgress } = proposal;
    let finish!: (outcome: ToolOutcome) => void;
    const completion = new Promise<ToolOutcome>((resolve) => { finish = resolve; });
    this.proposals.set(token, {
      state: 'consumed',
      settlement: { phase: 'ready', preparation, ...(setProgress === undefined ? {} : { setProgress }) },
      completion,
      finish,
    });
    this.rearm(this.monotonicMs());
    return { proceed: true, cases: preparation.cases.map(({ file, healingSummary }) => ({ file, healingSummary })) };
  }

  /**
   * Records the running state and shared promise before invoking either
   * progress setup or the preparation, so re-entry joins the same attempt and
   * synchronous throws become settlement failures. The first save anchors
   * replay time and drops preparation and progress references. Later calls
   * reuse the saved settlement or, after publication, the public outcome.
   */
  async settle(token: string, confirm: 'authorized' | 'declined' | 'interrupted', progress?: McpProgressContext): Promise<ToolOutcome> {
    this.sweep();
    const proposal = this.proposals.get(token);
    if (proposal?.state === 'completed') return proposal.outcome;
    if (proposal?.state !== 'consumed') throw new Error('heal proposal must be consumed before settlement');
    if (proposal.settlement.phase === 'settled') return proposal.settlement.outcome;
    if (proposal.settlement.phase === 'running') return proposal.settlement.done;

    const { preparation, setProgress } = proposal.settlement;
    const done = Promise.resolve().then(async () => {
      let flush: (() => Promise<void>) | undefined;
      try {
        flush = progress === undefined ? undefined : setProgress?.(progress);
        const { exitCode, envelope } = await preparation.settle(confirm);
        await flush?.();
        const outcome: ToolOutcome = { kind: 'report', exitCode, envelope };
        this.save(token, running, outcome);
        return outcome;
      } catch (error) {
        try { await flush?.(); } catch { /* A progress-flush error must not replace the settlement failure. */ }
        const name = healCrashName(error);
        const outcome = failedHealApply(name);
        this.save(token, running, outcome);
        this.reportCrash(name, error);
        return outcome;
      }
    });
    const running: Extract<Proposal, { state: 'consumed' }> = { ...proposal, settlement: { phase: 'running', done } };
    this.proposals.set(token, running);
    this.rearm(this.monotonicMs());
    return done;
  }

  private save(token: string, record: Extract<Proposal, { state: 'consumed' }>, outcome: ToolOutcome): Extract<Proposal, { state: 'consumed' }> {
    const saved: Extract<Proposal, { state: 'consumed' }> = {
      ...record, settlement: { phase: 'settled', outcome }, settledAt: record.settledAt ?? this.monotonicMs(),
    };
    this.proposals.set(token, saved);
    this.rearm(this.monotonicMs());
    return saved;
  }

  private reportCrash(name: string, error: unknown): void {
    try {
      this.stderr.write(`ambercast mcp: heal apply crashed unexpectedly (${escapeControlChars(name)}). Set AMBERCAST_DEBUG=1 to print the message and stack; they may contain sensitive data.\n`);
    } catch {
      /* Diagnostics must not block settlement. */
    }
    try {
      writeDebugCause(this.stderr, error);
    } catch {
      /* Diagnostics must not block settlement. */
    }
  }

  /**
   * Publishes an unexpected confirmation, queue, or render failure exactly
   * once. Before settlement, the failure wins and prevents preparation from
   * running. During settlement, fail joins and leaves publication to the
   * settling caller. After settlement, it reuses an existing settlement error
   * or publishes the safe apply failure using the thrown error's name without
   * replacing the saved settlement. Completed tokens return the public
   * outcome. Only new failures emit crash diagnostics, and diagnostic writes
   * cannot prevent completion.
   */
  async fail(token: string, error: unknown): Promise<ToolOutcome> {
    this.sweep();
    const proposal = this.proposals.get(token);
    if (proposal?.state === 'completed') return proposal.outcome;
    if (proposal?.state !== 'consumed') return invalidHealToken('unknown-token');
    if (proposal.settlement.phase === 'running') return proposal.settlement.done;
    if (proposal.settlement.phase === 'settled' && proposal.settlement.outcome.kind === 'error') {
      const { outcome } = proposal.settlement;
      this.publish(token, proposal, outcome);
      return outcome;
    }
    const name = healCrashName(error);
    const outcome = failedHealApply(name);
    const saved = proposal.settlement.phase === 'ready' ? this.save(token, proposal, outcome) : proposal;
    this.publish(token, saved, outcome);
    this.reportCrash(name, error);
    return outcome;
  }

  /**
   * Publishes settlement once after successful rendering and releases the
   * live slot. Sweeping after publication may immediately expire an old
   * settlement for new callers, while existing waiters still receive it.
   */
  finalize(token: string): void {
    this.sweep();
    const proposal = this.proposals.get(token);
    if (proposal?.state === 'consumed' && proposal.settlement.phase === 'settled') {
      this.publish(token, proposal, proposal.settlement.outcome);
    }
  }

  private publish(token: string, record: Extract<Proposal, { state: 'consumed' }>, outcome: ToolOutcome): void {
    const now = this.monotonicMs();
    this.proposals.set(token, { state: 'completed', outcome, settledAt: record.settledAt ?? now });
    record.finish(outcome);
    this.sweep();
  }

  /** Combines settlement and publication for callers without a render phase. */
  async apply(token: string, confirm: 'authorized' | 'declined' | 'interrupted', signal?: AbortSignal): Promise<ToolOutcome> {
    this.sweep();
    const consumed = await this.consume(token);
    if (!consumed.proceed) return consumed.outcome;
    const outcome = await this.settle(token, signal?.aborted ? 'interrupted' : confirm);
    this.finalize(token);
    return outcome;
  }
}

function normalizeCommonMcpInput(args: Record<string, unknown>): Record<string, unknown> {
  const { ai, ...rest } = args;
  return {
    ...rest,
    files: args.files ?? [],
    allowEmpty: args.allowEmpty ?? false,
    ...(ai !== undefined ? { aiProviderOverride: ai } : {}),
  };
}

function progressSink(command: 'generate' | 'run' | 'heal', sessionRoot: string, progress: McpProgressContext) {
  if (progress.progressToken === undefined) return undefined;
  const progressToken = progress.progressToken;
  let sequence = 0;
  let pendingFlush = Promise.resolve();
  const sink = createMcpProgressSink({
    command,
    sessionRoot,
    onEvent: () => {
      void progress.sendNotification({ method: 'internal/run-event' });
      pendingFlush = pendingFlush.then(() => sink.flush());
    },
    send: (message) => progress.sendNotification({
      method: 'notifications/progress',
      params: { progressToken, progress: ++sequence, message },
    }),
  });
  return { emit: sink.emit, flush: async () => { await pendingFlush; await sink.flush(); } };
}

/**
 * Runs the MCP command over caller-provided streams.
 *
 * @param input - Session directory, wait policy, and protocol streams.
 * @returns Exit status for the CLI process boundary.
 * @remarks
 * The first stdin end, SIGTERM, or SIGINT begins draining; later triggers are
 * ignored. While draining, new tools/call requests receive no response. Active
 * calls have their signals aborted, and shutdown waits at most 10,000 ms for
 * all calls. If they finish in time, server.close() runs before exit code 0;
 * otherwise the command exits with code 3. Results obtained after abort are
 * sent only while the transport remains open; otherwise they are discarded.
 * A connection failure reports its error name on stderr and exits with code 3.
 * A failed send writes one line to stderr. Nothing is written to stdout after
 * close() is called.
 */
export async function runMcpCommand(input: RunMcpCommandInput): Promise<number> {
  // Redirect incidental library logging before startup so stdout stays a JSON-RPC stream.
  const originalConsoleLog = console.log;
  console.log = (...args: unknown[]): void => { console.error(...args); };
  try {
    return await serveMcpCommand(input);
  } finally {
    console.log = originalConsoleLog;
  }
}

async function serveMcpCommand(input: RunMcpCommandInput): Promise<number> {
  const sessionRoot = resolve(process.cwd(), input.dir);
  let drainRequested = false;
  const requestEarlyDrain = (): void => { drainRequested = true; };
  input.stdin.once('end', requestEarlyDrain);
  process.once('SIGTERM', requestEarlyDrain);
  process.once('SIGINT', requestEarlyDrain);
  let validDirectory = false;
  try {
    validDirectory = (await stat(sessionRoot)).isDirectory();
  } catch {
    // A missing or inaccessible path cannot serve as a session root.
  } finally {
    input.stdin.removeListener('end', requestEarlyDrain);
    process.removeListener('SIGTERM', requestEarlyDrain);
    process.removeListener('SIGINT', requestEarlyDrain);
  }
  if (!validDirectory) {
    input.stderr.write(`ambercast mcp: --dir ${sessionRoot} is not a directory.\n`);
    return 2;
  }

  let draining = false;
  const drainController = new AbortController();
  const inflight = new Map<string, number>();
  let notifyIdle: (() => void) | undefined;
  const changeInflight = (id: string | number, delta: 1 | -1): void => {
    const key = inflightKey(id);
    const count = inflight.get(key) ?? 0;
    if (delta < 0 && count === 0) return;
    if (count + delta === 0) inflight.delete(key);
    else inflight.set(key, count + delta);
    notifyIdle?.();
  };
  let rejectedCalls = 0;
  const controllers = new Set<AbortController>();
  const active = new Set<Promise<void>>();

  function trackActive<T>(promise: Promise<T>): Promise<T> {
    const completion = promise.then(() => undefined, () => undefined);
    active.add(completion);
    return promise.finally(() => { active.delete(completion); notifyIdle?.(); });
  }

  /* One controller per invocation keeps the abort boundary at runtime composition. */
  async function track<T>(invoke: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    controllers.add(controller);
    if (draining) controller.abort();
    const result = invoke(controller.signal);
    const completion = result.then(() => undefined, () => undefined);
    active.add(completion);
    try {
      return await result;
    } finally {
      controllers.delete(controller);
      active.delete(completion);
      notifyIdle?.();
    }
  }

  const proposals = new HealProposalStore(() => createSystemClock().monotonicMs(), input.stderr);
  const deps: McpServerDeps = {
    sessionRoot,
    version: __VERSION__,
    stderr: input.stderr,
    reportJobCrash: ({ jobId, tool, name }, cause) => {
      input.stderr.write(`ambercast mcp: job ${jobId} (${tool}) crashed unexpectedly (${escapeControlChars(name)}). Set AMBERCAST_DEBUG=1 to print the message and stack; they may contain sensitive data.\n`);
      writeDebugCause(input.stderr, cause);
    },
    generate: (args, progress, jobSignal) => track(async (drainSignal) => {
      const signal = AbortSignal.any([drainSignal, jobSignal].filter((candidate): candidate is AbortSignal => candidate !== undefined));
      const inputArgs = args as Record<string, unknown>;
      const sink = progressSink('generate', sessionRoot, progress);
      try {
        return await runGenerateCommand({
          ...normalizeCommonMcpInput(inputArgs),
          force: inputArgs.force ?? false,
          dryRun: inputArgs.dryRun ?? false,
          cwd: sessionRoot, stderr: input.stderr, list: false, signal,
          ...(sink === undefined ? {} : { events: sink }),
        } as unknown as GenerateCommandInput);
      } finally {
        await sink?.flush();
      }
    }),
    run: (args, progress, jobSignal) => track(async (drainSignal) => {
      const signal = AbortSignal.any([drainSignal, jobSignal].filter((candidate): candidate is AbortSignal => candidate !== undefined));
      const inputArgs = args as Record<string, unknown>;
      const { grep, ...normalized } = normalizeCommonMcpInput(inputArgs);
      const sink = progressSink('run', sessionRoot, progress);
      try {
        return await runRunCommand({
          ...normalized,
          ...(typeof grep === 'string' ? { grep: new RegExp(grep) } : {}),
          resolve: inputArgs.resolve ?? false,
          updateCache: inputArgs.updateCache ?? false,
          cwd: sessionRoot, stderr: input.stderr,
          headed: false, list: false, stale: 'fail', signal,
          ...(sink === undefined ? {} : { events: sink }),
        } as unknown as RunCommandInput);
      } finally {
        await sink?.flush();
      }
    }),
    check: (args) => track((signal) => {
      const inputArgs = args as Record<string, unknown>;
      return runCheckCommand({
        ...normalizeCommonMcpInput(inputArgs),
        cwd: sessionRoot, stderr: input.stderr, list: false, signal,
      } as unknown as CheckCommandInput);
    }),
    healPreview: (args, progress, jobSignal) => track(async (drainSignal) => {
      const signal = AbortSignal.any([drainSignal, jobSignal].filter((candidate): candidate is AbortSignal => candidate !== undefined));
      const inputArgs = args as Record<string, unknown>;
      let sink = progressSink('heal', sessionRoot, progress);
      const events: NonNullable<HealCommandInput['events']> = { emit: (event) => sink?.emit(event) };
      try {
        const reservation = proposals.reserve();
        if (reservation === undefined) {
          return {
            kind: 'error',
            code: 'HEAL_PROPOSAL_CAPACITY',
            message: 'too many heal proposals are retained; answer pending confirmations, or retry after up to 10 minutes',
          };
        }
        try {
          const preparation = await prepareHeal({
            ...normalizeCommonMcpInput(inputArgs), cwd: sessionRoot, stderr: input.stderr,
            dryRun: true, yes: false, list: false, signal,
            events,
          } as unknown as HealCommandInput);
          const previewResult = await preparation.preview();
          if (!preparation.hasCommits || signal.aborted) return previewResult;
          const token = reservation.issue(preparation, (applyProgress) => {
            sink = progressSink('heal', sessionRoot, applyProgress);
            return async () => { await sink?.flush(); sink = undefined; };
          });
          return { ...previewResult, applyToken: token };
        } finally {
          reservation.release();
        }
      } finally {
        await sink?.flush();
        sink = undefined;
      }
    }),
    markHealDelivered: (token) => proposals.markDelivered(token),
    beginHealApply: (token) => trackActive(proposals.consume(token)),
    settleHealApply: (token, confirm, _signal, progress) => trackActive(proposals.settle(token, confirm, progress)),
    finalizeHealApply: (token) => trackActive(Promise.resolve().then(() => proposals.finalize(token))),
    failHealApply: (token, error) => trackActive(proposals.fail(token, error)),
    applyHeal: (token, confirm, signal) => trackActive(proposals.apply(token, confirm, signal)),
  };

  const proxy = new PassThrough();
  const reader = createInterface({ input: input.stdin as Readable });
  reader.on('line', (line) => {
    if (!draining) {
      proxy.write(`${line}\n`);
      return;
    }
    try {
      const message: unknown = JSON.parse(line);
      if (typeof message === 'object' && message !== null && 'method' in message
        && message.method === 'tools/call') rejectedCalls += 1;
    } catch {
      // Invalid input is already excluded from the protocol stream during drain.
    }
  });

  const server = createMcpServer(deps, { signal: drainController.signal, syncWaitMs: input.syncWaitMs, clock: createSystemClock() });
  const transport = new StdioServerTransport(proxy, input.stdout as Writable);
  /**
   * Protocol assigns the transport's message handler during connect, so observing
   * SDK-accepted requests requires intercepting that assignment beforehand.
   * The getter must expose undefined until the real handler is assigned: a
   * premature wrapper would look like an existing handler to Protocol and
   * could register observation twice. The wrapper counts an
   * isJSONRPCRequest on receipt and an isJSONRPCNotification cancellation
   * only when params.requestId is truthy, as SDK 1.30 ignores falsy ids.
   * The ledger counts each id separately and ignores cancellation or response
   * for an id with no outstanding requests. Even if a client violates MCP by
   * reusing an id, the remaining request is removed by its response regardless
   * of which request the SDK cancelled. Observation continues after draining
   * begins for lines already forwarded to the SDK.
   */
  const send = transport.send.bind(transport);
  let heldHandler: typeof transport.onmessage;
  Object.defineProperty(transport, 'onmessage', {
    get: () => heldHandler === undefined ? undefined : (message: Parameters<NonNullable<typeof transport.onmessage>>[0]) => {
      if (isJSONRPCRequest(message)) changeInflight(message.id, 1);
      else if (isJSONRPCNotification(message) && message.method === 'notifications/cancelled') {
        const requestId = message.params?.requestId;
        if (requestId && (typeof requestId === 'string' || typeof requestId === 'number')) changeInflight(requestId, -1);
      }
      return heldHandler?.(message);
    },
    set: (handler: typeof transport.onmessage) => { heldHandler = handler; },
  });
  let transportClosed = false;
  const guardedSend = createGuardedSend(send, {
    stderr: input.stderr,
    isClosed: () => transportClosed,
    onResponse: (id: string | number) => changeInflight(id, -1),
  });
  transport.send = guardedSend;
  let beginDrain: (() => void) | undefined;
  const drainStarted = new Promise<void>((resolveDrain) => { beginDrain = resolveDrain; });
  const onDrain = (): void => {
    if (draining) return;
    draining = true;
    for (const controller of controllers) controller.abort();
    drainController.abort();
    beginDrain?.();
  };
  input.stdin.once('end', onDrain);
  process.on('SIGTERM', onDrain);
  process.on('SIGINT', onDrain);
  if (drainRequested) onDrain();

  try {
    try {
      await server.connect(transport);
    } catch (error) {
      input.stderr.write(`ambercast mcp: failed to start (${error instanceof Error ? error.name : 'Error'})\n`);
      return 3;
    }
    input.stderr.write(`ambercast mcp: serving ${sessionRoot}\n`);
    if ((input.stdin as Readable).readableEnded) onDrain();
    await drainStarted;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    /**
     * The drain loop re-evaluates while either the request ledger or
     * runtime calls remain active. Every ledger change (+1 or -1) and active
     * call settlement triggers re-evaluation; a simple notification to the
     * waiter suffices. A send decrements the ledger only for a response with
     * an id and either result or error, unlike request and notification
     * classification. Fixed microtask waits cannot cover delayed response
     * sends. A reader line reaches the proxy and SDK onmessage synchronously,
     * so no extra tick is needed to discover transferred work.
     */
    const settled = (async () => {
      while (inflight.size > 0 || active.size > 0) {
        await new Promise<void>((resolveIdle) => { notifyIdle = resolveIdle; });
        notifyIdle = undefined;
      }
      return true;
    })();
    const timedOut = new Promise<false>((resolveTimeout) => {
      timeout = setTimeout(() => resolveTimeout(false), 10_000);
    });
    const finished = await Promise.race([settled, timedOut]);
    if (timeout !== undefined) clearTimeout(timeout);
    if (rejectedCalls > 0) {
      input.stderr.write(`ambercast mcp: rejected ${rejectedCalls} call(s) during shutdown\n`);
    }
    transportClosed = true;
    proxy.end();
    if (!finished) {
      void server.close().catch(() => {});
      return 3;
    }
    await server.close();
    return 0;
  } finally {
    input.stdin.removeListener('end', onDrain);
    process.removeListener('SIGTERM', onDrain);
    process.removeListener('SIGINT', onDrain);
    reader.close();
    proxy.end();
  }
}
