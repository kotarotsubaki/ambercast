/** Defines the classified failure emitted when fail-closed replay lacks grounding. */

import { AmbercastError } from './types.js';
import type { GroundingMissReason } from './grounding-miss-reason.js';
import type { FingerprintNameSlot } from '../ir/schema.js';

/** Distinguishes an absent grounding entry from a trace that cannot be replayed safely. */
export type GroundingUnresolvedReason = 'missing' | 'recoverable-miss' | 'no-candidate' | 'ambiguous' | 'proposal-rejected' | 'candidate-changed';

/**
 * Reports a grounding miss that prevents an AI or element step from continuing safely.
 *
 * The typed details preserve the case-local diagnostic required by reports and
 * prevent call sites from collapsing an absent entry and a recoverable trace
 * miss into an unstructured message.
 *
 * The optional suggestedFix gives report consumers a closed vocabulary for
 * remediation based on local binding evidence. It carries no observed names
 * and does not participate in the binding decision. An absent or ambiguous
 * proposal retains its outcome even when guidance evidence is unavailable.
 * A proposal that cannot be matched uniquely carries the found outcome, role,
 * name, and rejection; an array of matches also carries its nonnegative integer
 * count, including zero, while an invalid snapshot carries no count.
 * Fingerprint or role rejection carries its rejection, and a candidate changed
 * during re-observation carries the verification miss reason. Those latter
 * failures include the found outcome, role, and name only for AI proposals,
 * never for candidates selected by quoted text. Other grounding misses retain
 * only the step identifier and reason. Recoverable stored misses retain
 * verification and, for known fingerprint differences, the difference kind;
 * only neighbor-name differences carry changedNames. Inapplicable keys are
 * omitted. Run owns these combinations because it has the binding evidence.
 * Report validation stays outside the core error.
 *
 * Proposal role and name retain the AI response values, including an empty
 * name, until report redaction masks resolved secrets and run-variable values.
 * The fixed suggestedFix key and value protect the remediation vocabulary
 * from redaction collisions. A collision in reason can invalidate the report
 * details and cause them to be dropped.
 */
export class GroundingUnresolvedError extends AmbercastError {
  readonly kind = 'grounding-unresolved' as const;

  constructor(
    message: string,
    details: {
      readonly stepId: string;
      readonly reason: GroundingUnresolvedReason;
      readonly proposalOutcome?: 'none' | 'ambiguous' | 'found';
      readonly proposalRole?: string;
      readonly proposalName?: string;
      readonly proposalMatchCount?: number;
      readonly rejection?: 'not-unique' | 'snapshot-invalid' | 'fingerprint-unavailable' | 'role-mismatch';
      readonly verification?: GroundingMissReason;
      readonly difference?: 'neighbor-names' | 'structure';
      readonly changedNames?: readonly [FingerprintNameSlot, ...FingerprintNameSlot[]];
      readonly suggestedFix?: 'make-target-unique' | 'specify-element-kind' | 'check-page-state';
    },
    options?: { cause?: unknown },
  ) {
    super(message, details, options);
  }
}
