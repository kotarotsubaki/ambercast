import { describe, expect, it } from 'vitest';
import { extractStepRunRefs, locateReferenceTokens, matchBareReferenceTokens, matchRunReferenceTokens, runReferenceField } from '#core/ir/run-ref.js';
import { Step } from '#core/ir/schema.js';

const INTENT = { description: 'Input', roleHint: 'textbox', sourceSpan: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 6 } };
const QUOTED_INTENT = { ...INTENT, quote: { text: 'Input', sourceSpan: INTENT.sourceSpan } };

describe('matchRunReferenceTokens', () => {
  it('preserves valid and malformed tokens in source order', () => {
    expect(matchRunReferenceTokens('a {{run.order.id}} b {{run.order-id}} c {{run.user_name.value}}')).toEqual([
      { raw: '{{run.order.id}}', name: 'order.id', malformed: false },
      { raw: '{{run.order-id}}', name: undefined, malformed: true },
      { raw: '{{run.user_name.value}}', name: 'user_name.value', malformed: false },
    ]);
  });

  it('does not manufacture a token from ordinary braces', () => {
    expect(matchRunReferenceTokens('literal {run.x} {{run}}')).toEqual([]);
  });

  it.each(['{{run.-bad}}', '{{run. bad}}', '{{run.'])('retains malformed prefix %j', (value) => {
    expect(matchRunReferenceTokens(value)).toEqual([{ raw: value, name: undefined, malformed: true }]);
  });
});

describe('extractStepRunRefs', () => {
  it('enumerates every text-bearing step field, preserving field order and duplicates', () => {
    const steps = [
      Step.parse({ id: 'navigate', kind: 'action', action: 'navigate', target: 'app', url: 'https://example.test/{{run.order.id}}/{{run.order.id}}' }),
      Step.parse({ id: 'fill', kind: 'action', action: 'fill', target: 'app', intent: INTENT, value: '{{run.form.value}}' }),
      Step.parse({ id: 'visible', kind: 'assert', check: 'text-visible', target: 'app', text: '{{run.message}}' }),
      Step.parse({ id: 'equals', kind: 'assert', check: 'text-equals', target: 'app', intent: QUOTED_INTENT, text: '{{run.expected}}' }),
      Step.parse({ id: 'url', kind: 'assert', check: 'url-matches', target: 'app', pattern: '/{{run.path}}/' }),
      Step.parse({ id: 'ai', kind: 'ai', target: 'app', instruction: '{{run.first}} then {{run.second}}', instructionCoverage: [{ id: 'a', kind: 'action', sourceSpan: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 } }] }),
    ];

    expect(steps.map(extractStepRunRefs)).toEqual([
      ['{{run.order.id}}', '{{run.order.id}}'], ['{{run.form.value}}'], ['{{run.message}}'], ['{{run.expected}}'], ['{{run.path}}'], ['{{run.first}}', '{{run.second}}'],
    ]);
  });

  it('retains malformed references as raw obligations instead of dropping them', () => {
    const step = Step.parse({ id: 'fill', kind: 'action', action: 'fill', target: 'app', intent: INTENT, value: '{{run.bad-name}} and {{run.good_name}}' });

    expect(extractStepRunRefs(step)).toEqual(['{{run.bad-name}}', '{{run.good_name}}']);
  });
});

it.each([
  [{ kind: 'action', action: 'navigate', url: '{{x}}' }, 'url'],
  [{ kind: 'action', action: 'fill', intent: INTENT, value: '{{x}}' }, 'value'],
  [{ kind: 'assert', check: 'text-visible', text: '{{x}}' }, 'text'],
  [{ kind: 'assert', check: 'text-equals', intent: QUOTED_INTENT, text: '{{x}}' }, 'text'],
  [{ kind: 'assert', check: 'url-matches', pattern: '{{x}}' }, 'pattern'],
  [{ kind: 'ai', instruction: '{{x}}', instructionCoverage: [{ id: 'a', kind: 'action', sourceSpan: INTENT.sourceSpan }] }, 'instruction'],
] as const)('TEST-2–5 selects the reference field %j', (fields, name) => {
  expect(runReferenceField(Step.parse({ id: 'step', target: 'app', ...fields }))).toStrictEqual({ name, value: '{{x}}' });
});

it.each([
  { kind: 'action', action: 'click', intent: INTENT },
  { kind: 'action', action: 'press', intent: INTENT, key: 'Enter' },
  { kind: 'action', action: 'fill-secret', intent: INTENT, secretRef: '{{secrets.PASSWORD}}' },
  { kind: 'assert', check: 'element-visible', intent: QUOTED_INTENT },
  { kind: 'assert', check: 'element-count', intent: QUOTED_INTENT, count: 1 },
  { kind: 'capture', intent: INTENT, variable: 'x' },
])('TEST-2–5 excludes steps without reference fields %j', (fields) => {
  expect(runReferenceField(Step.parse({ id: 'step', target: 'app', ...fields }))).toBeUndefined();
});

it('TEST-5 preserves bare spelling, whitespace, nested braces and repeats', () => {
  expect(matchBareReferenceTokens('{{x}} {{ x }} {{ run.x }} {{{x}}} {{\tx\n}} {{x}}')).toStrictEqual([
    { raw: '{{x}}', name: 'x' },
    { raw: '{{ x }}', name: 'x' },
    { raw: '{{ run.x }}', name: 'x' },
    { raw: '{{x}}', name: 'x' },
    { raw: '{{\tx\n}}', name: 'x' },
    { raw: '{{x}}', name: 'x' },
  ]);
});

it.each([
  '{{run.x}}', '{{run.x }}', '{{x|y}}', '{{}}', '{x}', '{{ a b }}', '{{日本}}', '{{{{run.ok}}name}}',
])('TEST-5 finds no bare token in %s', (value) => {
  expect(matchBareReferenceTokens(value)).toStrictEqual([]);
});

it('TEST-5 discards a bare token inside a malformed run token', () => {
  expect(matchBareReferenceTokens('{{run.bad {{x}} {{y}}')).toStrictEqual([{ raw: '{{y}}', name: 'y' }]);
});

it('TEST-6 locates mixed tokens in source order with half-open offsets', () => {
  const value = 'a {{x}} {{run.ok}} {{run.bad {{x}} {{y}}';
  const tokens = locateReferenceTokens(value);
  expect(tokens).toStrictEqual([
    { form: 'bare', raw: '{{x}}', name: 'x', malformed: false, start: 2, end: 7 },
    { form: 'run', raw: '{{run.ok}}', name: 'ok', malformed: false, start: 8, end: 18 },
    { form: 'run', raw: '{{run.bad {{x}}', name: undefined, malformed: true, start: 19, end: 34 },
    { form: 'bare', raw: '{{y}}', name: 'y', malformed: false, start: 35, end: 40 },
  ]);
  for (const { start, end, raw } of tokens) expect(value.slice(start, end)).toBe(raw);
});

it('TEST-6 preserves the exact public run token shape', () => {
  expect(matchRunReferenceTokens('{{x}} {{run.a}} {{run.a-b}}')).toStrictEqual([
    { raw: '{{run.a}}', name: 'a', malformed: false },
    { raw: '{{run.a-b}}', name: undefined, malformed: true },
  ]);
});

it.each([
  ['opening braces', '{'.repeat(200_000), 0, 0],
  ['unclosed whitespace', '{{' + ' '.repeat(200_000), 0, 0],
  ['bare references', '{{x}}'.repeat(40_000), 40_000, 0],
  ['run references', '{{run.a}}'.repeat(22_222), 0, 22_222],
] as const)('TEST-6 scans 200k characters of %s within two seconds', (_name, value, bare, run) => {
  const start = performance.now();
  const counts = [locateReferenceTokens(value).length, matchBareReferenceTokens(value).length, matchRunReferenceTokens(value).length];
  expect(performance.now() - start).toBeLessThan(2000);
  expect(counts).toStrictEqual([bare + run, bare, run]);
});
