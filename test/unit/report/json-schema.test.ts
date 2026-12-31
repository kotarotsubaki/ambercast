import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { getReportJsonSchema } from '#report/json-schema.js';
import { REPORT_SCHEMA_VERSION, AiResponseIssueCode, ReportEnvelope } from '#report/schema.js';
import { STORAGE_STATE_DIAGNOSTICS, storageStateReportError } from '../../support/storage-state-report-contract.js';
import { loginGroundingChange, loginReplacement, noAcceptedRepair } from '../../support/repair-proposal-fixtures.js';

describe('issue 754 public schema parity', () => {
  const validate = new Ajv2020({ strict: true }).compile(getReportJsonSchema());
  function document(error: unknown) {
    return { ...reportEnvelopeFields, command: 'run', reportPersistence: 'not-attempted',
      summary: { total: 1, passed: 0, failed: 0, errored: 1, skipped: 0 }, errors: [error],
      results: [{ id: 'case-a', file: 'case.test.md', planFile: 'case.ambercast.plan.json',
        status: 'error', durationMs: 1, aiCalls: 0, steps: [], sessions: {}, explanation: 'State unavailable.' }] };
  }
  it.each(STORAGE_STATE_DIAGNOSTICS)('accepts case-scoped $reason in both schemas', ({ reason }) => {
    const value = document(storageStateReportError(reason));
    expect.soft(ReportEnvelope.safeParse(value).success).toBe(true);
    expect.soft(validate(value), JSON.stringify(validate.errors)).toBe(true);
  });
  it.each([
    { reason: 'expired', target: 'member' }, { reason: 'missing' },
    { reason: 'missing', target: 'member', path: '/marker-state-path-xyz' },
    { reason: 'missing', target: 'member', contents: 'marker-cookie-value-xyz' },
  ])('rejects invalid details independently: %j', details => {
    const value = document({ ...storageStateReportError('missing'), details });
    expect(ReportEnvelope.safeParse(value).success).toBe(false);
    expect(validate(value)).toBe(false);
  });
  it('rejects run scope in both schemas', () => {
    const { caseId: _caseId, ...error } = storageStateReportError('missing');
    const value = document({ ...error, scope: 'run' });
    expect(ReportEnvelope.safeParse(value).success).toBe(false);
    expect(validate(value)).toBe(false);
  });
  it('accepts the target-only run warning in the public schema', () => {
    const value = document(storageStateReportError('missing'));
    const warning = { kind: 'storage-state-unverified', target: 'member' };
    const withWarning = { ...value, errors: [], results: [{ ...value.results[0], warnings: [warning] }] };
    expect.soft(ReportEnvelope.safeParse(withWarning).success).toBe(true);
    expect.soft(validate(withWarning), JSON.stringify(validate.errors)).toBe(true);
  });
  it.each([
    { kind: 'storage-state-unverified' },
    { kind: 'storage-state-unverified', target: 'member', path: '/marker-state-path-xyz' },
    { kind: 'storage-state-unverified', target: 'member', reason: 'expired' },
  ])('rejects malformed public warning %j', warning => {
    const value = document(storageStateReportError('missing'));
    const withWarning = { ...value, errors: [], results: [{ ...value.results[0], warnings: [warning] }] };
    expect(ReportEnvelope.safeParse(withWarning).success).toBe(false);
    expect(validate(withWarning)).toBe(false);
  });
});

const REPORT_METADATA = {
  $id: 'https://kotarotsubaki.github.io/ambercast/schemas/report.v3.schema.json',
  title: 'ambercast report schema v3.0',
  description: 'Zod schema for the complete versioned output of a reporting command.',
} as const;

const reportEnvelopeFields = {
  schemaVersion: REPORT_SCHEMA_VERSION,
  startedAt: '2026-09-08T12:34:56Z',
  durationMs: 1,
  summary: { total: 1, passed: 1, failed: 0, errored: 0, skipped: 0 },
  errors: [],
} as const;

describe('TEST-380-D / E7 repair proposal schema parity', () => {
  const validate = new Ajv2020({ strict: true }).compile(getReportJsonSchema());
  const row = {
    id: 'login', file: 'tests/login.test.md', planFile: 'tests/login.ambercast.plan.json',
    status: 'completed', repairOutcome: 'healed', application: 'preview-only', stopReason: 'settled',
    durationMs: 1, aiCalls: 0, steps: [], sessions: {}, explanation: 'The repair succeeded.',
  };
  const proposal = { application: 'planned', explanationCode: 'changes-available', changes: [loginReplacement, loginGroundingChange] };
  function document(result: unknown, schemaVersion = '3.16') {
    return { ...reportEnvelopeFields, schemaVersion, command: 'heal', results: [result] };
  }
  function parity(value: unknown, accepted: boolean) {
    const parsed = ReportEnvelope.safeParse(value);
    expect.soft(parsed.success).toBe(accepted);
    expect.soft(validate(value), JSON.stringify(validate.errors)).toBe(accepted);
    if (accepted && parsed.success) expect(parsed.data).toEqual(value);
  }

  it('accepts the four kinds in a 3.16 report with tagged summaries', () => {
    const { stepId: _stepId, ...planFields } = loginReplacement;
    parity(document({ ...row, repairProposal: { ...proposal, changes: [
      ...proposal.changes,
      { ...planFields, kind: 'plan-regeneration', reasonCode: 'plan-unusable',
        changeFacets: ['step-added'], before: { availability: 'available', summary: { stepCount: 1 } },
        after: { availability: 'available', summary: { stepCount: 2 } } },
      { ...loginGroundingChange, kind: 'trace-update', reasonCode: 'trace-mismatch', stepId: 'start',
        changeFacets: ['trace-mapping-changed'], before: { availability: 'omitted', reason: 'unsafe' } },
    ] } }), true);
  });

  it.each([
    ['healed', 'preview-only'], ['partially-healed', 'preview-only'],
    ['unresolved', 'not-eligible'], ['no-changes-needed', 'no-artifact-change'],
  ] as const)('requires a proposal on a completed %s row', (repairOutcome, application) => {
    const completed = { ...row, repairOutcome, application };
    const repairProposal = application === 'preview-only' ? proposal : noAcceptedRepair;
    parity(document({ ...completed, repairProposal }), true);
    parity(document(completed), false);
  });

  it.each(['listed', 'skipped'] as const)('rejects a proposal on a %s row', status => {
    const identity = { id: row.id, file: row.file, status };
    parity(document(identity), true);
    parity(document({ ...identity, repairProposal: noAcceptedRepair }), false);
  });

  it('rejects 3.15 as a strict current-version report', () => {
    parity(document({ ...row, repairProposal: proposal }), true);
    parity(document({ ...row, repairProposal: proposal }, '3.15'), false);
  });

  it.each([
    ['wrong reason', { reasonCode: 'trace-mismatch' }],
    ['wrong tagged summary', { before: { availability: 'available', summary: { mappedStepCount: 1 } } }],
    ['negative count', { before: { availability: 'available', summary: { changedEntryCount: -1 } } }],
    ['fractional count', { before: { availability: 'available', summary: { changedEntryCount: 1.5 } } }],
    ['unallowlisted literal', { after: { availability: 'available', summary: { changedEntryCount: 1, locator: 'literal-sentinel' } } }],
    ['unknown omission', { before: { availability: 'omitted', reason: 'provider-sentinel' } }],
    ['null summary', { before: null }],
    ['absolute selector', { targetArtifact: '/private/tests/login.ambercast.grounding.json' }],
    ['traversal selector', { targetArtifact: 'tests/../login.ambercast.grounding.json' }],
    ['drive-qualified absolute selector', { targetArtifact: String.raw`C:\tests\login.ambercast.grounding.json` }],
    ['UNC selector', { targetArtifact: String.raw`\\server\share\login.ambercast.grounding.json` }],
    ['backslash traversal selector', { targetArtifact: String.raw`tests\..\login.ambercast.grounding.json` }],
    ['inapplicable optional field', { stepId: 'start' }],
    ['empty facets', { changeFacets: [] }],
    ['unknown facet', { changeFacets: ['unknown-facet'] }],
  ])('rejects a grounding change with %s', (_label, override) => {
    parity(document({ ...row, repairProposal: proposal }), true);
    parity(document({ ...row, repairProposal: { ...proposal, changes: [{ ...loginGroundingChange, ...override }] } }), false);
  });

  it('accepts the common closed facet enum independently of the producer classification', () => {
    parity(document({ ...row, repairProposal: { ...proposal, changes: [{ ...loginGroundingChange, changeFacets: [
      'entry-added', 'entry-removed', 'entry-value-changed', 'target-mapping-changed',
      'action-kind-changed', 'action-argument-changed', 'assertion-changed', 'step-added',
      'step-removed', 'step-order-changed', 'step-content-changed', 'trace-mapping-changed',
    ] }] } }), true);
  });

  it('requires a step id and an ActionAst discriminator for a step replacement', () => {
    const { stepId: _stepId, ...missingId } = loginReplacement;
    const invalidAction = { ...loginReplacement, after: { availability: 'available', summary: { actionKinds: ['literal-sentinel'] } } };
    parity(document({ ...row, repairProposal: proposal }), true);
    for (const change of [missingId, invalidAction]) {
      parity(document({ ...row, repairProposal: { ...proposal, changes: [change] } }), false);
    }
  });
});

const reportDocuments = [
  [
    'a valid generate report',
    {
      ...reportEnvelopeFields,
      command: 'generate',
      results: [{
        id: 'generate-case',
        file: 'cases/generate.test.md',
        planFile: 'cases/generate.ambercast.plan.json',
        status: 'generated',
        dryRun: false,
        secrets: [],
        ambiguities: [],
        durationMs: 0,
        aiCalls: 0,
      }],
    },
    true,
  ],
  [
    'a valid run report',
    {
      ...reportEnvelopeFields,
      command: 'run',
      results: [{
        id: 'run-case',
        file: 'cases/run.test.md',
        planFile: 'cases/run.ambercast.plan.json',
        status: 'passed',
        durationMs: 1,
        aiCalls: 1,
        steps: [],
        sessions: {},
        explanation: 'The test passed.',
      }],
      reportPersistence: 'not-attempted',
    },
    true,
  ],
  [
    'a valid check report',
    {
      ...reportEnvelopeFields,
      command: 'check',
      results: [{
        id: 'check-case',
        file: 'cases/check.test.md',
        planFile: 'cases/check.ambercast.plan.json',
        status: 'stale',
        reason: 'The plan inputs changed.',
      }],
    },
    true,
  ],
  [
    'a valid heal report',
    {
      ...reportEnvelopeFields,
      command: 'heal',
      results: [{
        id: 'heal-case',
        file: 'cases/heal.test.md',
        planFile: 'cases/heal.ambercast.plan.json',
        status: 'completed',
        repairOutcome: 'unresolved',
        application: 'no-artifact-change',
        stopReason: 'settled',
        durationMs: 1,
        aiCalls: 2,
        steps: [],
        sessions: {},
        explanation: 'The repair was not eligible.',
        repairProposal: noAcceptedRepair,
      }],
    },
    true,
  ],
  [
    'a valid review report',
    {
      ...reportEnvelopeFields,
      command: 'review',
      results: [{
        id: 'review-case',
        file: 'cases/review.test.md',
        planFile: 'cases/review.ambercast.plan.json',
        status: 'sufficient',
        concerns: [],
      }],
    },
    true,
  ],
  [
    'a generate listed row with forbidden AI accounting evidence',
    {
      ...reportEnvelopeFields,
      command: 'generate',
      results: [{
        id: 'generate-case',
        file: 'cases/generate.test.md',
        status: 'listed',
        dryRun: false,
        durationMs: 0,
        aiCalls: 0,
      }],
    },
    false,
  ],
  [
    'a run listed row with forbidden AI accounting evidence',
    {
      ...reportEnvelopeFields,
      command: 'run',
      results: [{
        id: 'run-case',
        file: 'cases/run.test.md',
        status: 'listed',
        aiCalls: 0,
      }],
      reportPersistence: 'not-attempted',
    },
    false,
  ],
  [
    'a check row with forbidden AI accounting evidence',
    {
      ...reportEnvelopeFields,
      command: 'check',
      results: [{
        id: 'check-case',
        file: 'cases/check.test.md',
        planFile: 'cases/check.ambercast.plan.json',
        status: 'fresh',
        reason: 'The plan inputs are current.',
        aiCalls: 0,
      }],
    },
    false,
  ],
  [
    'a generate row with a fractional AI call count',
    {
      ...reportEnvelopeFields,
      command: 'generate',
      results: [{
        id: 'generate-case',
        file: 'cases/generate.test.md',
        planFile: 'cases/generate.ambercast.plan.json',
        status: 'generated',
        dryRun: false,
        ambiguities: [],
        aiCalls: 0.5,
      }],
    },
    false,
  ],
  [
    'a heal row with a negative AI call count',
    {
      ...reportEnvelopeFields,
      command: 'heal',
      results: [{
        id: 'heal-case',
        file: 'cases/heal.test.md',
        planFile: 'cases/heal.ambercast.plan.json',
        status: 'completed',
        repairOutcome: 'unresolved',
        application: 'no-artifact-change',
        stopReason: 'settled',
        durationMs: 1,
        aiCalls: -1,
        steps: [],
        explanation: 'The repair was not eligible.',
      }],
    },
    false,
  ],
  [
    'a report with the wrong schema version',
    {
      ...reportEnvelopeFields,
      schemaVersion: '2.0',
      command: 'generate',
      results: [],
    },
    false,
  ],
  ...([
    ['CASE_ABORTED', 'environment', { reason: 'run-value-missing', stepId: 'step-a' }, true],
    ['CASE_ABORTED', 'environment', { reason: 'unknown', stepId: 'step-a' }, false],
    ['PROMPT_AMBIGUOUS', 'usage', { ambiguities: 2 }, true],
    ['PROMPT_AMBIGUOUS', 'usage', { ambiguities: 0 }, false],
  ] as const).map(([code, kind, details, valid]) => [
    `TEST-5 ${code} details ${valid ? 'valid' : 'invalid'}`,
    {
      ...reportEnvelopeFields,
      command: 'generate',
      results: [],
      errors: [{ scope: 'case', caseId: 'case-a', code, kind, message: 'diagnostic', details }],
    },
    valid,
  ] as const),
  [
    'a generate report with a run-shaped result',
    {
      ...reportEnvelopeFields,
      command: 'generate',
      results: [{
        id: 'run-case',
        file: 'cases/run.test.md',
        planFile: 'cases/run.ambercast.plan.json',
        status: 'passed',
        durationMs: 1,
        steps: [],
        explanation: 'The test passed.',
      }],
    },
    false,
  ],
  [
    'a report with an unknown top-level key',
    {
      ...reportEnvelopeFields,
      command: 'generate',
      results: [],
      unexpected: true,
    },
    false,
  ],
  [
    'a report with a negative duration',
    {
      ...reportEnvelopeFields,
      durationMs: -1,
      command: 'generate',
      results: [],
    },
    false,
  ],
] as const;

describe('TEST-621 report schema parity', () => {
  const validate = new Ajv2020({ strict: true }).compile(getReportJsonSchema());
  it.each([
    ['3.16', undefined, true],
    ['3.16', 'make-target-unique', true],
    ['3.16', 'specify-element-kind', true],
    ['3.16', 'check-page-state', true],
    ['3.16', 'unknown-remedy', false],
    ['3.15', undefined, false],
    ['3.14', undefined, false],
  ] as const)('validates report version %s and suggestedFix %s', (schemaVersion, suggestedFix, accepted) => {
    const value = {
      ...reportEnvelopeFields, schemaVersion, command: 'run', reportPersistence: 'not-attempted',
      summary: { total: 1, passed: 0, failed: 0, errored: 1, skipped: 0 },
      errors: [{ scope: 'case', caseId: 'case-a', kind: 'usage', code: 'GROUNDING_UNRESOLVED',
        message: 'Binding stopped.', details: { stepId: 'submit', reason: 'ambiguous',
          ...(suggestedFix === undefined ? {} : { suggestedFix }) } }],
      results: [{ id: 'case-a', file: 'case.test.md', planFile: 'case.ambercast.plan.json',
        status: 'error', durationMs: 1, aiCalls: 1, steps: [], sessions: {}, explanation: 'Binding stopped.' }],
    };
    expect.soft(ReportEnvelope.safeParse(value).success).toBe(accepted);
    expect.soft(validate(value), JSON.stringify(validate.errors)).toBe(accepted);
  });
});

describe('report JSON Schema document', () => {
  it('exports exactly the Zod AI-response issue code vocabulary', () => {
    const schema = getReportJsonSchema();
    const at = (value: unknown, ...path: readonly (string | number)[]): unknown =>
      path.reduce<unknown>((node, segment) => (node as Record<string | number, unknown> | undefined)?.[segment], value);
    const generatedCodes = new Set<string>();
    for (const command of at(schema, 'oneOf') as unknown[]) {
      for (const errorGroup of at(command, 'properties', 'errors', 'items', 'anyOf') as unknown[]) {
        for (const error of (at(errorGroup, 'oneOf') as unknown[] | undefined) ?? []) {
          for (const issue of (at(error, 'properties', 'details', 'properties', 'issues', 'items', 'anyOf') as unknown[] | undefined) ?? []) {
            for (const code of (at(issue, 'properties', 'code', 'enum') as string[] | undefined) ?? []) generatedCodes.add(code);
          }
        }
      }
    }
    expect(generatedCodes).toEqual(new Set(AiResponseIssueCode.options));
  });

  it('derives an equal but independent schema for every call', () => {
    const first = getReportJsonSchema();
    const second = getReportJsonSchema();

    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  it('returns a strict-compilable JSON Schema 2020-12 document', () => {
    const schema = getReportJsonSchema();

    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(() => new Ajv2020({ strict: true }).compile(schema)).not.toThrow();
  });

  it('publishes the exact report schema metadata', () => {
    const schema = getReportJsonSchema();

    expect(schema.$id).toBe(REPORT_METADATA.$id);
    expect(schema.title).toBe(REPORT_METADATA.title);
    expect(schema.description).toBe(REPORT_METADATA.description);
  });

  it.each(reportDocuments)('matches ReportEnvelope for %s', (_name, document, expected) => {
    const validator = new Ajv2020({ strict: true }).compile(getReportJsonSchema());
    const zodVerdict = ReportEnvelope.safeParse(document).success;
    const ajvVerdict = validator(document);

    expect.soft(zodVerdict).toBe(expected);
    expect.soft(ajvVerdict).toBe(expected);
    expect(ajvVerdict).toBe(zodVerdict);
  });
});
