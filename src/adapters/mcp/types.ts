/**
 * Capabilities supplied to the MCP adapter by runtime composition.
 *
 * @remarks
 * The adapter owns this structural contract rather than importing runtime
 * command types. Keeping inputs and envelopes opaque preserves the one-way
 * runtime-to-adapter dependency while allowing each tool to share the same
 * invocation boundary. The resolved session root, package version, and
 * progress stream are injected so SDK code need not read process globals.
 * The server.ts tool handlers validate and normalize generate, run, check, and
 * healPreview inputs with their corresponding zod schemas before passing them
 * as unknown to these capabilities. This dependency contract alone does not
 * establish input validity. Each unknown envelope remains opaque until
 * renderToolResult in render.ts interprets it.
 */
export interface McpProgressContext {
  readonly progressToken: string | number | undefined;
  readonly sendNotification: (notification: { readonly method: string; readonly params?: Record<string, unknown> }) => Promise<void>;
}

/**
 * Outcome of a heal apply request.
 *
 * @remarks
 * `kind: 'report'` contains the normal heal result after a proposal reaches
 * settlement, including declined or interrupted confirmation. `kind: 'error'`
 * contains a typed token or settlement failure. An unknown, superseded,
 * expired, or already consumed token that cannot be replayed returns error
 * without invoking settlement. The apply path selects report only when a valid
 * proposal produces a settled heal result; otherwise it returns error.
 */
export type ToolOutcome<ErrorCode extends string = string> =
  | { readonly kind: 'report'; readonly exitCode: number; readonly envelope: unknown }
  | { readonly kind: 'error'; readonly code: ErrorCode; readonly message: string };

export interface McpServerDeps {
  readonly sessionRoot: string;
  readonly version: string;
  readonly stderr: NodeJS.WritableStream;
  /** Reports one fixed stderr line for a job crash, with cause details only when AMBERCAST_DEBUG=1. */
  readonly reportJobCrash?: (job: { jobId: string; tool: 'generate' | 'run' | 'heal'; name: string }, cause: unknown) => void;
  /** The signal interrupts this job's execution, including a job_cancel request. */
  readonly generate: (input: unknown, progress: McpProgressContext, signal?: AbortSignal) => Promise<{ exitCode: number; envelope: unknown }>;
  /** The signal interrupts this job's execution, including a job_cancel request. */
  readonly run: (input: unknown, progress: McpProgressContext, signal?: AbortSignal) => Promise<{ exitCode: number; envelope: unknown }>;
  readonly check: (input: unknown, progress: McpProgressContext) => Promise<{ exitCode: number; envelope: unknown }>;
  /**
   * Returns a preview report with an optional apply token, or a retryable
   * HEAL_PROPOSAL_CAPACITY tool error when admission is full. Refusal happens
   * before preparation and preserves live tokens and unexpired results.
   * The signal interrupts execution, including a job_cancel request.
   */
  readonly healPreview: (input: unknown, progress: McpProgressContext, signal?: AbortSignal) => Promise<
    | ToolOutcome<'HEAL_PROPOSAL_CAPACITY'>
    | { exitCode: number; envelope: unknown; applyToken?: string }
  >;
  /**
   * Starts a proposal's pending TTL when its token-bearing terminal response
   * is first returned to the client, by either synchronous heal preview or
   * terminal job_status. Completion and cache rendering do not count as
   * delivery. A repeated delivery leaves the original window intact, and a
   * late fetch can return an expired token without renewing it.
   */
  readonly markHealDelivered?: (token: string) => void;
  /** Consumes a pending token before confirmation and FIFO admission. */
  readonly beginHealApply?: (token: string, signal?: AbortSignal) => Promise<{ proceed: true; cases: readonly { readonly file: string; readonly healingSummary: string }[] } | { proceed: false; outcome: ToolOutcome }>;
  /** Settles a consumed token once after confirmation, or as interrupted on abort. */
  readonly settleHealApply?: (token: string, confirm: 'authorized' | 'declined' | 'interrupted', signal?: AbortSignal, progress?: McpProgressContext) => Promise<ToolOutcome>;
  /** Publishes the settlement outcome after its first response renders successfully. */
  readonly finalizeHealApply?: (token: string) => Promise<void> | void;
  /**
   * Publishes a safe replayable error after an unexpected apply failure, reusing
   * any existing settlement error and preserving the first settlement.
   */
  readonly failHealApply?: (token: string, error: unknown) => Promise<ToolOutcome>;
  /** Compatibility entry point for callers that combine consumption and settlement. */
  readonly applyHeal?: (token: string, confirm: 'authorized' | 'declined' | 'interrupted', signal?: AbortSignal) => Promise<ToolOutcome>;
}
