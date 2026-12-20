import { describe, expect, it, vi } from 'vitest';
import { toCanonicalArtifactText } from '#core/ir/canonical-json.js';
import { normalizeTestMd } from '#core/ir/normalize.js';
import { GeneratedInstructionCriterion, TraceRecord } from '#core/ir/schema.js';
import type {
  InstructionCriterion,
  JsonValueT,
  TraceAssert,
  TraceRecordWithCoverageStorage,
} from '#core/ir/schema.js';
import type { PreScannedTraceRecord } from '#ports/ai.js';
import {
  classifyPreScannedTraceCoverage,
  isLegacyShapedTrace,
  materializeAssertionForCoverage,
  rejectedRange,
  validateCommittedInstructionCoverage,
  validateGeneratedInstructionCoverage,
} from '#usecases/instruction-coverage-policy.js';
import type {
  GeneratedInstructionCoverage,
  InstructionCoverageIssue,
  InstructionCoverageResult,
  TrustedInstructionCriterion,
} from '#usecases/instruction-coverage-policy.js';

const TARGET = { strategy: 'accessibility' as const, role: 'status', name: 'Ready' };
const READY_ASSERTION = { type: 'assert' as const, check: 'text-visible' as const, text: 'Ready' };

function generatedCoverage(
  citation: string,
  startAnchor = 'L1',
  startColumn = 1,
  endAnchor = 'L1',
  endColumn = citation.length + 1,
  id = 'ready',
  assertion: TraceAssert = READY_ASSERTION,
): GeneratedInstructionCoverage {
  return {
    instructionCoverage: [{ id, kind: 'success', startAnchor, startColumn, endAnchor, endColumn, citation }],
    verificationIntent: [{ criterionId: id, assertion }],
  };
}

function expectSuccess<T>(result: InstructionCoverageResult<T>): T {
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error(`Expected policy success, received ${JSON.stringify(result.issues)}`);
  }
  return result.data;
}

describe('#756 instruction coverage retry diagnostics', () => {
  it.each([
    ['one-column drift', ' Ready!', 'Ready', 3, 'L1', 8, 'eady!'],
    ['inner LF', 'Alpha\nBeta', 'provider-only', 1, 'L2', 5, 'Alpha\nBeta'],
    ['whole emoji', '😀 Ready', 'provider-only', 1, 'L1', 3, '😀'],
    ['Japanese column drift', '送信する', '送信', 2, 'L1', 4, '信す'],
  ] as const)('reports the verbatim criterion excerpt for %s', (_name, source, citation, startColumn, endAnchor, endColumn, actualText) => {
    const coverage = generatedCoverage(citation, 'L1', startColumn, endAnchor, endColumn);
    const [issue] = expectIssueCodes(validateGeneratedInstructionCoverage(coverage, normalizeTestMd(source)), ['citation-checksum-mismatch']);
    expect(issue?.path).toStrictEqual(['instructionCoverage', 0, 'citation']);
    expect(issue?.rejectedRange).toStrictEqual({ startAnchor: 'L1', startColumn, endAnchor, endColumn, actualText });
  });

  const boundaries = [
    ['ASCII', 4096, ''], ['ASCII', 4097, ''], ['emoji', 4096, '😀'], ['emoji', 4097, '😀'],
  ] as const;

  it.each(boundaries)('bounds criterion excerpts for %s at %i UTF-16 units', (_name, length, prefix) => {
    const source = prefix + 'x'.repeat(length - prefix.length);
    const range = { startAnchor: 'L1', startColumn: 1, endAnchor: 'L1', endColumn: length + 1 };
    const coverage = generatedCoverage('provider-only', 'L1', 1, 'L1', range.endColumn);
    expect(GeneratedInstructionCriterion.safeParse(coverage.instructionCoverage[0]).success).toBe(true);
    const [issue] = expectIssueCodes(validateGeneratedInstructionCoverage(coverage, normalizeTestMd(source)), ['citation-checksum-mismatch']);
    expect(issue?.path).toStrictEqual(['instructionCoverage', 0, 'citation']);
    expect(issue?.rejectedRange).toStrictEqual(length === 4096 ? { ...range, actualText: source } : range);
    if (length === 4097) expect(issue?.rejectedRange).not.toHaveProperty('actualText');
  });

  it.each(boundaries)('projects only range coordinates and a fitting %s excerpt at %i UTF-16 units', (_name, length, prefix) => {
    const excerpt = prefix + 'x'.repeat(length - prefix.length);
    const range = { startAnchor: 'L1', startColumn: 1, endAnchor: 'L1', endColumn: length + 1 };
    // A criterion supplies its citation alongside the coordinates.
    const candidate = { ...range, citation: 'provider-only' };
    const result = rejectedRange(candidate, excerpt);
    expect(result).toStrictEqual(length === 4096 ? { ...range, actualText: excerpt } : range);
    if (length === 4097) expect(result).not.toHaveProperty('actualText');
  });

  it('omits the range when a criterion splits a surrogate pair', () => {
    const [issue] = expectIssueCodes(validateGeneratedInstructionCoverage(
      generatedCoverage('A', 'L1', 1, 'L1', 2), normalizeTestMd('😀'),
    ), ['anchor-invalid']);
    expect(issue?.path).toStrictEqual(['instructionCoverage', 0, 'endColumn']);
    expect(issue).not.toHaveProperty('rejectedRange');
  });

  it('omits the range when a success criterion has no verification intent', () => {
    const [issue] = expectIssueCodes(validateGeneratedInstructionCoverage(
      { ...generatedCoverage('Ready'), verificationIntent: [] }, normalizeTestMd('Ready'),
    ), ['intent-id-missing']);
    expect(issue?.path).toStrictEqual(['verificationIntent', 'ready']);
    expect(issue).not.toHaveProperty('rejectedRange');
  });
});

function expectIssueCodes<T>(
  result: InstructionCoverageResult<T>,
  codes: readonly InstructionCoverageIssue['code'][],
): readonly InstructionCoverageIssue[] {
  expect(result.success).toBe(false);
  if (result.success) {
    throw new Error('Expected policy issues.');
  }
  expect(result.issues.map(({ code }) => code)).toEqual(codes);
  return result.issues;
}

function committed(
  id: string,
  startLine: number,
  startColumn: number,
  endLine: number,
  endColumn: number,
  kind: 'success' | 'action' = 'success',
): InstructionCriterion {
  return { id, kind, sourceSpan: { startLine, startColumn, endLine, endColumn } };
}

function trusted(
  id: string,
  text: string,
  kind: 'success' | 'action' = 'success',
): TrustedInstructionCriterion {
  return {
    ...committed(id, 1, 1, 1, text.length + 1, kind),
    text,
  };
}

function preScanned(trace: TraceRecordWithCoverageStorage): PreScannedTraceRecord {
  return trace as PreScannedTraceRecord;
}

describe('validateGeneratedInstructionCoverage anchor attribution', () => {
  it.each([
    ['LF first line', 'Alpha\nBeta', 'Alpha', 'L1', 1, 'L1', 6, { startLine: 1, startColumn: 1, endLine: 1, endColumn: 6 }],
    ['LF second line at EOF', 'Alpha\nBeta', 'Beta', 'L2', 1, 'L2', 5, { startLine: 2, startColumn: 1, endLine: 2, endColumn: 5 }],
    ['span containing LF', 'Alpha\nBeta', 'Alpha\n', 'L1', 1, 'L2', 1, { startLine: 1, startColumn: 1, endLine: 2, endColumn: 1 }],
    ['CRLF normalization', 'Alpha\r\nBeta', 'Beta', 'L2', 1, 'L2', 5, { startLine: 2, startColumn: 1, endLine: 2, endColumn: 5 }],
    ['lone CR normalization', 'Alpha\rBeta', 'Beta', 'L2', 1, 'L2', 5, { startLine: 2, startColumn: 1, endLine: 2, endColumn: 5 }],
    ['one leading BOM removal', '\uFEFFAlpha', 'Alpha', 'L1', 1, 'L1', 6, { startLine: 1, startColumn: 1, endLine: 1, endColumn: 6 }],
    ['terminal LF boundary', 'Alpha\n', 'Alpha\n', 'L1', 1, 'L2', 1, { startLine: 1, startColumn: 1, endLine: 2, endColumn: 1 }],
    ['no terminal LF EOF', 'Alpha', 'Alpha', 'L1', 1, 'L1', 6, { startLine: 1, startColumn: 1, endLine: 1, endColumn: 6 }],
    ['emoji UTF-16 width', '😀 Ready', '😀', 'L1', 1, 'L1', 3, { startLine: 1, startColumn: 1, endLine: 1, endColumn: 3 }],
    ['same-line second clause', 'Act, then succeed', 'succeed', 'L1', 11, 'L1', 18, { startLine: 1, startColumn: 11, endLine: 1, endColumn: 18 }],
  ] as const)('derives precise coordinates for %s', (_name, raw, citation, startAnchor, startColumn, endAnchor, endColumn, sourceSpan) => {
    const result = expectSuccess(validateGeneratedInstructionCoverage(
      generatedCoverage(citation, startAnchor, startColumn, endAnchor, endColumn),
      normalizeTestMd(raw),
    ));

    expect(result).toEqual([{ id: 'ready', kind: 'success', sourceSpan }]);
    expect(result[0]).not.toHaveProperty('citation');
    expect(result[0]).not.toHaveProperty('verificationIntent');
  });

  it.each([
    ['leading-zero anchor', 'L01', 1, 'L1', 2, 'A', 'startAnchor'],
    ['zero anchor', 'L0', 1, 'L1', 2, 'A', 'startAnchor'],
    ['non-L anchor', '1', 1, 'L1', 2, 'A', 'startAnchor'],
    ['empty anchor', '', 1, 'L1', 2, 'A', 'startAnchor'],
    ['unknown anchor', 'L3', 1, 'L3', 2, 'A', 'startAnchor'],
    ['malformed end anchor', 'L1', 1, 'not-an-anchor', 2, 'A', 'endAnchor'],
    ['unknown end anchor', 'L1', 1, 'L3', 2, 'A', 'endAnchor'],
    ['zero column', 'L1', 0, 'L1', 2, 'A', 'startColumn'],
    ['negative column', 'L1', -1, 'L1', 2, 'A', 'startColumn'],
    ['zero end column', 'L1', 1, 'L1', 0, 'A', 'endColumn'],
    ['negative end column', 'L1', 1, 'L1', -1, 'A', 'endColumn'],
    ['column past text plus one', 'L1', 1, 'L1', 7, 'A', 'endColumn'],
    ['same-line reversed range', 'L1', 3, 'L1', 2, 'A', 'startColumn'],
    ['zero-width range', 'L1', 2, 'L1', 2, 'A', 'endColumn'],
    ['cross-anchor reversed range', 'L2', 1, 'L1', 2, 'A\nB', 'endAnchor'],
    ['lone high surrogate split', 'L1', 2, 'L1', 3, '😀 Ready', 'startColumn'],
    ['lone low surrogate split', 'L1', 1, 'L1', 2, '😀 Ready', 'endColumn'],
  ] as const)('rejects %s with anchor-invalid', (_name, startAnchor, startColumn, endAnchor, endColumn, prompt, expectedPath) => {
    const issues = expectIssueCodes(
      validateGeneratedInstructionCoverage(generatedCoverage('A', startAnchor, startColumn, endAnchor, endColumn), normalizeTestMd(prompt)),
      ['anchor-invalid'],
    );
    expect(issues[0]!.path).toEqual(['instructionCoverage', 0, expectedPath]);
  });

  it.each([
    ['a different checksum', 'Other'],
    ['a whitespace-only checksum for a non-whitespace resolved span', ' \t'],
  ] as const)('rejects %s as citation-checksum-mismatch', (_name, citation) => {
    expectIssueCodes(validateGeneratedInstructionCoverage(
      generatedCoverage(citation, 'L1', 1, 'L1', 6),
      normalizeTestMd('Alpha'),
    ), ['citation-checksum-mismatch']);
  });

  it.each([
    ['spaces', 'A  B', 'L1', 2, 'L1', 4],
    ['LF only', 'Alpha\nBeta', 'L1', 6, 'L2', 1],
  ] as const)('rejects a whitespace-only resolved %s', (_name, prompt, startAnchor, startColumn, endAnchor, endColumn) => {
    expectIssueCodes(validateGeneratedInstructionCoverage(
      generatedCoverage('not used', startAnchor, startColumn, endAnchor, endColumn),
      normalizeTestMd(prompt),
    ), ['citation-whitespace-only']);
  });

  it('rejects a zero-width empty-line range with anchor-invalid', () => {
    const issues = expectIssueCodes(validateGeneratedInstructionCoverage(
      generatedCoverage('not used', 'L2', 1, 'L2', 1),
      normalizeTestMd('Alpha\n'),
    ), ['anchor-invalid']);
    expect(issues[0]!.path).toEqual(['instructionCoverage', 0, 'endColumn']);
  });

  it('rejects duplicate IDs and duplicate resolved ranges while accumulating deterministic issues', () => {
    const result = validateGeneratedInstructionCoverage({
      instructionCoverage: [
        { id: 'ready', kind: 'success', startAnchor: 'L1', startColumn: 13, endAnchor: 'L1', endColumn: 18, citation: 'Ready' },
        { id: 'ready', kind: 'action', startAnchor: 'L1', startColumn: 1, endAnchor: 'L1', endColumn: 6, citation: 'Click' },
        { id: 'also-ready', kind: 'success', startAnchor: 'L1', startColumn: 13, endAnchor: 'L1', endColumn: 18, citation: 'Ready' },
      ],
      verificationIntent: [
        { criterionId: 'ready', assertion: READY_ASSERTION },
        { criterionId: 'also-ready', assertion: READY_ASSERTION },
      ],
    }, normalizeTestMd('Click, then Ready'));

    const issues = expectIssueCodes(result, [
      'criterion-id-duplicate',
      'criterion-range-duplicate',
    ]);
    expect(issues.map(({ path }) => path)).toEqual([
      ['instructionCoverage', 1, 'id'],
      ['instructionCoverage', 2, 'citation'],
    ]);
  });

  it('sorts successful committed coverage by source range, kind, and ID', () => {
    const result = expectSuccess(validateGeneratedInstructionCoverage({
      instructionCoverage: [
        { id: 'success-second', kind: 'success', startAnchor: 'L1', startColumn: 13, endAnchor: 'L1', endColumn: 17, citation: 'Done' },
        { id: 'action-first', kind: 'action', startAnchor: 'L1', startColumn: 1, endAnchor: 'L1', endColumn: 6, citation: 'Click' },
      ],
      verificationIntent: [{ criterionId: 'success-second', assertion: READY_ASSERTION }],
    }, normalizeTestMd('Click, then Done')));

    expect(result.map(({ id }) => id)).toEqual(['action-first', 'success-second']);
  });

});

describe('validateGeneratedInstructionCoverage transient intent', () => {
  it('rejects nonempty action-only coverage even when its empty terminal intent is an exact set', () => {
    const issues = expectIssueCodes(validateGeneratedInstructionCoverage({
      instructionCoverage: [{ id: 'click', kind: 'action', startAnchor: 'L1', startColumn: 1, endAnchor: 'L1', endColumn: 6, citation: 'Click' }],
      verificationIntent: [],
    }, normalizeTestMd('Click')), ['success-criterion-missing']);

    expect(issues).toEqual([
      expect.objectContaining({ path: ['instructionCoverage'] }),
    ]);
  });

  it('accepts an own-key-safe exact success set and never returns transient intent', () => {
    const result = expectSuccess(validateGeneratedInstructionCoverage({
      instructionCoverage: [
        { id: 'constructor', kind: 'success', startAnchor: 'L1', startColumn: 13, endAnchor: 'L1', endColumn: 18, citation: 'Ready' },
        { id: 'to-string', kind: 'action', startAnchor: 'L1', startColumn: 1, endAnchor: 'L1', endColumn: 6, citation: 'Click' },
      ],
      verificationIntent: [{ criterionId: 'constructor', assertion: READY_ASSERTION }],
    }, normalizeTestMd('Click, then Ready')));

    expect(result.map(({ id }) => id)).toEqual(['to-string', 'constructor']);
    expect(JSON.stringify(result)).not.toContain('verificationIntent');
  });

  it.each([
    ['missing success', [], ['intent-id-missing']],
    ['unknown ID', [{ criterionId: 'unknown', assertion: READY_ASSERTION }], ['intent-id-unknown', 'intent-id-missing']],
    ['duplicate ID', [
      { criterionId: 'ready', assertion: READY_ASSERTION },
      { criterionId: 'ready', assertion: READY_ASSERTION },
    ], ['intent-id-duplicate']],
  ] as const)('rejects %s in the success-intent bijection', (_name, verificationIntent, codes) => {
    expectIssueCodes(validateGeneratedInstructionCoverage({
      ...generatedCoverage('Ready', 'L1', 1, 'L1', 6),
      verificationIntent,
    }, normalizeTestMd('Ready')), codes);
  });

  it('reports every missing success intent at a distinct criterion path', () => {
    const result = validateGeneratedInstructionCoverage({
      instructionCoverage: [
        { id: 'first-ready', kind: 'success', startAnchor: 'L1', startColumn: 1, endAnchor: 'L1', endColumn: 12, citation: 'First ready' },
        { id: 'second-ready', kind: 'success', startAnchor: 'L1', startColumn: 19, endAnchor: 'L1', endColumn: 31, citation: 'Second ready' },
      ],
      verificationIntent: [],
    }, normalizeTestMd('First ready, then Second ready'));
    const issues = expectIssueCodes(result, ['intent-id-missing', 'intent-id-missing']);

    expect(issues.map(({ path }) => path)).toEqual([
      ['verificationIntent', 'first-ready'],
      ['verificationIntent', 'second-ready'],
    ]);
  });

  it('keeps literal and index paths unchanged outside report projection', () => {
    const result = validateGeneratedInstructionCoverage({
      instructionCoverage: [],
      verificationIntent: [],
    }, normalizeTestMd('Ready'));
    const issues = expectIssueCodes(result, ['success-criterion-missing']);
    expect(issues[0]?.path).toEqual(['instructionCoverage']);
  });

  it('rejects an action ID in terminal intent', () => {
    expectIssueCodes(validateGeneratedInstructionCoverage({
      instructionCoverage: [
        { id: 'click', kind: 'action', startAnchor: 'L1', startColumn: 1, endAnchor: 'L1', endColumn: 6, citation: 'Click' },
        { id: 'ready', kind: 'success', startAnchor: 'L1', startColumn: 11, endAnchor: 'L1', endColumn: 16, citation: 'Ready' },
      ],
      verificationIntent: [
        { criterionId: 'click', assertion: READY_ASSERTION },
        { criterionId: 'ready', assertion: READY_ASSERTION },
      ],
    }, normalizeTestMd('Click and Ready')), ['intent-id-action']);
  });

  it('rejects terminal url-matches without rejecting the supported assertion vocabulary', () => {
    expectIssueCodes(validateGeneratedInstructionCoverage(generatedCoverage('Ready', 'L1', 1, 'L1', 6, 'ready', {
      type: 'assert', check: 'url-matches', pattern: '/ready$',
    }), normalizeTestMd('Ready')), ['terminal-url-matches-forbidden']);
  });

  it('accepts exact element-count zero as a supported transient terminal intent', () => {
    const assertion = { type: 'assert' as const, check: 'element-count' as const, element: TARGET, count: 0 };
    expect(TraceRecord.safeParse({ events: [], verification: [assertion] }).success).toBe(true);
    expectSuccess(validateGeneratedInstructionCoverage(
      generatedCoverage('No alerts', 'L1', 1, 'L1', 10, 'no-alerts', assertion),
      normalizeTestMd('No alerts'),
    ));
  });

  it.each([
    ['text-visible', { type: 'assert', check: 'text-visible', text: 'Ready' }],
    ['text-equals', { type: 'assert', check: 'text-equals', element: TARGET, text: 'Ready' }],
    ['element-visible', { type: 'assert', check: 'element-visible', element: TARGET }],
    ['element-count', { type: 'assert', check: 'element-count', element: TARGET, count: 0 }],
  ] as const)('accepts the supported %s terminal intent vocabulary', (_name, assertion) => {
    expectSuccess(validateGeneratedInstructionCoverage(
      generatedCoverage('Ready', 'L1', 1, 'L1', 6, 'ready', assertion),
      normalizeTestMd('Ready'),
    ));
  });

  it('rejects the unbounded minimum-only zero terminal shape while the runtime schema rejects it', () => {
    const assertion = { type: 'assert', check: 'element-count', target: TARGET, min: 0 };
    expect(TraceRecord.safeParse({ events: [], verification: [assertion] }).success).toBe(false);
    expectIssueCodes(validateGeneratedInstructionCoverage(
      generatedCoverage('Ready', 'L1', 1, 'L1', 6, 'ready', assertion as unknown as TraceAssert),
      normalizeTestMd('Ready'),
    ), ['intent-assertion-unsupported']);
  });
});

describe('validateCommittedInstructionCoverage', () => {
  it.each([
    ['LF boundary', 'Alpha\nBeta', committed('ready', 1, 1, 2, 1), 'Alpha\n'],
    ['CRLF normalization', 'Alpha\r\nBeta', committed('ready', 2, 1, 2, 5), 'Beta'],
    ['lone CR normalization', 'Alpha\rBeta', committed('ready', 2, 1, 2, 5), 'Beta'],
    ['leading BOM removal', '\uFEFFAlpha', committed('ready', 1, 1, 1, 6), 'Alpha'],
    ['terminal LF EOF', 'Alpha\n', committed('ready', 1, 1, 2, 1), 'Alpha\n'],
    ['no trailing LF EOF', 'Alpha', committed('ready', 1, 1, 1, 6), 'Alpha'],
    ['emoji UTF-16 width', '😀 Ready', committed('ready', 1, 1, 1, 3), '😀'],
  ] as const)('re-extracts the numeric %s span', (_name, raw, criterion, text) => {
    expect(expectSuccess(
      validateCommittedInstructionCoverage([criterion], normalizeTestMd(raw)),
    )).toEqual([{ ...criterion, text }]);
  });

  it('re-extracts trusted text and keeps IDs step-local, including prototype-shaped IDs', () => {
    const first = expectSuccess(validateCommittedInstructionCoverage([
      committed('constructor', 1, 1, 1, 6),
      committed('to-string', 1, 7, 1, 12, 'action'),
    ], normalizeTestMd('Ready Click')));
    const second = expectSuccess(validateCommittedInstructionCoverage([
      committed('constructor', 1, 1, 1, 5),
    ], normalizeTestMd('Done')));

    expect(first.map(({ id, text }) => ({ id, text }))).toEqual([
      { id: 'constructor', text: 'Ready' },
      { id: 'to-string', text: 'Click' },
    ]);
    expect(second).toEqual([expect.objectContaining({ id: 'constructor', text: 'Done' })]);
  });

  it('rejects one step that assigns the same criterion ID to two distinct valid spans', () => {
    const issues = expectIssueCodes(validateCommittedInstructionCoverage([
      committed('ready', 1, 1, 1, 6),
      committed('ready', 1, 7, 1, 11),
    ], normalizeTestMd('Ready Done')), ['criterion-id-duplicate']);

    expect(issues.map(({ path }) => path)).toEqual([['instructionCoverage', 1, 'id']]);
  });

  it.each([
    ['zero start line', committed('ready', 0, 1, 1, 2)],
    ['zero start column', committed('ready', 1, 0, 1, 2)],
    ['reversed line', committed('ready', 2, 1, 1, 2)],
    ['reversed column', committed('ready', 1, 3, 1, 2)],
    ['zero width', committed('ready', 1, 2, 1, 2)],
    ['line out of range', committed('ready', 3, 1, 3, 2)],
    ['column out of range', committed('ready', 1, 1, 1, 99)],
    ['surrogate split start', committed('ready', 1, 2, 1, 3)],
    ['surrogate split end', committed('ready', 1, 1, 1, 2)],
  ] as const)('rejects %s coordinates', (_name, criterion) => {
    expectIssueCodes(
      validateCommittedInstructionCoverage([criterion], normalizeTestMd('😀 Ready')),
      ['source-span-invalid'],
    );
  });

  it('rejects whitespace-only re-extraction and duplicate committed ranges', () => {
    expectIssueCodes(validateCommittedInstructionCoverage([
      committed('space', 1, 2, 1, 3),
      committed('ready', 1, 3, 1, 8),
    ], normalizeTestMd('A Ready')), ['source-span-whitespace-only']);

    expectIssueCodes(validateCommittedInstructionCoverage([
      committed('ready', 1, 1, 1, 6),
      committed('also-ready', 1, 1, 1, 6),
    ], normalizeTestMd('Ready')), ['criterion-range-duplicate']);
  });

  it('rejects noncanonical committed ordering instead of silently sorting it', () => {
    expectIssueCodes(validateCommittedInstructionCoverage([
      committed('done', 1, 13, 1, 17),
      committed('click', 1, 1, 1, 6, 'action'),
    ], normalizeTestMd('Click, then Done')), ['criterion-order-invalid']);
  });

  it('requires at least one success criterion', () => {
    expectIssueCodes(validateCommittedInstructionCoverage([
      committed('click', 1, 1, 1, 6, 'action'),
    ], normalizeTestMd('Click')), ['success-criterion-missing']);
  });
});

describe('materializeAssertionForCoverage', () => {
  it('substitutes run text without mutating the assertion or run projection', () => {
    const assertion = {
      type: 'assert' as const,
      check: 'text-equals' as const,
      element: TARGET,
      text: 'Hello {{run.user}}',
    };
    const values = new Map([['user', 'Ada']]) as never;
    const original = structuredClone(assertion);

    const result = materializeAssertionForCoverage(assertion, { values });

    expect(result).toEqual({ ...assertion, text: 'Hello Ada' });
    expect(assertion).toEqual(original);
    expect([...values]).toEqual([['user', 'Ada']]);
  });

  it('preserves full structured assertion fields and canonical equality ignores object key order', () => {
    const first = { type: 'assert' as const, check: 'element-count' as const, element: TARGET, count: 0 };
    const second = { count: 0, element: { name: 'Ready', role: 'status', strategy: 'accessibility' as const }, check: 'element-count' as const, type: 'assert' as const };

    const firstText = toCanonicalArtifactText(
      materializeAssertionForCoverage(first, { values: new Map() }) as unknown as JsonValueT,
    );
    const secondText = toCanonicalArtifactText(
      materializeAssertionForCoverage(second, { values: new Map() }) as unknown as JsonValueT,
    );
    expect(firstText).toBe(secondText);
  });
});

describe('classifyPreScannedTraceCoverage', () => {
  const criteria = [trusted('ready', 'Ready')];

  it.each([
    ['no verificationCoverage key', { events: [], verification: [READY_ASSERTION] }, true],
    ['own undefined verificationCoverage', { events: [], verification: [READY_ASSERTION], verificationCoverage: undefined }, true],
    ['covered verificationCoverage shape', { events: [], verification: [READY_ASSERTION], verificationCoverage: { ready: 0 } }, false],
  ] as const)('keeps isLegacyShapedTrace and pre-scanned classification aligned for %s', (_name, rawTrace, legacy) => {
    const trace = preScanned(rawTrace as unknown as TraceRecordWithCoverageStorage);
    const result = classifyPreScannedTraceCoverage({ trace, criteria, runValues: { values: new Map() } });

    expect(isLegacyShapedTrace(trace)).toBe(legacy);
    if (legacy) expect(expectSuccess(result)).toEqual({ kind: 'legacy-cache-miss', priorTrace: trace });
    else expect(expectSuccess(result).kind).toBe('covered');
  });

  it('classifies absent additive coverage as a safe legacy cache miss', () => {
    const trace = preScanned({ events: [], verification: [READY_ASSERTION] });
    const result = expectSuccess(classifyPreScannedTraceCoverage({
      trace,
      criteria,
      runValues: { values: new Map() },
    }));

    expect(result).toEqual({ kind: 'legacy-cache-miss', priorTrace: trace });
  });

  it('classifies an own undefined coverage value as a safe legacy cache miss', () => {
    const trace = preScanned({
      events: [],
      verification: [READY_ASSERTION],
      verificationCoverage: undefined,
    } as unknown as TraceRecordWithCoverageStorage);
    expect(Object.hasOwn(trace, 'verificationCoverage')).toBe(true);

    expect(expectSuccess(classifyPreScannedTraceCoverage({
      trace,
      criteria,
      runValues: { values: new Map() },
    }))).toEqual({ kind: 'legacy-cache-miss', priorTrace: trace });
  });

  it('never trusts inherited defined coverage as an additive coverage claim', () => {
    const trace = Object.assign(
      Object.create({ verificationCoverage: { ready: 0 } }) as object,
      { events: [], verification: [READY_ASSERTION] },
    ) as TraceRecordWithCoverageStorage;
    const scanned = preScanned(trace);
    expect(Object.hasOwn(scanned, 'verificationCoverage')).toBe(false);
    expect(scanned.verificationCoverage).toEqual({ ready: 0 });

    expect(expectSuccess(classifyPreScannedTraceCoverage({
      trace: scanned,
      criteria,
      runValues: { values: new Map() },
    }))).toEqual({ kind: 'legacy-cache-miss', priorTrace: scanned });
  });

  it('does not evaluate an inherited coverage getter while checking own presence', () => {
    let accesses = 0;
    const prototype = Object.defineProperty({}, 'verificationCoverage', {
      get() {
        accesses += 1;
        throw new Error('inherited coverage getter must not execute');
      },
    });
    const trace = Object.assign(Object.create(prototype) as object, {
      events: [],
      verification: [READY_ASSERTION],
    }) as TraceRecordWithCoverageStorage;
    const scanned = preScanned(trace);

    expect(expectSuccess(classifyPreScannedTraceCoverage({
      trace: scanned,
      criteria,
      runValues: { values: new Map() },
    }))).toEqual({ kind: 'legacy-cache-miss', priorTrace: scanned });
    expect(accesses).toBe(0);
  });

  it('orders same-path diagnostics by UTF-16 code units without consulting locale', () => {
    const localeCompare = vi.spyOn(String.prototype, 'localeCompare').mockReturnValue(1);
    try {
      const issues = expectIssueCodes(classifyPreScannedTraceCoverage({
        trace: preScanned({
          events: [],
          verification: [READY_ASSERTION],
          verificationCoverage: { unknown: -1 },
        }),
        criteria,
        runValues: { values: new Map() },
      }), [
        'verification-coverage-id-missing',
        'verification-coverage-id-unknown',
        'verification-coverage-index-invalid',
      ]);

      expect(issues.slice(1).map(({ code }) => code)).toEqual([
        'verification-coverage-id-unknown',
        'verification-coverage-index-invalid',
      ]);
      expect(localeCompare).not.toHaveBeenCalled();
    } finally {
      localeCompare.mockRestore();
    }
  });

  it('accepts exact success-to-terminal-index coverage including prototype-shaped IDs', () => {
    const prototypeCriteria = [trusted('constructor', 'Ready')];
    const trace = preScanned({
      events: [],
      verification: [READY_ASSERTION],
      verificationCoverage: { constructor: 0 },
    });
    const result = expectSuccess(classifyPreScannedTraceCoverage({
      trace,
      criteria: prototypeCriteria,
      runValues: { values: new Map() },
    }));

    expect(result.kind).toBe('covered');
  });

  it.each([
    ['missing ID', {}, ['verification-coverage-id-missing']],
    ['unknown ID', { ready: 0, unknown: 1 }, ['verification-coverage-id-unknown', 'verification-coverage-index-invalid']],
    ['gap', { ready: 1 }, ['verification-coverage-index-invalid']],
    ['negative index', { ready: -1 }, ['verification-coverage-index-invalid']],
  ] as const)('rejects %s in verification coverage', (_name, verificationCoverage, codes) => {
    expectIssueCodes(classifyPreScannedTraceCoverage({
      trace: preScanned({ events: [], verification: [READY_ASSERTION], verificationCoverage }),
      criteria,
      runValues: { values: new Map() },
    }), codes);
  });

  it('rejects coverage that leaves a terminal verification index unmapped', () => {
    expectIssueCodes(classifyPreScannedTraceCoverage({
      trace: preScanned({
        events: [],
        verification: [READY_ASSERTION, { ...READY_ASSERTION, text: 'Account ready' }],
        verificationCoverage: { ready: 0 },
      }),
      criteria,
      runValues: { values: new Map() },
    }), ['verification-coverage-index-invalid']);
  });

  it('rejects duplicate terminal indices and action IDs', () => {
    expectIssueCodes(classifyPreScannedTraceCoverage({
      trace: preScanned({
        events: [],
        verification: [READY_ASSERTION, { ...READY_ASSERTION, text: 'Done' }],
        verificationCoverage: { first: 0, second: 0 },
      }),
      criteria: [trusted('first', 'Ready'), trusted('second', 'Done')],
      runValues: { values: new Map() },
    }), ['verification-coverage-index-duplicate', 'verification-coverage-index-invalid']);

    expectIssueCodes(classifyPreScannedTraceCoverage({
      trace: preScanned({
        events: [],
        verification: [READY_ASSERTION],
        verificationCoverage: { click: 0, ready: 0 },
      }),
      criteria: [trusted('click', 'Click', 'action'), trusted('ready', 'Ready')],
      runValues: { values: new Map() },
    }), ['verification-coverage-id-action', 'verification-coverage-index-duplicate']);
  });

  it('rejects terminal url-matches', () => {
    expectIssueCodes(classifyPreScannedTraceCoverage({
      trace: preScanned({
        events: [],
        verification: [{ type: 'assert', check: 'url-matches', pattern: '/ready$' }],
        verificationCoverage: { ready: 0 },
      }),
      criteria,
      runValues: { values: new Map() },
    }), ['terminal-url-matches-forbidden']);
  });

  it('rejects a terminal assertion repeated from events after run-value materialization', () => {
    expectIssueCodes(classifyPreScannedTraceCoverage({
      trace: preScanned({
        events: [{ type: 'assert', check: 'text-visible', text: 'Hello {{run.user}}' }],
        verification: [{ type: 'assert', check: 'text-visible', text: 'Hello Ada' }],
        verificationCoverage: { ready: 0 },
      }),
      criteria,
      runValues: { values: new Map([['user', 'Ada']]) as never },
    }), ['verification-assertion-repeated']);
  });

  it('compares the full assertion value, not only its check discriminant', () => {
    const result = expectSuccess(classifyPreScannedTraceCoverage({
      trace: preScanned({
        events: [{ type: 'assert', check: 'text-visible', text: 'Loading' }],
        verification: [READY_ASSERTION],
        verificationCoverage: { ready: 0 },
      }),
      criteria,
      runValues: { values: new Map() },
    }));

    expect(result.kind).toBe('covered');
  });

  it.each([
    ['text-visible repeated after run substitution',
      { type: 'assert', check: 'text-visible', text: 'Hello {{run.user}}' },
      { type: 'assert', check: 'text-visible', text: 'Hello Ada' }, true],
    ['text-visible neighboring text',
      { type: 'assert', check: 'text-visible', text: 'Hello Ada' },
      { type: 'assert', check: 'text-visible', text: 'Hello Grace' }, false],
    ['text-equals repeated despite key order',
      { type: 'assert', check: 'text-equals', element: TARGET, text: 'Ready' },
      { text: 'Ready', element: { name: 'Ready', role: 'status', strategy: 'accessibility' }, check: 'text-equals', type: 'assert' }, true],
    ['text-equals neighboring target name',
      { type: 'assert', check: 'text-equals', element: TARGET, text: 'Ready' },
      { type: 'assert', check: 'text-equals', element: { ...TARGET, name: 'Other' }, text: 'Ready' }, false],
    ['element-visible repeated despite key order',
      { type: 'assert', check: 'element-visible', element: TARGET },
      { element: { name: 'Ready', role: 'status', strategy: 'accessibility' }, check: 'element-visible', type: 'assert' }, true],
    ['element-visible neighboring target role',
      { type: 'assert', check: 'element-visible', element: TARGET },
      { type: 'assert', check: 'element-visible', element: { ...TARGET, role: 'alert' } }, false],
    ['element-count repeated at exact zero',
      { type: 'assert', check: 'element-count', element: TARGET, count: 0 },
      { count: 0, element: { name: 'Ready', role: 'status', strategy: 'accessibility' }, check: 'element-count', type: 'assert' }, true],
    ['element-count neighboring count',
      { type: 'assert', check: 'element-count', element: TARGET, count: 0 },
      { type: 'assert', check: 'element-count', element: TARGET, count: 1 }, false],
  ] as const)(
    '%s uses the complete materialized canonical descriptor',
    (_name, event, terminal, repeated) => {
      const result = classifyPreScannedTraceCoverage({
        trace: preScanned({
          events: [event as TraceAssert],
          verification: [terminal as TraceAssert],
          verificationCoverage: { ready: 0 },
        }),
        criteria,
        runValues: { values: new Map([['user', 'Ada']]) as never },
      });
      if (repeated) {
        expectIssueCodes(result, ['verification-assertion-repeated']);
      } else {
        expectSuccess(result);
      }
    },
  );

  it('accepts exact element-count zero as terminal proof unless it repeats an event', () => {
    const zero = { type: 'assert' as const, check: 'element-count' as const, element: TARGET, count: 0 };
    expectSuccess(classifyPreScannedTraceCoverage({
      trace: preScanned({ events: [], verification: [zero], verificationCoverage: { ready: 0 } }),
      criteria,
      runValues: { values: new Map() },
    }));
    expectIssueCodes(classifyPreScannedTraceCoverage({
      trace: preScanned({ events: [zero], verification: [zero], verificationCoverage: { ready: 0 } }),
      criteria,
      runValues: { values: new Map() },
    }), ['verification-assertion-repeated']);
  });
});
