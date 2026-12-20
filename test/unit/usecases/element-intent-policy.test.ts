import { describe, expect, it } from 'vitest';
import { normalizeTestMd } from '#core/ir/normalize.js';
import { GeneratedElementIntent } from '#core/ir/schema.js';
import type { ElementIntent, GeneratedElementIntent as GeneratedIntent } from '#core/ir/schema.js';
import {
  attributeElementIntent,
  validateCommittedElementIntent,
} from '#usecases/element-intent-policy.js';
import type { ElementIntentIssueCode } from '#usecases/element-intent-policy.js';

const SOURCE = '「ログイン」ボタンを押す';
const FULL_SPAN = { startLine: 1, startColumn: 1, endLine: 1, endColumn: 13 };
const QUOTE_SPAN = { startLine: 1, startColumn: 2, endLine: 1, endColumn: 6 };

function proposal(overrides: Partial<GeneratedIntent> = {}): GeneratedIntent {
  return {
    description: 'Press the login button',
    roleHint: 'button',
    startAnchor: 'L1',
    startColumn: 1,
    endAnchor: 'L1',
    endColumn: 13,
    citation: SOURCE,
    quote: { startAnchor: 'L1', startColumn: 2, endAnchor: 'L1', endColumn: 6, text: 'ログイン' },
    ...overrides,
  };
}

function expectAttributionIssues(
  generated: GeneratedIntent,
  source: string,
  codes: readonly ElementIntentIssueCode[],
): void {
  const result = attributeElementIntent(generated, normalizeTestMd(source));
  expect(result.success).toBe(false);
  if (result.success) throw new Error('Expected attribution issues');
  expect(result.issues.map(({ code }) => code)).toEqual(codes);
}

function committed(): ElementIntent {
  return {
    description: 'Press the login button',
    roleHint: 'button',
    sourceSpan: FULL_SPAN,
    quote: { text: 'ログイン', sourceSpan: QUOTE_SPAN },
  };
}

describe('#756 element-intent retry diagnostics', () => {
  it.each([
    ['inner LF', 'Alpha\nBeta', 'L2', 1, 5, 'provider-only'],
    ['whole emoji', '😀', 'L1', 1, 3, 'provider-only'],
    ['Japanese column drift', '送信する', 'L1', 2, 4, '送信'],
  ] as const)('reports the verbatim intent excerpt for %s', (_name, source, endAnchor, startColumn, endColumn, citation) => {
    const range = { startAnchor: 'L1', startColumn, endAnchor, endColumn };
    const result = attributeElementIntent(proposal({ ...range, citation, quote: undefined }), normalizeTestMd(source));
    if (result.success) throw new Error('Expected a citation mismatch');
    const [issue] = result.issues;
    expect([issue?.code, issue?.path]).toStrictEqual(['intent-citation-mismatch', ['citation']]);
    expect(issue?.rejectedRange).toStrictEqual({ ...range, actualText: startColumn === 2 ? '信す' : source });
  });

  it.each([
    ['one-column quote drift', SOURCE, 3, 7, 'ログイン', 'グイン」', true],
    ['whitespace-only quote', '「   」', 2, 5, 'provider-only', '   ', false],
  ] as const)('reports the verbatim quote excerpt for %s', (_name, source, startColumn, endColumn, text, actualText, unpaired) => {
    const range = { startAnchor: 'L1', startColumn, endAnchor: 'L1', endColumn };
    const result = attributeElementIntent(proposal({
      citation: source, endColumn: source.length + 1, quote: { ...range, text },
    }), normalizeTestMd(source));
    if (result.success) throw new Error('Expected quote issues');
    const mismatch = result.issues.find(issue => issue.code === 'quote-text-mismatch');
    expect([mismatch?.code, mismatch?.path]).toStrictEqual(['quote-text-mismatch', ['quote', 'text']]);
    if (unpaired) {
      const pairing = result.issues.find(issue => issue.code === 'quote-unpaired');
      expect([pairing?.code, pairing?.path]).toStrictEqual(['quote-unpaired', ['quote']]);
      expect(pairing).not.toHaveProperty('rejectedRange');
    }
    expect(mismatch?.rejectedRange).toStrictEqual({ ...range, actualText });
  });

  it.each([
    ['ASCII', 4096, ''], ['ASCII', 4097, ''], ['emoji', 4096, '😀'], ['emoji', 4097, '😀'],
  ] as const)('bounds intent and quote excerpts for %s at %i UTF-16 units', (_name, length, prefix) => {
    // Keep provider text short so the extracted span alone determines the boundary.
    const excerpt = prefix + 'x'.repeat(length - prefix.length);
    const range = { startAnchor: 'L1', startColumn: 2, endAnchor: 'L1', endColumn: length + 2 };
    const expected = length === 4096 ? { ...range, actualText: excerpt } : range;
    const intent = proposal({ ...range, citation: 'provider-only', quote: undefined });
    const source = `「${excerpt}」`;
    const quote = proposal({
      ...range, startColumn: 1, endColumn: length + 3, citation: 'provider-only',
      quote: { ...range, text: 'provider-only' },
    });
    expect(GeneratedElementIntent.safeParse(intent).success).toBe(true);
    expect(GeneratedElementIntent.safeParse(quote).success).toBe(true);
    for (const [generated, code, path] of [
      [intent, 'intent-citation-mismatch', ['citation']],
      [quote, 'quote-text-mismatch', ['quote', 'text']],
    ] as const) {
      const result = attributeElementIntent(generated, normalizeTestMd(source));
      if (result.success) throw new Error('Expected attribution issues');
      const issue = result.issues.find(candidate => candidate.code === code);
      expect([issue?.code, issue?.path]).toStrictEqual([code, path]);
      expect.soft(issue?.rejectedRange).toStrictEqual(expected);
      if (length === 4097 && issue?.rejectedRange) expect(issue.rejectedRange).not.toHaveProperty('actualText');
    }
  });

  it.each([
    ['anchor-invalid', ['endAnchor'], 'A', { endAnchor: 'L2' }],
    ['intent-span-invalid', ['endColumn'], '😀', { endColumn: 2 }],
    ['quote-span-invalid', ['quote'], SOURCE, { endColumn: 13, citation: SOURCE, quote: { ...proposal().quote!, endColumn: 2 } }],
    ['intent-span-whitespace-only', ['citation'], '   ', { endColumn: 4 }],
  ] as const)('omits the range for %s', (code, path, source, overrides) => {
    const generated = proposal({ citation: 'A', quote: undefined, ...overrides });
    expect(GeneratedElementIntent.safeParse(generated).success).toBe(true);
    const result = attributeElementIntent(generated, normalizeTestMd(source));
    if (result.success) throw new Error('Expected attribution issues');
    expect(result.issues.map(issue => [issue.code, issue.path])).toStrictEqual([[code, path]]);
    expect(result.issues[0]).not.toHaveProperty('rejectedRange');
  });

  it('omits the range for a committed quote mismatch', () => {
    const result = validateCommittedElementIntent(committed(), normalizeTestMd('「ログイソ」ボタンを押す'));
    if (result.success) throw new Error('Expected a committed quote mismatch');
    expect(result.issues.map(issue => [issue.code, issue.path])).toStrictEqual([
      ['quote-text-mismatch', ['quote', 'text']],
    ]);
    expect(result.issues[0]).not.toHaveProperty('rejectedRange');
  });
});

describe('TEST-I2: provider element-intent attribution (SPEC-I2, SPEC-I3)', () => {
  it('commits the normal source-backed intent', () => {
    const result = attributeElementIntent(proposal(), normalizeTestMd(SOURCE));
    expect(result).toEqual({ success: true, data: committed() });
  });

  it.each([
    ['「ログイン」', '「', '」'],
    ['『ログイン』', '『', '』'],
    ['“ログイン”', '“', '”'],
    ['"ログイン"', '"', '"'],
    ["'ログイン'", "'", "'"],
  ] as const)('accepts paired marks in %s', (source, _open, _close) => {
    const generated = proposal({ citation: source, endColumn: source.length + 1 });
    const result = attributeElementIntent(generated, normalizeTestMd(source));
    expect(result).toEqual({
      success: true,
      data: { ...committed(), sourceSpan: { ...FULL_SPAN, endColumn: source.length + 1 } },
    });
  });

  it.each([
    ['invalid L0 anchor', proposal({ startAnchor: 'L0' }), SOURCE, 'anchor-invalid'],
    ['line beyond source', proposal({ endAnchor: 'L2' }), SOURCE, 'anchor-invalid'],
    ['surrogate boundary split', proposal({ endColumn: 2, citation: '😀' , quote: undefined }), '😀', 'intent-span-invalid'],
    ['zero-width span', proposal({ endColumn: 1, quote: undefined }), SOURCE, 'intent-span-invalid'],
    ['whitespace-only intent', proposal({ endColumn: 4, citation: '   ', quote: undefined }), '   ', 'intent-span-whitespace-only'],
    ['citation differs from source', proposal({ citation: '別の本文' }), SOURCE, 'intent-citation-mismatch'],
    ['zero-width quote span', proposal({ quote: { ...proposal().quote!, endColumn: 2 } }), SOURCE, 'quote-span-invalid'],
    ['quote text differs by one character', proposal({ quote: { ...proposal().quote!, text: 'ログイソ' } }), SOURCE, 'quote-text-mismatch'],
    ['opening and closing marks are unpaired', proposal({ citation: '「ログイン”', endColumn: 7 }), '「ログイン”', 'quote-unpaired'],
    ['quote ends at source end without marks', proposal({ citation: ' ログイン', endColumn: 6 }), ' ログイン', 'quote-unpaired'],
    ['quote lies outside intent span', proposal({ startColumn: 7, citation: 'ボタンを押す' }), SOURCE, 'quote-outside-intent'],
    ['quote contains whitespace only', proposal({ citation: '「   」ボタンを押す', endColumn: 12, quote: { startAnchor: 'L1', startColumn: 2, endAnchor: 'L1', endColumn: 5, text: '   ' } }), '「   」ボタンを押す', 'quote-whitespace-only'],
  ] as const)('reports only %s', (_name, generated, source, code) => {
    expectAttributionIssues(generated, source, [code]);
  });

  it('accepts an intent and quote spanning multiple lines', () => {
    const source = '「ログイン\nボタン」を押す';
    const generated = proposal({
      citation: source,
      endAnchor: 'L2',
      endColumn: 8,
      quote: { startAnchor: 'L1', startColumn: 2, endAnchor: 'L2', endColumn: 4, text: 'ログイン\nボタン' },
    });
    expect(attributeElementIntent(generated, normalizeTestMd(source))).toEqual({
      success: true,
      data: {
        description: generated.description,
        roleHint: 'button',
        sourceSpan: { startLine: 1, startColumn: 1, endLine: 2, endColumn: 8 },
        quote: { text: 'ログイン\nボタン', sourceSpan: { startLine: 1, startColumn: 2, endLine: 2, endColumn: 4 } },
      },
    });
  });

  it('uses coordinates of CRLF-normalized Markdown', () => {
    const generated = proposal({
      citation: SOURCE,
      startAnchor: 'L2', endAnchor: 'L2',
      quote: { startAnchor: 'L2', startColumn: 2, endAnchor: 'L2', endColumn: 6, text: 'ログイン' },
    });
    const result = attributeElementIntent(generated, normalizeTestMd('見出し\r\n' + SOURCE));
    expect(result).toEqual({
      success: true,
      data: {
        ...committed(),
        sourceSpan: { ...FULL_SPAN, startLine: 2, endLine: 2 },
        quote: { text: 'ログイン', sourceSpan: { ...QUOTE_SPAN, startLine: 2, endLine: 2 } },
      },
    });
  });

  it('collects independent anchor and quote issues in path order', () => {
    const generated = proposal({ startAnchor: 'L0', citation: '「ログイン”ボタンを押す' });
    const result = attributeElementIntent(generated, normalizeTestMd('「ログイン”ボタンを押す'));
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected attribution issues');
    expect(result.issues.map(({ code }) => code).sort()).toEqual(['anchor-invalid', 'quote-unpaired']);
    const paths = result.issues.map(({ path }) => JSON.stringify(path));
    expect(paths).toEqual([...paths].sort());
  });

  it('accepts a citation of 4096 UTF-16 characters', () => {
    const citation = 'x'.repeat(4096);
    const generated = proposal({ citation, endColumn: 4097, quote: undefined });
    expect(GeneratedElementIntent.safeParse(generated).success).toBe(true);
    expect(attributeElementIntent(generated, normalizeTestMd(citation))).toEqual({
      success: true,
      data: { description: generated.description, roleHint: 'button', sourceSpan: { ...FULL_SPAN, endColumn: 4097 } },
    });
  });

  it('rejects a citation of 4097 UTF-16 characters at the provider schema boundary', () => {
    const citation = 'x'.repeat(4097);
    const generated = proposal({ citation, endColumn: 4098, quote: undefined });
    attributeElementIntent(generated, normalizeTestMd(citation));
    expect(GeneratedElementIntent.safeParse(generated).success).toBe(false);
  });
});

describe('TEST-I3: committed element-intent revalidation (SPEC-I4)', () => {
  it.each([
    ['quote body changes', '「ログア」ボタンを押す', committed(), 'quote-text-mismatch'],
    ['surrounding quote marks disappear', ' ログイン ボタンを押す', committed(), 'quote-unpaired'],
    ['quote coordinates move outside intent', SOURCE, { ...committed(), sourceSpan: { ...FULL_SPAN, startColumn: 7 } }, 'quote-outside-intent'],
  ] as const)('rejects when %s', (_name, source, intent, code) => {
    const result = validateCommittedElementIntent(intent, normalizeTestMd(source));
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected committed-intent issues');
    expect(result.issues.some((issue) => issue.code === code)).toBe(true);
  });

  it('returns the current extracted intent and quote text for the original source', () => {
    const result = validateCommittedElementIntent(committed(), normalizeTestMd(SOURCE));
    expect(result).toEqual({
      success: true,
      data: committed(),
      extractedText: SOURCE,
      extractedQuoteText: 'ログイン',
    });
  });

  it('returns only extractedText for an unquoted committed intent', () => {
    const intent: ElementIntent = { description: 'Press the login button', sourceSpan: FULL_SPAN };
    const result = validateCommittedElementIntent(intent, normalizeTestMd(SOURCE));
    expect(result).toEqual({ success: true, data: intent, extractedText: SOURCE });
  });
});
