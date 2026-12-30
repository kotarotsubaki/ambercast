import { escapeControlChars } from './control-chars.js';

export type RepairChangeFacet =
  | 'entry-added'
  | 'entry-removed'
  | 'entry-value-changed'
  | 'target-mapping-changed'
  | 'trace-mapping-changed'
  | 'action-kind-changed'
  | 'assertion-changed'
  | 'action-argument-changed'
  | 'step-content-changed'
  | 'step-added'
  | 'step-removed'
  | 'step-order-changed';

export interface RepairChangeLine {
  readonly kind: 'grounding-update' | 'step-replacement' | 'plan-regeneration' | 'trace-update';
  readonly stepId?: string | undefined;
  readonly changeFacets: readonly RepairChangeFacet[];
}

/**
 * Formats a single change for both approval and the completed report.
 *
 * @param change - The change kind, optional step id and ordered facets.
 * @returns A line with a plan or grounding label and verbatim facet identifiers.
 *
 * @remarks
 * Join facet identifiers with a comma and a space in their supplied order so
 * readers can match the terminal output to the JSON using the same words.
 * The kind determines the artifact label, so this surface needs no artifact
 * path or raw evidence.
 * Escape control characters in the step id to keep the description on one
 * terminal line.
 */
export function formatRepairChangeLine(change: RepairChangeLine): string {
  const label = change.kind === 'grounding-update' || change.kind === 'trace-update'
    ? 'grounding'
    : 'plan';

  const stepIdPart = change.stepId !== undefined
    ? ' ' + escapeControlChars(change.stepId)
    : '';

  const facets = change.changeFacets.join(', ');

  return `${change.kind}${stepIdPart} (${label}): ${facets}`;
}

/**
 * Looks up the human explanation for a proposal outcome.
 *
 * @param explanationCode - The report's closed explanation code.
 * @returns Fixed copy when the outcome warrants a separate explanation.
 *
 * @remarks
 * The rendered changes already explain ordinary success. Unrecognized codes
 * carry no user-facing text through this boundary.
 */
export function repairExplanationSentence(explanationCode: string): string | undefined {
  switch (explanationCode) {
    case 'no-accepted-change':
      return 'no change was accepted';
    case 'proposal-unavailable':
      return 'the change summary is unavailable';
    case 'partial-apply-failed':
      return 'the remaining planned changes were not applied';
    case 'apply-failed':
      return 'the changes could not be written';
    case 'declined':
      return 'the changes were declined';
    case 'interrupted':
      return 'interrupted before applying';
    case 'not-eligible':
      return 'no change was eligible to apply';
    default:
      return undefined;
  }
}
