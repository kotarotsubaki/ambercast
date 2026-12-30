import { describe, expect, it } from 'vitest';
import { computePlanDigest } from '#core/ir/digest.js';
import { AiGroundingEntry, GroundingDocument, GROUNDING_SCHEMA_VERSION, PlanDocument, Step } from '#core/ir/schema.js';
import { buildProposalChanges, buildRepairProposal } from '#usecases/heal-proposal.js';
import { createScenario, FINGERPRINT, groundingEntry, REPAIRED_SUBMIT, SUBMIT } from '../../support/heal-scenario.js';

const planFile = 'tests/login.ambercast.plan.json';
const groundingFile = 'tests/login.ambercast.grounding.json';
const omitted = { availability: 'omitted', reason: 'unavailable' };
const available = (summary: object) => ({ availability: 'available', summary });
const navigate = (id: string, url = '/literal-sentinel') => Step.parse({ id, kind: 'action', target: 'web', action: 'navigate', url });
const assertion = (id: string, text = 'assertion-sentinel') => Step.parse({ id, kind: 'assert', target: 'web', check: 'text-visible', text });
const ai = (id: string) => Step.parse({
  id, kind: 'ai', target: 'web', instruction: 'instruction-sentinel',
  instructionCoverage: [{ id: 'verified', kind: 'success', sourceSpan: { startLine: 3, endLine: 3, startColumn: 1, endColumn: 56 } }],
});
const trace = (text: string) => AiGroundingEntry.parse({
  kind: 'ai', trace: { events: [], verification: [{ type: 'assert', check: 'text-visible', text }] },
});
const groundingChange = {
  kind: 'grounding-update', targetArtifact: groundingFile, reasonCode: 'grounding-mismatch',
  before: omitted, after: omitted, changeFacets: ['entry-value-changed', 'target-mapping-changed'],
};
const replacement = (stepId: string, facet: string, before = omitted as object, after = omitted as object) => ({
  kind: 'step-replacement', stepId, targetArtifact: planFile, reasonCode: 'step-failure',
  before, after, changeFacets: [facet],
});
const regeneration = (changeFacets: string[], before = omitted as object, after = omitted as object) => ({
  kind: 'plan-regeneration', targetArtifact: planFile, reasonCode: 'plan-unusable', before, after, changeFacets,
});
const traceChange = (changeFacets: string[], before = omitted as object, after = omitted as object) => ({
  kind: 'trace-update', targetArtifact: groundingFile, reasonCode: 'trace-mismatch', before, after, changeFacets,
});

async function pair(
  beforeSteps: Step[],
  afterSteps: Step[],
  beforeEntries: GroundingDocument['entries'] = {},
  afterEntries: GroundingDocument['entries'] = {},
) {
  const { plan: template } = await createScenario();
  function artifacts(steps: Step[], entries: GroundingDocument['entries']) {
    const plan = PlanDocument.parse({ ...template, steps });
    const grounding = GroundingDocument.parse({ schemaVersion: GROUNDING_SCHEMA_VERSION, planDigest: computePlanDigest(plan), entries });
    return { plan: JSON.stringify(plan), grounding: JSON.stringify(grounding) };
  }
  return { planFile, groundingFile, fullRegeneration: false, before: artifacts(beforeSteps, beforeEntries), after: artifacts(afterSteps, afterEntries) };
}

describe('TEST-380-E1/E3 accepted artifact differences', () => {
  it('summarizes a Stage 1 locator-only update without exposing element values', async () => {
    const { plan } = await createScenario();
    const steps = plan.steps;
    const before = groundingEntry(SUBMIT, FINGERPRINT);
    const after = { ...before, locator: REPAIRED_SUBMIT };
    expect(buildProposalChanges(await pair(steps, steps, { 'click-submit': before }, { 'click-submit': after }))).toEqual([groundingChange]);
  });

  it('counts fingerprint-only changes without inventing a locator change', async () => {
    const { plan } = await createScenario();
    const before = groundingEntry(SUBMIT, FINGERPRINT);
    const after = groundingEntry(SUBMIT, { ...FINGERPRINT, hash: 'b'.repeat(64) });
    expect(buildProposalChanges(await pair(plan.steps, plan.steps, { 'click-submit': before }, { 'click-submit': after })))
      .toEqual([{ ...groundingChange, changeFacets: ['entry-value-changed'] }]);
  });

  it('counts added and removed element entries without counting an unchanged entry', async () => {
    const click = (id: string) => Step.parse({ id, kind: 'action', target: 'web', action: 'click',
      intent: { description: SUBMIT.name, roleHint: SUBMIT.role, sourceSpan: { startLine: 3, endLine: 3, startColumn: 8, endColumn: 14 } } });
    const steps = ['removed', 'added', 'also-added', 'unchanged'].map(click);
    const element = groundingEntry(SUBMIT, FINGERPRINT);
    const changes = buildProposalChanges(await pair(steps, steps, { removed: element, unchanged: element },
      { added: element, 'also-added': element, unchanged: element }));
    expect(changes).toEqual([{
      ...groundingChange,
      changeFacets: ['entry-added', 'entry-removed'],
      before: available({ changedEntryCount: 1 }), after: available({ changedEntryCount: 2 }),
    }]);
  });

  it.each([
    { label: 'addition only', beforeIds: [], afterIds: ['added'], facets: ['entry-added'],
      before: available({ changedEntryCount: 0 }), after: available({ changedEntryCount: 1 }) },
    { label: 'removal only', beforeIds: ['removed'], afterIds: [], facets: ['entry-removed'],
      before: available({ changedEntryCount: 1 }), after: available({ changedEntryCount: 0 }) },
    { label: 'id change only', beforeIds: ['removed'], afterIds: ['added'], facets: ['entry-added', 'entry-removed'],
      before: omitted, after: omitted },
  ])('summarizes grounding $label', async ({ beforeIds, afterIds, facets, before, after }) => {
    const { plan } = await createScenario();
    const steps = ['removed', 'added'].map(id => Step.parse({ ...plan.steps[0], id }));
    const element = groundingEntry(SUBMIT, FINGERPRINT);
    const beforeEntries = Object.fromEntries(beforeIds.map(id => [id, element]));
    const afterEntries = Object.fromEntries(afterIds.map(id => [id, element]));
    expect(buildProposalChanges(await pair(steps, steps, beforeEntries, afterEntries)))
      .toEqual([{ ...groundingChange, changeFacets: facets, before, after }]);
  });

  it('orders all four grounding facets for changes to four distinct ids', async () => {
    const { plan } = await createScenario();
    const steps = ['fingerprint', 'locator', 'removed', 'added'].map(id => Step.parse({ ...plan.steps[0], id }));
    const element = groundingEntry(SUBMIT, FINGERPRINT);
    const before = { fingerprint: element, locator: element, removed: element };
    const after = {
      fingerprint: groundingEntry(SUBMIT, { ...FINGERPRINT, hash: 'b'.repeat(64) }),
      locator: { ...element, locator: REPAIRED_SUBMIT },
      added: element,
    };
    expect(buildProposalChanges(await pair(steps, steps, before, after))).toEqual([{
      ...groundingChange,
      changeFacets: ['entry-added', 'entry-removed', 'entry-value-changed', 'target-mapping-changed'],
    }]);
  });

  it('ignores serialization and grounding header metadata', async () => {
    const steps = [navigate('start')];
    const input = await pair(steps, steps);
    const oldGrounding = JSON.parse(input.before.grounding);
    const afterPlan = PlanDocument.parse({ ...JSON.parse(input.after.plan), source: {
      inputsDigest: 'b'.repeat(64),
    } });
    const after = {
      plan: JSON.stringify(afterPlan, null, 2),
      grounding: JSON.stringify({ ...oldGrounding, schemaVersion: 4, planDigest: computePlanDigest(afterPlan) }, null, 2),
    };
    expect(buildProposalChanges({ ...input, after })).toEqual([]);
  });

  it('orders two replacements by plan position even when the ids sort differently', async () => {
    const before = [navigate('z-first'), assertion('a-second')];
    const after = [navigate('z-first', '/new-literal-sentinel'), assertion('a-second', 'new-assertion-sentinel')];
    expect(buildProposalChanges(await pair(before, after))).toEqual([
      replacement('z-first', 'action-argument-changed'),
      replacement('a-second', 'assertion-changed'),
    ]);
  });

  it('treats a change of check as a kind change and keeps non-action summaries omitted', async () => {
    const changed = Step.parse({ id: 'verify', target: 'web', kind: 'assert', check: 'url-matches', pattern: '/done' });
    expect(buildProposalChanges(await pair([assertion('verify')], [changed])))
      .toEqual([replacement('verify', 'action-kind-changed')]);
  });

  it('reports the different action discriminators on each side', async () => {
    const { plan } = await createScenario();
    const click = plan.steps[0]!;
    expect(buildProposalChanges(await pair([navigate(click.id)], [click])))
      .toEqual([replacement(click.id, 'action-kind-changed', available({ actionKinds: ['navigate'] }), available({ actionKinds: ['click'] }))]);
  });

  it('classifies a change of AI instruction as step content and hides both instructions', async () => {
    const old = ai('think');
    const changed = Step.parse({ ...old, instruction: 'other-instruction-sentinel' });
    expect(buildProposalChanges(await pair([old], [changed]))).toEqual([replacement('think', 'step-content-changed')]);
  });

  it('uses the final regeneration once, even when an intermediate replacement changed a common id', async () => {
    const before = [navigate('start'), assertion('verify'), navigate('removed')];
    const after = [assertion('verify', 'final-text-sentinel'), navigate('start'), navigate('added'), navigate('also-added')];
    const input = await pair(before, after);
    expect(buildProposalChanges({ ...input, fullRegeneration: true })).toEqual([
      regeneration(['step-added', 'step-removed', 'step-order-changed', 'step-content-changed'], available({ stepCount: 3 }), available({ stepCount: 4 })),
    ]);
  });

  it('distinguishes same-id content-only, id-only, and identical regeneration', async () => {
    const before = [navigate('start')];
    const contentOnly = await pair(before, [navigate('start', '/changed')]);
    const idOnly = await pair(before, [navigate('renamed')]);
    const identical = await pair(before, before);
    expect.soft(buildProposalChanges({ ...contentOnly, fullRegeneration: true })).toEqual([regeneration(['step-content-changed'])]);
    expect.soft(buildProposalChanges({ ...idOnly, fullRegeneration: true })).toEqual([regeneration(['step-added', 'step-removed'])]);
    expect(buildProposalChanges({ ...identical, fullRegeneration: true })).toEqual([]);
  });

  it('reports a single retrace after the plan changes and element grounding', async () => {
    const { plan } = await createScenario();
    const steps = [navigate('start'), ...plan.steps, ai('retrace')];
    const before = { 'click-submit': groundingEntry(SUBMIT, FINGERPRINT), retrace: trace('old-trace-sentinel') };
    const after = { 'click-submit': { ...before['click-submit'], locator: REPAIRED_SUBMIT }, retrace: trace('new-trace-sentinel') };
    expect(buildProposalChanges(await pair(steps, [navigate('start', '/changed'), ...steps.slice(1)], before, after))).toEqual([
      replacement('start', 'action-argument-changed'), groundingChange,
      { ...traceChange(['trace-mapping-changed']), stepId: 'retrace' },
    ]);
  });

  const element = groundingEntry(SUBMIT, FINGERPRINT);
  const aiTrace = trace('trace-sentinel');
  it.each([
    { before: element, after: aiTrace },
    { before: aiTrace, after: element },
  ])('classifies a same-id $before.kind to $after.kind swap exclusively as trace', async ({ before, after }) => {
    const id = 'click-submit';
    const steps = [ai(id)];
    expect(buildProposalChanges(await pair(steps, steps, { [id]: before }, { [id]: after }))).toEqual([
      { ...traceChange(['trace-mapping-changed']), stepId: id },
    ]);
  });

  it('counts changed trace entries independently on each side and orders all applicable facets', async () => {
    const steps = [ai('retained'), ai('removed'), ai('added'), ai('also-added'), ai('unchanged')];
    const before = { retained: trace('old'), removed: trace('gone'), unchanged: trace('same') };
    const after = { retained: trace('new'), added: trace('one'), 'also-added': trace('two'), unchanged: trace('same') };
    expect(buildProposalChanges(await pair(steps, steps, before, after))).toEqual([
      traceChange(['entry-added', 'entry-removed', 'trace-mapping-changed'], available({ mappedStepCount: 2 }), available({ mappedStepCount: 3 })),
    ]);
  });

  it('omits the step id for removal of a lone orphan trace', async () => {
    const steps = [navigate('start')];
    expect(buildProposalChanges(await pair(steps, steps, { orphan: trace('gone') }, {}))).toEqual([
      traceChange(['entry-removed'], available({ mappedStepCount: 1 }), available({ mappedStepCount: 0 })),
    ]);
  });
});

describe('TEST-380-E4 settlement', () => {
  function evidence() {
    const valid = [replacement('start', 'action-argument-changed'), groundingChange];
    return valid as unknown as NonNullable<Parameters<typeof buildRepairProposal>[1]>;
  }

  it.each([
    ['preview-only', 'planned', 'changes-available', true],
    ['applied', 'applied', 'changes-available', true],
    ['apply-failed', 'none', 'apply-failed', false],
    ['declined', 'none', 'declined', false],
    ['not-applied-interrupted', 'none', 'interrupted', false],
    ['no-artifact-change', 'none', 'no-accepted-change', false],
    ['not-eligible', 'none', 'no-accepted-change', false],
  ] as const)('maps %s by settlement', (application, projected, explanationCode, includesChanges) => {
    const changes = evidence();
    expect(buildRepairProposal({ application }, changes)).toEqual({
      application: projected, explanationCode, changes: includesChanges ? changes : [],
    });
  });

  it.each([true, false])('keeps the partial settlement when plan evidence exists: %s', planChanged => {
    const changes = evidence();
    expect(buildRepairProposal({ application: 'partially-applied', written: ['plan'] }, planChanged ? changes : changes.slice(1)))
      .toEqual({ application: 'partially-applied', explanationCode: 'partial-apply-failed', changes: planChanged ? changes.slice(0, 1) : [] });
  });

  it.each(['applied', 'preview-only'] as const)('preserves %s with missing, empty, or invalid evidence', application => {
    const invalid = [{ ...groundingChange, reasonCode: 'trace-mismatch' }] as unknown as ReturnType<typeof evidence>;
    for (const changes of [undefined, [], invalid]) {
      expect.soft(buildRepairProposal({ application }, changes)).toEqual({
        application: application === 'applied' ? 'applied' : 'planned', explanationCode: 'proposal-unavailable', changes: [],
      });
    }
  });

  it('preserves a settled application when assembling the proposal throws', () => {
    const changes = evidence();
    const erroring = changes.map(change => new Proxy(change, {
      get() { throw new TypeError('failure while reading proposal evidence'); },
    }));
    expect(buildRepairProposal({ application: 'applied' }, erroring)).toEqual({
      application: 'applied', changes: [], explanationCode: 'proposal-unavailable',
    });
  });
});
