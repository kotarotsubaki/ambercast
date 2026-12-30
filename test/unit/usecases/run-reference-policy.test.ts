import { expect, it } from 'vitest';
import { Step, TraceRecord, type TraceAction, type TraceAssert } from '#core/ir/schema.js';
import { detectSecretLiteral } from '#usecases/generator-secret-policy.js';
import {
  inspectReferenceField,
  inspectTraceEntryReferences,
  traceHasUnreplacedUrl,
  traceReferenceField,
  RUN_REFERENCE_FIXES,
  validateRunReferences,
  type RunReferenceIssue,
} from '#usecases/run-reference-policy.js';

const referenceText = '{{name}}';
const element = { strategy: 'accessibility', role: 'textbox', name: referenceText } as const;
const navigate = (url: string): TraceAction => ({ type: 'navigate', url });
const fill = (value: string): TraceAction => ({ type: 'fill', element, value });
const visible = (value: string): TraceAssert => ({ type: 'assert', check: 'text-visible', text: value });
const pattern = (value: string): TraceAssert => ({ type: 'assert', check: 'url-matches', pattern: value });
const nonReferenceEntries = [
  { type: 'click', element },
  { type: 'press', element, key: 'Enter' },
  { type: 'fill-secret', element, secretRef: '{{secrets.PASSWORD}}' },
  { type: 'assert', check: 'element-visible', element },
  { type: 'assert', check: 'element-count', element, count: 2 },
] as const satisfies readonly (TraceAction | TraceAssert)[];

it.each([
  [navigate(referenceText), ['action', 'url']],
  [fill(referenceText), ['action', 'value']],
  [visible(referenceText), ['check', 'text']],
  [{ type: 'assert', check: 'text-equals', element, text: referenceText }, ['check', 'text']],
  [pattern(referenceText), ['check', 'pattern']],
] as const satisfies readonly (readonly [TraceAction | TraceAssert, readonly string[]])[])(
  'selects the reference field in %j',
  (entry, path) => {
    expect(traceReferenceField(entry)).toStrictEqual({ path, value: referenceText });
  },
);

it.each(nonReferenceEntries)('finds no reference field in %j', (entry) => {
  expect(traceReferenceField(entry)).toBeUndefined();
  expect(inspectTraceEntryReferences(entry, new Set(['name']))).toBeUndefined();
});

it.each([
  [fill('Hello {{run.name}} {{other}}'), []],
  [fill('{{name}} {{run.name}} {{run.missing}} {{run.bad.name}} {{name}}'),
    ['ambiguous', 'not-captured', 'malformed', 'ambiguous']],
  [navigate('{{run.missing}}/{{other}}/{{run.missing}}/{{run.bad.name}}'),
    ['url-unreplaced', 'not-captured', 'not-captured', 'malformed']],
  [visible('{{constructor}} {{__proto__}} {{run.constructor}} {{run.__proto__}}'),
    ['not-captured', 'not-captured']],
] as const)('inspects references in %j in verdict order', (entry, reasons) => {
  const path = entry.type === 'navigate' ? ['action', 'url']
    : entry.type === 'fill' ? ['action', 'value'] : ['check', 'text'];
  expect(inspectTraceEntryReferences(entry, new Set(['name']))).toStrictEqual({ path, reasons });
});

it.each([0, 1, 2])('detects an unreplaced URL in event %i', (index) => {
  const events = [navigate('/first'), navigate('/middle'), navigate('/last')];
  events[index] = navigate('/docs/{{name}}');
  expect(traceHasUnreplacedUrl(TraceRecord.parse({ events, verification: [visible('Done')] }))).toBe(true);
});

it.each([
  ['/docs/{{name', true],
  ['/docs/{{{name}}', true],
  ['/docs/{{{run.x}}', false],
  ['/docs/{{{{run.x}}', true],
  ['/docs/%7B%7Bname%7D%7D', false],
  ['/docs/{{run.x}}', false],
  ['/docs/{{run.x }}', false],
  ['/docs/{{run.x', false],
  ['/docs/{{run.uncaptured}}', false],
] as const)('checks only unreplaced braces in navigate URL %s', (url, expected) => {
  const trace = TraceRecord.parse({
    events: [fill(referenceText), pattern('{{broken'), visible(referenceText), navigate(url)],
    verification: [pattern('{{broken')],
  });
  expect(traceHasUnreplacedUrl(trace)).toBe(expected);
});

it.each(['url', 'value', 'text', 'pattern', 'instruction'] as const)(
  'classifies references in %s using separate name sets',
  (fieldKind) => {
    expect(inspectReferenceField(
      fieldKind,
      '{{run.available}} {{available}} {{run.other}} {{other}} {{run.bad.name}} {{run.other}} {{run.open',
      { captured: new Set(['available']), ambiguous: new Set(['other']) },
    )).toStrictEqual([
      ...(fieldKind === 'url' ? [{ reason: 'url-unreplaced', token: '{{available}}' }] : []),
      { reason: 'not-captured', token: '{{run.other}}' },
      ...(fieldKind === 'url' ? [] : [{ reason: 'ambiguous', token: '{{other}}' }]),
      { reason: 'malformed', token: '{{run.bad.name}}' },
      { reason: 'not-captured', token: '{{run.other}}' },
      { reason: 'malformed' },
    ]);
  },
);

const span = { startLine: 1, startColumn: 1, endLine: 1, endColumn: 6 };
const intent = { description: 'Input', roleHint: 'textbox', sourceSpan: span };
const quotedIntent = { ...intent, quote: { text: 'Input', sourceSpan: span } };
const fields = [
  ['url', { kind: 'action', action: 'navigate' }],
  ['value', { kind: 'action', action: 'fill', intent }],
  ['text', { kind: 'assert', check: 'text-visible' }],
  ['text', { kind: 'assert', check: 'text-equals', intent: quotedIntent }],
  ['pattern', { kind: 'assert', check: 'url-matches' }],
  ['instruction', { kind: 'ai', instructionCoverage: [{ id: 'a', kind: 'action', sourceSpan: span }] }],
] as const;

function field([name, shape]: typeof fields[number], value: string, id = 'use'): Step {
  return Step.parse({ ...shape, [name]: value, id, target: 'app' });
}

function capture(variable: string, target = 'app', id = 'read'): Step {
  return Step.parse({ id, kind: 'capture', target, intent, variable });
}

function issue(reason: RunReferenceIssue['reason'], index: number, name: RunReferenceIssue['path'][2], token?: string, stepId = 'use') {
  return { reason, path: ['steps', index, name], stepId, ...(token === undefined ? {} : { token }) };
}

it.each([
  ['{{publicUrl}}', [issue('url-unreplaced', 1, 'url', '{{publicUrl}}')]],
  ['/a/{{ x }}', [issue('url-unreplaced', 1, 'url', '{{ x }}')]],
  ['{{x', [issue('url-unreplaced', 1, 'url')]],
  ['/{{run.ok}}/{{x}}', [issue('url-unreplaced', 1, 'url', '{{x}}')]],
  ['{{ run.ok }}', [issue('url-unreplaced', 1, 'url', '{{ run.ok }}')]],
  ['/docs/%7B%7Bx%7D%7D', []],
  ['/a', []],
  ['{{run.ok}}', []],
  ['{{run.o', [issue('malformed', 1, 'url')]],
  ['{{run.ok }}', [issue('malformed', 1, 'url', '{{run.ok }}')]],
  ['{{{run.ok}}{', []],
] as const)('TEST-2 classifies navigation %s', (value, expected) => {
  expect(validateRunReferences([capture('ok'), field(fields[0], value)])).toStrictEqual(expected);
});

for (const entry of fields) {
  const [name, shape] = entry;
  it.each([
    ['{{run.a.b}}', '{{run.a.b}}'],
    ['{{run.a-b}}', '{{run.a-b}}'],
    ['{{run.}}', undefined],
    ['{{run.a', undefined],
    ['{{run.bad {{run.ok}}', undefined],
  ])('TEST-3 rejects malformed %s in ' + JSON.stringify(shape), (value, token) => {
    expect(validateRunReferences([capture('ok'), field(entry, value)])).toStrictEqual([issue('malformed', 1, name, token)]);
  });
}

const use = field(fields[1], '{{run.x}}');
it.each([
  ['earlier', [capture('x'), use], []],
  ['next', [use, capture('x')], [issue('not-captured', 0, 'value', '{{run.x}}')]],
  ['missing', [use], [issue('not-captured', 0, 'value', '{{run.x}}')]],
  ['earlier on another target', [capture('x', 'other'), use], []],
  ['twice', [capture('x'), capture('x', 'app', 'read-again'), use], []],
  ['underscore', [field(fields[1], '{{run._x}}')], [issue('not-captured', 0, 'value', '{{run._x}}')]],
  ['uppercase', [field(fields[1], '{{run.X}}')], [issue('not-captured', 0, 'value', '{{run.X}}')]],
] as const)('TEST-4 tracks captures: %s', (_name, steps, expected) => {
  expect(validateRunReferences(steps)).toStrictEqual(expected);
});

for (const entry of fields.slice(1)) {
  const [name, shape] = entry;
  it.each([
    ['{{name}}', '{{name}}'],
    ['{{ name }}', '{{ name }}'],
    ['{{ run.name }}', '{{ run.name }}'],
    ['{{{name}}}', '{{name}}'],
  ])('TEST-5 classifies %s against earlier and later captures in ' + JSON.stringify(shape), (value, token) => {
    const read = capture('name');
    const step = field(entry, value);
    expect([
      validateRunReferences([read, step]),
      validateRunReferences([step, read]),
      validateRunReferences([step]),
    ]).toStrictEqual([[issue('ambiguous', 1, name, token)], [issue('ambiguous', 0, name, token)], []]);
  });

  it.each(['{{Name}}', '{{ name | upper }}', '{{}}', '{name}', '{{{{run.ok}}name}}'])(
    'TEST-5 accepts literal %s in ' + JSON.stringify(shape), (value) => {
      expect(validateRunReferences([capture('name'), capture('ok', 'app', 'read-ok'), field(entry, value)])).toStrictEqual([]);
    },
  );
}

it('TEST-6 orders navigation first within its field and retains duplicate issues', () => {
  const steps = [
    field(fields[1], '{{run.missing}}', 'fill'),
    field(fields[0], '{{run.a-b}}/{{x}}/{{run.a-b}}/{{x}}', 'visit'),
    field(fields[2], '{{x}}', 'check'),
    capture('x'),
  ];
  expect(validateRunReferences(steps)).toStrictEqual([
    issue('not-captured', 0, 'value', '{{run.missing}}', 'fill'),
    issue('url-unreplaced', 1, 'url', '{{x}}', 'visit'),
    issue('malformed', 1, 'url', '{{run.a-b}}', 'visit'),
    issue('malformed', 1, 'url', '{{run.a-b}}', 'visit'),
    issue('ambiguous', 2, 'text', '{{x}}', 'check'),
  ]);
});

it('TEST-6 orders mixed tokens after excluding an overlapping bare token', () => {
  expect(validateRunReferences([capture('x'), field(fields[1], '{{run.bad {{x}} {{run.missing}} {{x}}')])).toStrictEqual([
    issue('malformed', 1, 'value'),
    issue('not-captured', 1, 'value', '{{run.missing}}'),
    issue('ambiguous', 1, 'value', '{{x}}'),
  ]);
});

it('TEST-6 leaves the complete input unchanged', () => {
  const steps = [capture('x'), field(fields[0], ' /a/{{ x }} '), field(fields[1], '{{run.x}} {{x}}')];
  const original = structuredClone(steps);
  validateRunReferences(steps);
  expect(steps).toStrictEqual(original);
});

it('TEST-10 pins retry guidance for every reason', () => {
  expect(RUN_REFERENCE_FIXES).toStrictEqual({
    'url-unreplaced': 'Keep the destination the prompt asks for. If it is a captured value, write {{run.<variable>}} with the variable of the earlier step that captures it. Use %7B%7B and %7D%7D only if the prompt asks for a literal address that contains double braces.',
    malformed: 'Keep the value the prompt asks for. Write {{run.<variable>}} with exactly one variable name and no spaces.',
    'not-captured': "Keep the value the prompt asks for. Capture that value in an earlier step, then reference that step's variable. Do not substitute an unrelated variable.",
    ambiguous: 'If this is the captured value, write {{run.<variable>}}. If the prompt asks for this literal text, keep it, give the capture step a different variable name, and update every {{run.<variable>}} that uses it.',
  });
});

const short = 'x'.repeat(64);
const long = 'x'.repeat(65);
const secretLike = 'a' + '0123456789ABCDEF'.repeat(2);
const malformedSecretLike = ['sk', 'test-placeholder'].join('-');

it('TEST-10 uses synthetic bodies classified by the secret detector', () => {
  expect(detectSecretLiteral(secretLike)).toBe('high-entropy-token');
  expect(detectSecretLiteral(malformedSecretLike)).toBe('credential-prefix-sk');
});

function expectDisclosure(entry: typeof fields[number], value: string, reason: RunReferenceIssue['reason'], captures: readonly Step[], token?: string) {
  const actual = validateRunReferences([...captures, field(entry, value)]);
  expect(actual).toStrictEqual([issue(reason, captures.length, entry[0], token)]);
  expect(Object.hasOwn(actual[0]!, 'token')).toBe(token !== undefined);
}

it.each([
  ['{{' + short + '}}', '{{' + short + '}}'],
  ['{{' + long + '}}', undefined],
  ['/a/{{x', undefined],
  ['{{日本}}', undefined],
  ['{{a b}}', undefined],
  ['{{' + secretLike + '}}', undefined],
  ['{{' + long + '}}/{{ok}}', undefined],
])('TEST-10 discloses only an eligible first bare URL token: %s', (value, token) => {
  expectDisclosure(fields[0], value, 'url-unreplaced', [], token);
});

it.each([
  ['{{run.x-' + 'x'.repeat(62) + '}}', true],
  ['{{run.x-' + 'x'.repeat(63) + '}}', false],
  ['{{run.a', false],
  ['{{run.日本}}', false],
  ['{{run.a b}}', false],
  ['{{run.' + malformedSecretLike + '}}', false],
  ['{{run.a.b}}', true],
] as const)('TEST-10 applies disclosure to malformed %s', (value, disclose) => {
  expectDisclosure(fields[1], value, 'malformed', [], disclose ? value : undefined);
});

it.each([[short, true], [long, false], [secretLike, false]] as const)(
  'TEST-10 applies disclosure to uncaptured %s', (body, disclose) => {
    const value = '{{run.' + body + '}}';
    expectDisclosure(fields[1], value, 'not-captured', [], disclose ? value : undefined);
  },
);

it.each([[short, true], [long, false], [secretLike, false], ['x', true]] as const)(
  'TEST-10 applies disclosure to ambiguous %s while preserving its padding', (body, disclose) => {
    const value = '{{ ' + body + ' }}';
    expectDisclosure(fields[1], value, 'ambiguous', [capture(body)], disclose ? value : undefined);
  },
);
