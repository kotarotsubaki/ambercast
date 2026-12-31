import { describe, expect, it } from 'vitest';
import { formatRepairChangeLine, repairExplanationSentence } from '#core/report-format/repair-proposal.js';

describe('TEST-380-E8 fixed proposal copy', () => {
  it.each([
    ['no-accepted-change', 'no change was accepted'],
    ['proposal-unavailable', 'the change summary is unavailable'],
    ['partial-apply-failed', 'the remaining planned changes were not applied'],
    ['apply-failed', 'the changes could not be written'],
    ['declined', 'the changes were declined'],
    ['interrupted', 'interrupted before applying'],
    ['not-eligible', 'no change was eligible to apply'],
    ['changes-available', undefined],
    ['provider-rationale-sentinel', undefined],
  ])('renders explanation %s as fixed copy', (code, expected) => {
    expect(repairExplanationSentence(code)).toBe(expected);
  });

  it.each([
    [{ kind: 'grounding-update', changeFacets: ['entry-added'] }, 'grounding-update (grounding): entry-added'],
    [{ kind: 'trace-update', changeFacets: ['entry-removed'] }, 'trace-update (grounding): entry-removed'],
    [{ kind: 'grounding-update', changeFacets: ['entry-value-changed'] }, 'grounding-update (grounding): entry-value-changed'],
    [{ kind: 'grounding-update', changeFacets: ['target-mapping-changed'] }, 'grounding-update (grounding): target-mapping-changed'],
    [{ kind: 'trace-update', stepId: 'verify', changeFacets: ['trace-mapping-changed'] }, 'trace-update verify (grounding): trace-mapping-changed'],
    [{ kind: 'step-replacement', stepId: 'login\n\u001b', changeFacets: ['action-kind-changed'] }, 'step-replacement login\\n\\u001b (plan): action-kind-changed'],
    [{ kind: 'step-replacement', stepId: 'verify', changeFacets: ['assertion-changed'] }, 'step-replacement verify (plan): assertion-changed'],
    [{ kind: 'step-replacement', stepId: 'login', changeFacets: ['action-argument-changed'] }, 'step-replacement login (plan): action-argument-changed'],
    [{ kind: 'plan-regeneration', changeFacets: ['step-content-changed'] }, 'plan-regeneration (plan): step-content-changed'],
    [{ kind: 'plan-regeneration', changeFacets: ['step-added'] }, 'plan-regeneration (plan): step-added'],
    [{ kind: 'plan-regeneration', changeFacets: ['step-removed'] }, 'plan-regeneration (plan): step-removed'],
    [{ kind: 'plan-regeneration', changeFacets: ['step-order-changed'] }, 'plan-regeneration (plan): step-order-changed'],
    [{ kind: 'grounding-update', changeFacets: ['entry-value-changed', 'target-mapping-changed'] }, 'grounding-update (grounding): entry-value-changed, target-mapping-changed'],
    [{ kind: 'grounding-update', changeFacets: ['target-mapping-changed', 'entry-value-changed'] }, 'grounding-update (grounding): target-mapping-changed, entry-value-changed'],
    [{ kind: 'plan-regeneration', changeFacets: ['step-added', 'step-order-changed'] }, 'plan-regeneration (plan): step-added, step-order-changed'],
  ] as const)('renders safe structural fields for %j', (shape, expected) => {
    const privateValue = 'locator-snapshot-provider-sentinel';
    const input = { ...shape, before: privateValue, after: privateValue, targetArtifact: '/private/' + privateValue };
    const line = formatRepairChangeLine(input);
    expect(line).toBe(expected);
    expect(line).not.toContain(privateValue);
    expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });
});
