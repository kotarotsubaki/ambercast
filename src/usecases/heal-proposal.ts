import { toCanonicalArtifactText } from '#core/ir/canonical-json.js';
import { PlanDocument, readGroundingDocument, type JsonValueT, type ReadGroundingDocument, type Step } from '#core/ir/schema.js';
import { PreFinalizationRepairProposal, type HealApplication, type RepairChange, RepairProposal } from '#report/schema.js';
export { RepairProposal };

export type { RepairChange };

export interface HealArtifactTexts {
  readonly plan: string;
  readonly grounding: string;
}

export interface ProposalDiffInput {
  readonly planFile: string;
  readonly groundingFile: string;
  readonly fullRegeneration: boolean;
  readonly before: HealArtifactTexts;
  readonly after: HealArtifactTexts;
}

export type ProposalArtifact = 'plan' | 'grounding';

export type ProposalSettlement =
  | { readonly application: Exclude<HealApplication, 'partially-applied'> }
  | { readonly application: 'partially-applied'; readonly written: readonly [ProposalArtifact, ...ProposalArtifact[]] };

type Facet = RepairChange['changeFacets'][number];
type Entry = ReadGroundingDocument['entries'][string];
type EntryDelta = { id: string; before: Entry | undefined; after: Entry | undefined };

const omitted = { availability: 'omitted', reason: 'unavailable' } as const;

function same(before: object | undefined, after: object | undefined): boolean {
  if (before === undefined || after === undefined) return before === after;
  return toCanonicalArtifactText(before as JsonValueT) === toCanonicalArtifactText(after as JsonValueT);
}

function summaries<T extends object>(before: T | undefined, after: T | undefined) {
  const summary = (value: T | undefined) => value === undefined
    ? omitted
    : { availability: 'available' as const, summary: value };
  return same(before, after)
    ? { before: omitted, after: omitted }
    : { before: summary(before), after: summary(after) };
}

function actionSummary(step: Step): { actionKinds: [Extract<Step, { kind: 'action' }>['action']] } | undefined {
  return step.kind === 'action' ? { actionKinds: [step.action] } : undefined;
}

function replacementFacet(before: Step, after: Step): Facet {
  if (before.kind !== after.kind) return 'action-kind-changed';
  switch (before.kind) {
    case 'action':
      return after.kind === 'action' && before.action === after.action
        ? 'action-argument-changed'
        : 'action-kind-changed';
    case 'assert':
      return after.kind === 'assert' && before.check === after.check
        ? 'assertion-changed'
        : 'action-kind-changed';
    default:
      return 'step-content-changed';
  }
}

function regenerationFacets(before: readonly Step[], after: readonly Step[]): Facet[] {
  const beforeById = new Map(before.map(step => [step.id, step]));
  const afterById = new Map(after.map(step => [step.id, step]));
  const commonBefore = before.filter(step => afterById.has(step.id));
  const commonAfter = after.filter(step => beforeById.has(step.id));
  const facets: Facet[] = [];
  if (commonAfter.length < after.length) facets.push('step-added');
  if (commonBefore.length < before.length) facets.push('step-removed');
  if (commonBefore.some((step, index) => step.id !== commonAfter[index]?.id)) facets.push('step-order-changed');
  if (commonBefore.some(step => !same(step, afterById.get(step.id)))) facets.push('step-content-changed');
  return facets;
}

function changedEntries(before: ReadGroundingDocument['entries'], after: ReadGroundingDocument['entries']): EntryDelta[] {
  const beforeById = new Map(Object.entries(before));
  const afterById = new Map(Object.entries(after));
  const differences: EntryDelta[] = [];
  for (const id of new Set([...beforeById.keys(), ...afterById.keys()])) {
    const oldEntry = beforeById.get(id);
    const newEntry = afterById.get(id);
    if (!same(oldEntry, newEntry)) differences.push({ id, before: oldEntry, after: newEntry });
  }
  return differences;
}

function involvesTrace({ before, after }: EntryDelta): boolean {
  return before?.kind === 'ai' || after?.kind === 'ai';
}

function entryFacets(entries: readonly EntryDelta[], mappingFacet: 'entry-value-changed' | 'trace-mapping-changed'): Facet[] {
  const facets: Facet[] = [];
  if (entries.some(({ before }) => before === undefined)) facets.push('entry-added');
  if (entries.some(({ after }) => after === undefined)) facets.push('entry-removed');
  if (entries.some(({ before, after }) => before !== undefined && after !== undefined)) facets.push(mappingFacet);
  return facets;
}

/**
 * Summarizes the accepted artifact delta in flush order.
 *
 * @param input - Validated starting texts and the final buffered texts for one case.
 * @returns Closed-vocabulary changes with counts and action kinds where informative.
 *
 * @remarks
 * Read both versions with the same artifact readers so a change in serialization
 * does not become a repair. Compare the complete ordered step lists for an
 * accepted regeneration and match common steps by id for its facets. Otherwise,
 * the stable step id sequence allows individual replacements in plan order.
 * This comparison excludes intermediate attempts that a later repair supersedes.
 *
 * Group changed grounding entries by whether either side contains an AI trace.
 * These groups follow plan changes, with element grounding first. Count only
 * changed entries present on each respective side and ignore document metadata.
 * A trace group identifies a step only when its sole changed entry belongs to
 * a step on a side that contains the entry.
 *
 * Grounding, trace and regeneration facets include every applicable code in
 * order. For grounding, use entry-added, entry-removed, entry-value-changed
 * and target-mapping-changed (when an element locator differs). For trace,
 * use entry-added, entry-removed and trace-mapping-changed (when an entry
 * differs across both sides). For regeneration, use step-added,
 * step-removed, step-order-changed and step-content-changed for added ids,
 * removed ids, reordered common ids and differing content under a common id.
 * A replacement uses exactly one facet. A different kind, action or check
 * takes precedence as action-kind-changed, followed by assertion-changed for
 * assertions, action-argument-changed for actions and step-content-changed
 * for other steps.
 *
 * On each side, grounding's changedEntryCount and trace's mappedStepCount
 * count only changed entries present on that side. Regeneration's stepCount
 * counts all steps on that side. Replacement's actionKinds is [action] for
 * action steps. A non-action step has the summary
 * { availability: 'omitted', reason: 'unavailable' }. Use that same form for
 * both sides of any change whose summaries would otherwise be equal.
 *
 * @throws If the artifact texts cannot be read or compared.
 */
export function buildProposalChanges(input: ProposalDiffInput): RepairChange[] {
  const beforeSteps = PlanDocument.parse(JSON.parse(input.before.plan)).steps;
  const afterSteps = PlanDocument.parse(JSON.parse(input.after.plan)).steps;
  const beforeGrounding = readGroundingDocument(JSON.parse(input.before.grounding));
  const afterGrounding = readGroundingDocument(JSON.parse(input.after.grounding));
  const changes: RepairChange[] = [];

  if (input.fullRegeneration) {
    const changeFacets = regenerationFacets(beforeSteps, afterSteps);
    if (changeFacets.length > 0) {
      changes.push({
        kind: 'plan-regeneration',
        targetArtifact: input.planFile,
        reasonCode: 'plan-unusable',
        changeFacets,
        ...summaries({ stepCount: beforeSteps.length }, { stepCount: afterSteps.length }),
      });
    }
  } else {
    if (beforeSteps.length !== afterSteps.length) {
      throw new Error('Step replacements require a stable step id sequence.');
    }
    for (const [index, before] of beforeSteps.entries()) {
      const after = afterSteps[index];
      if (after?.id !== before.id) {
        throw new Error('Step replacements require a stable step id sequence.');
      }
      if (same(before, after)) continue;
      changes.push({
        kind: 'step-replacement',
        targetArtifact: input.planFile,
        reasonCode: 'step-failure',
        stepId: before.id,
        changeFacets: [replacementFacet(before, after)],
        ...summaries(actionSummary(before), actionSummary(after)),
      });
    }
  }

  const entries = changedEntries(beforeGrounding.entries, afterGrounding.entries);
  const elements = entries.filter(entry => !involvesTrace(entry));
  const traces = entries.filter(involvesTrace);

  if (elements.length > 0) {
    const changeFacets = entryFacets(elements, 'entry-value-changed');
    if (elements.some(({ before, after }) =>
      before?.kind === 'element' && after?.kind === 'element' && !same(before.locator, after.locator))) {
      changeFacets.push('target-mapping-changed');
    }
    changes.push({
      kind: 'grounding-update',
      targetArtifact: input.groundingFile,
      reasonCode: 'grounding-mismatch',
      changeFacets,
      ...summaries(
        { changedEntryCount: elements.filter(entry => entry.before !== undefined).length },
        { changedEntryCount: elements.filter(entry => entry.after !== undefined).length },
      ),
    });
  }

  if (traces.length > 0) {
    const single = traces.length === 1 ? traces[0] : undefined;
    const stepId = single && (
      (single.before !== undefined && beforeSteps.some(step => step.id === single.id))
      || (single.after !== undefined && afterSteps.some(step => step.id === single.id))
    ) ? single.id : undefined;
    changes.push({
      kind: 'trace-update',
      targetArtifact: input.groundingFile,
      reasonCode: 'trace-mismatch',
      ...(stepId === undefined ? {} : { stepId }),
      changeFacets: entryFacets(traces, 'trace-mapping-changed'),
      ...summaries(
        { mappedStepCount: traces.filter(entry => entry.before !== undefined).length },
        { mappedStepCount: traces.filter(entry => entry.after !== undefined).length },
      ),
    });
  }
  return changes;
}

const noChangesExplanation = {
  'apply-failed': 'apply-failed',
  declined: 'declined',
  'not-applied-interrupted': 'interrupted',
  'no-artifact-change': 'no-accepted-change',
  'not-eligible': 'no-accepted-change',
} as const;

const artifactByChangeKind = {
  'step-replacement': 'plan',
  'plan-regeneration': 'plan',
  'grounding-update': 'grounding',
  'trace-update': 'grounding',
} as const;

/**
 * Projects settlement and its available evidence into a case proposal.
 *
 * @param settlement - The application outcome and, for a partial write, the persisted artifacts.
 * @param changes - The measured delta, if it could be computed.
 * @returns A proposal that always preserves the settled application.
 *
 * @remarks
 * Preview-only describes planned changes. Applied describes persisted
 * changes. Both use changes-available for a valid, nonempty delta.
 * Partially-applied includes only changes to written artifacts and uses
 * partial-apply-failed.
 *
 * Apply-failed, declined and not-applied-interrupted return empty changes
 * with apply-failed, declined and interrupted, respectively. No-artifact-change
 * and not-eligible return empty changes with no-accepted-change. Not-eligible
 * is reserved for unresolved rows, which have no commit capability.
 *
 * For a proposal that describes planned or persisted changes, a missing
 * delta or an empty delta after filtering makes the summary unavailable.
 * On any assembly or validation failure, return the settled application
 * with empty changes and proposal-unavailable. After a partial write, use
 * partial-apply-failed even when no summary survives. This case-local
 * fallback keeps summary failure from affecting envelope assembly.
 */
export function buildRepairProposal(settlement: ProposalSettlement, changes: readonly RepairChange[] | undefined): RepairProposal {
  const outcome = settlement.application;
  if (outcome !== 'applied' && outcome !== 'preview-only' && outcome !== 'partially-applied') {
    return { application: 'none', changes: [], explanationCode: noChangesExplanation[outcome] };
  }

  const application = outcome === 'preview-only' ? 'planned' : outcome;
  const fallback: RepairProposal = {
    application,
    changes: [],
    explanationCode: outcome === 'partially-applied' ? 'partial-apply-failed' : 'proposal-unavailable',
  };
  try {
    const persisted = settlement.application === 'partially-applied'
      ? changes?.filter(change => settlement.written.includes(artifactByChangeKind[change.kind]))
      : changes;
    if (!persisted?.length) return fallback;

    const proposal = PreFinalizationRepairProposal.safeParse({
      application,
      changes: persisted,
      explanationCode: outcome === 'partially-applied' ? 'partial-apply-failed' : 'changes-available',
    });
    return proposal.success ? proposal.data : fallback;
  } catch {
    return fallback;
  }
}
