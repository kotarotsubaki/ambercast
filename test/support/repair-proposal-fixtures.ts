export const noAcceptedRepair = { application: 'none', changes: [], explanationCode: 'no-accepted-change' } as const;
export const unavailableAppliedRepair = { application: 'applied', changes: [], explanationCode: 'proposal-unavailable' } as const;

const omitted = { availability: 'omitted', reason: 'unavailable' } as const;

export const loginGroundingChange = {
  kind: 'grounding-update',
  targetArtifact: 'tests/login.ambercast.grounding.json',
  reasonCode: 'grounding-mismatch',
  before: omitted,
  after: omitted,
  changeFacets: ['entry-value-changed', 'target-mapping-changed'],
} as const;

export const loginReplacement = {
  kind: 'step-replacement',
  targetArtifact: 'tests/login.ambercast.plan.json',
  stepId: 'start',
  reasonCode: 'step-failure',
  before: omitted,
  after: omitted,
  changeFacets: ['action-argument-changed'],
} as const;
