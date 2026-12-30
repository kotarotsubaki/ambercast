/**
 * Core shares these errors between the run pipeline and AI adapters. Reference
 * correction has its own hint and uses a different budget from target correction.
 */
import type { RunReferenceIssueReason } from '../ir/run-ref.js';
import type { AgenticToolName } from './agentic-target-rejection.js';
import { AiResponseInvalidError } from './ai-response-invalid-error.js';

export type AgenticReferenceTool = Exclude<AgenticToolName, 'ambercast_snapshot'>;

/** Closed set of input paths eligible for run-reference correction. */
export type AgenticReferencePath =
  | readonly ['action', 'url']
  | readonly ['action', 'value']
  | readonly ['check', 'text']
  | readonly ['check', 'pattern'];

/**
 * Signals a correctable input to the adapter. A plain Error keeps this signal
 * out of the public AmbercastError contract until correction ends.
 * The pipeline builds tool, reason, and path together from the inspected
 * field, so consumers can rely on them agreeing.
 */
export class AgenticReferenceRejection extends Error {
  readonly tool: AgenticReferenceTool;
  readonly reason: RunReferenceIssueReason;
  readonly path: AgenticReferencePath;

  constructor(tool: AgenticReferenceTool, reason: RunReferenceIssueReason, path: AgenticReferencePath) {
    super(`The agentic ${tool} input contains an invalid run reference: ${reason}.`);
    this.tool = tool;
    this.reason = reason;
    this.path = path;
    this.name = 'AgenticReferenceRejection';
  }
}

/**
 * Reports AI_RESPONSE_INVALID (exit code 3) with one fixed message per tool
 * and a single schema-mismatch issue at a closed input path.
 * Details contain neither submitted text, captured values, nor attempts.
 * See redactedError for reconstruction at the reporting boundary.
 */
export class AgenticReferenceInvalidError extends AiResponseInvalidError {
  readonly tool: AgenticReferenceTool;
  readonly path: AgenticReferencePath;

  constructor(tool: AgenticReferenceTool, path: AgenticReferencePath) {
    super(`The ${tool} input contains an invalid run reference.`, { issues: [{ code: 'schema-mismatch', path }] });
    this.tool = tool;
    this.path = path;
    this.name = 'AgenticReferenceInvalidError';
  }
}
