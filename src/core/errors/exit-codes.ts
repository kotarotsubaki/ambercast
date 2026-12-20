import type { ErrorKind, ExitCode } from './types.js';

/*
 * Defines the total mapping from classified failures to non-success process
 * statuses. The table is total so adding an error classification cannot create
 * an unhandled process outcome.
 */

/**
 * Ordered public vocabulary of every process exit status Ambercast can
 * produce.
 *
 * It feeds `capabilities.json` publication while remaining distinct from, but
 * consistent with, the `ExitCode` and `ErrorExitCode` type vocabulary.
 */
export const EXIT_CODES = [0, 1, 2, 3, 4, 5] as const;

/**
 * A non-success exit status that an {@link AmbercastError} can produce.
 *
 * Excluding the successful status makes it impossible to assign a thrown,
 * classified error a clean process outcome.
 */
export type ErrorExitCode = Exclude<ExitCode, 0>;

/**
 * Associates every {@link ErrorKind} with its process exit status.
 *
 * @remarks
 * The groups distinguish assertion outcomes, caller-correctable usage,
 * execution-environment failures, and untrustworthy plan or grounding
 * artifacts. Secret syntax, consent, and environment-key collisions share
 * caller-correctable usage status because they are rejected before a browser
 * or provider performs work. The zero-match outcome remains distinct so an
 * empty invocation cannot be mistaken for an assertion failure or invalid
 * input. An explicit agentic failure after a normal child exit is an
 * execution-environment failure.
 */
export const ERROR_EXIT_CODES = {
  'assertion-failed': 1,
  'config-invalid': 2,
  'secret-unresolved': 2,
  'target-unresolved': 2,
  'prompt-path-invalid': 2,
  'secret-literal-rejected': 2,
  'secret-consent-required': 2,
  'secret-env-var-collision': 2,
  'secret-syntax-rejected': 2,
  'missing-plan': 4,
  'stale-ir': 4,
  'integrity-violation': 4,
  'grounding-unresolved': 4,
  'browser-launch-failed': 3,
  'ai-executor-unavailable': 3,
  'ai-response-invalid': 3,
  'agentic-step-failed': 3,
  'case-aborted': 3,
  'executor-unsupported': 2,
  'fs-io-error': 3,
  'unexpected-crash': 3,
  interrupted: 3,
  // Zero-match runs are structural report outcomes, but this kind stays mapped
  // so process-status selection remains exhaustive.
  'no-tests-found': 5,
  'port-unavailable': 3,
  'prompt-ambiguous': 2,
  'storage-state-invalid': 2,
} as const satisfies Record<ErrorKind, ErrorExitCode>;
