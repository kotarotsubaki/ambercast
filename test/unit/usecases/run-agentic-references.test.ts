import { expect, it, vi } from 'vitest';
import {
  AgenticReferenceInvalidError, AgenticReferenceRejection,
} from '#core/errors/agentic-reference-rejection.js';
import { IntegrityViolationError } from '#core/errors/integrity-violation-error.js';
import type { InstructionCoveredAiAgenticRequest } from '#ports/ai.js';
import type { run } from '#usecases/run.js';
import { buildRunReport } from '#usecases/run-report.js';
import { assertDiagnosable, assertZeroAiCalls } from '../../support/report-assertions.js';
import { aiStep, EMAIL, SUBMIT, type TestStep } from '../../support/run-scenario.js';
import { capture, publicUrl, scenario, visible } from '../../support/run-agentic-scenario.js';

type Controller = InstructionCoveredAiAgenticRequest['controller'];
type Reason = AgenticReferenceRejection['reason'];
type Outcome = Awaited<ReturnType<typeof run>>;
const success = { outcome: 'success' } as const;
const navigate = (url: string) => ({ type: 'navigate', url } as const);
const fill = (value: string) => ({ type: 'fill', element: EMAIL, value } as const);
const fields = [
  { name: 'navigate', tool: 'ambercast_perform', path: ['action', 'url'], send: (c: Controller, s: string) => c.perform(navigate(s)) },
  { name: 'fill', tool: 'ambercast_perform', path: ['action', 'value'], send: (c: Controller, s: string) => c.perform(fill(s)) },
  { name: 'text-visible', tool: 'ambercast_evaluate_assert', path: ['check', 'text'], send: (c: Controller, s: string) => c.evaluateAssert(visible(s)) },
  { name: 'text-equals', tool: 'ambercast_evaluate_assert', path: ['check', 'text'], send: (c: Controller, s: string) => c.evaluateAssert({ type: 'assert', check: 'text-equals', element: EMAIL, text: s }) },
  { name: 'url-matches', tool: 'ambercast_evaluate_assert', path: ['check', 'pattern'], send: (c: Controller, s: string) => c.evaluateAssert({ type: 'assert', check: 'url-matches', pattern: s }) },
] as const;
const [urlField, fillField, textField] = fields;
type Field = typeof fields[number];

async function rejected(controller: Controller, field: Field, input: string, reason: Reason, criterion?: string) {
  const inputCall = criterion === undefined ? field.send(controller, input) : controller.evaluateAssert(visible(input), criterion);
  const result = await inputCall.then(() => undefined, (error: unknown) => error);
  expect(result).toBeInstanceOf(AgenticReferenceRejection);
  expect(result).toMatchObject({ name: 'AgenticReferenceRejection', tool: field.tool, reason, path: field.path });
  expect((result as Error).message).not.toContain(input);
}

const report = (outcome: Outcome) => buildRunReport({
  startedAt: '2026-08-09T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false }, outcome,
});
function finalError(outcome: Outcome, field: Field) {
  expect(outcome.results[0]?.error).toBeInstanceOf(AgenticReferenceInvalidError);
  const result = report(outcome);
  assertDiagnosable(result.envelope);
  expect(result.exitCode).toBe(3);
  expect(result.envelope.errors[0]).toMatchObject({
    code: 'AI_RESPONSE_INVALID',
    message: `The ${field.tool} input contains an invalid run reference.`,
  });
  expect(result.envelope.errors[0]).toHaveProperty('details', { issues: [{ code: 'schema-mismatch', path: field.path }] });
}


async function pass(c: Controller, text = 'Dashboard ready', criterion = 'dashboard-reached') {
  expect((await c.evaluateAssert(visible(text), criterion)).passed).toBe(true);
}

function passed(outcome: Outcome) {
  expect(outcome.results[0]?.error).toBeUndefined();
  expect(outcome.results[0]?.result.status).toBe('passed');
}

it.each([
  ['{{publicUrl}}', 'url-unreplaced'], ['{{other}}', 'url-unreplaced'], ['/a/{{x', 'url-unreplaced'],
  ['{{ run.publicUrl }}', 'url-unreplaced'], ['{{run.publicUrl }}', 'malformed'], ['{{run.none}}', 'not-captured'],
] as const)('TEST-1 rejects navigate %s before browser operations', async (text, reason) => {
  const test = await scenario(async ({ controller }) => {
    const before = test.session.operations().slice();
    await rejected(controller, urlField, text, reason);
    expect(test.session.operations()).toEqual(before);
    return success;
  });
  finalError(await test.execute(), urlField);
});

it.each([
  ['{{run.publicUrl}}', publicUrl], ['/docs/%7B%7Bx%7D%7D', 'https://example.test/docs/%7B%7Bx%7D%7D'],
])('TEST-1 opens %s at the expected URL', async (text, expected) => {
  const test = await scenario(async ({ controller }) => {
    await controller.perform(navigate(text));
    await pass(controller);
    return success;
  });
  passed(await test.execute());
  expect(await test.session.currentUrl()).toBe(expected);
});

for (const field of fields.slice(1)) {
  it.each(['{{publicUrl}}', '{{ publicUrl }}'])('TEST-2 questions %s in ' + field.name, async (text) => {
    const test = await scenario(async ({ controller }) => {
      await rejected(controller, field, text, 'ambiguous');
      return success;
    });
    finalError(await test.execute(), field);
  });

  it.each(['{{other}}', '{{PublicUrl}}', '{{ publicUrl | upper }}', '{publicUrl}', '{{later}}', '{{name}}'])(
    'TEST-2 sends %s unchanged in ' + field.name, async (text) => {
      const steps = text === '{{name}}' ? [aiStep()] :
        [capture('publicUrl'), aiStep(), ...(text === '{{later}}' ? [capture('later')] : [])];
      const test = await scenario(async ({ controller }) => {
        const start = test.session.operations().length;
        await field.send(controller, text);
        const operation = test.session.operations().slice(start)
          .find(({ type }) => type === 'perform' || type === 'evaluate-assert');
        const payload = operation?.type === 'perform' ? operation.action :
          operation?.type === 'evaluate-assert' ? operation.check : undefined;
        expect(payload).toHaveProperty(field.path[1], text);
        await controller.snapshotForResolution();
        return success;
      }, { steps });
      passed(await test.execute());
    },
  );
}

it('TEST-2b evaluates a confirmed literal and replays the saved proof without AI', async () => {
  const text = '{{title}}';
  const test = await scenario(async ({ controller }) => {
    await rejected(controller, textField, text, 'ambiguous');
    await pass(controller, text);
    return success;
  }, { browser: { onEvaluateAssert: (check) => expect(check).toEqual({ check: 'text-visible', text }) } });
  passed(await test.execute());
  expect(await test.trace()).toEqual({
    events: [], verification: [visible(text)], verificationCoverage: { 'dashboard-reached': 0 },
  });
  test.resolveAiExecutor.mockClear();
  const replay = await test.execute(false);
  passed(replay);
  expect(test.resolveAiExecutor).not.toHaveBeenCalled();
  assertZeroAiCalls(report(replay).envelope);
  expect(test.session.operations().filter(({ type }) => type === 'evaluate-assert')).toHaveLength(2);
});

it('TEST-2b shares whole-text memory across tools and fields for one step', async () => {
  const text = '{{title}}';
  let calls = 0;
  const test = await scenario(async ({ controller }) => {
    await rejected(controller, textField, text, 'ambiguous');
    if (++calls === 1) {
      await fillField.send(controller, text);
      await fields[4].send(controller, text);
      await rejected(controller, textField, 'Hello {{title}}', 'ambiguous');
      await rejected(controller, urlField, text, 'url-unreplaced');
      await controller.perform(navigate('/dashboard'));
    }
    await pass(controller, text);
    return success;
  }, { steps: [capture('title', SUBMIT), aiStep(), aiStep('another-ai')] });
  passed(await test.execute());
  expect(calls).toBe(2);
  expect(test.session.operations()).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'perform', action: expect.objectContaining({ type: 'fill', value: text }) }),
    { type: 'evaluate-assert', check: { check: 'url-matches', pattern: text } },
  ]));
});

it.each([
  ['{{run.title }}', 'malformed'], ['{{run.none}}', 'not-captured'],
] as const)('TEST-2b still rejects %s in previously questioned mixed text', async (suffix, reason) => {
  const input = `{{title}}/${suffix}`;
  const test = await scenario(async ({ controller }) => {
    await rejected(controller, textField, input, 'ambiguous');
    await rejected(controller, textField, input, reason);
    return success;
  });
  finalError(await test.execute(), textField);
});

it('TEST-3 rejects a bad fill before binding a missing element or looking up secrets', async () => {
  const resolve = vi.fn(() => undefined);
  const test = await scenario(async ({ controller }) => {
    const bindCalls = test.session.bindCalls();
    const before = test.session.operations().slice();
    const missing = { ...EMAIL, name: 'Missing textbox' };
    const field = { ...fillField, send: (c: Controller, value: string) => c.perform({ ...fill(value), element: missing }) };
    await rejected(controller, field, '{{publicUrl}}', 'ambiguous');
    expect(test.session.bindCalls()).toBe(bindCalls);
    expect(resolve).not.toHaveBeenCalled();
    expect(test.session.operations()).toEqual(before);
    return success;
  }, { deps: { secrets: { resolve } } });
  finalError(await test.execute(), fillField);
});

it.each(fields.slice(1))('TEST-3 reports exact mixed-reference diagnostics in $name', async (field) => {
  const test = await scenario(async ({ controller }) => {
    await rejected(controller, field, '{{run.none}}/{{run.title }}', 'not-captured');
    await rejected(controller, field, '{{run.title }}/{{run.none}}', 'malformed');
    return success;
  });
  finalError(await test.execute(), field);
});

it.each([
  ['https://other.example/{{x}}', publicUrl],
  ['{{run.publicUrl}}/{{x}}', 'https://other.example/dashboard'],
  [publicUrl, publicUrl],
])('TEST-3 preserves integrity for %s', async (input, capturedUrl) => {
  const test = await scenario(async ({ controller }) => {
    await controller.perform(navigate(input));
    return success;
  }, { capturedUrl });
  expect((await test.execute()).results[0]?.error).toBeInstanceOf(IntegrityViolationError);
  expect(test.executor.agenticRequests).toHaveLength(1);
  expect(test.session.operations().filter(({ type }) => type === 'perform')).toEqual([]);
});

it.each([
  { field: urlField, input: `${publicUrl}/{{x}}` },
  { field: fillField, input: `${publicUrl}/{{publicUrl}}` },
  { field: textField, input: `${publicUrl}/{{publicUrl}}` },
])('TEST-3 rejects a captured literal containing an invalid reference in $field.name', async ({ field, input }) => {
  const test = await scenario(async ({ controller }) => {
    await field.send(controller, input);
    return success;
  }, { capturedUrl: input });
  expect((await test.execute()).results[0]?.error).toBeInstanceOf(IntegrityViolationError);
  expect(test.executor.agenticRequests).toHaveLength(1);
  expect(test.session.operations().filter(({ type }) => type === 'perform' || type === 'evaluate-assert')).toEqual([]);
});

it.each([
  { first: textField, last: fields[4] },
  { first: fields[4], last: textField },
])('TEST-6 replaces the $first.name rejection with the $last.name rejection', async ({ first, last }) => {
  const test = await scenario(async ({ controller }) => {
    await rejected(controller, first, '{{run.none}}', 'not-captured');
    await rejected(controller, last, '{{run.title }}', 'malformed');
    return success;
  });
  finalError(await test.execute(), last);
});

it.each([
  ['https://other.example/{{run.none}}', 'not-captured'],
  ['https://other.example/{{x}}/{{run.none}}', 'url-unreplaced'],
] as const)('TEST-3 skips the origin check for unresolved destinations in %s', async (input, reason) => {
  const test = await scenario(async ({ controller }) => {
    await rejected(controller, urlField, input, reason);
    return success;
  });
  finalError(await test.execute(), urlField);
});

it('TEST-5 records only the corrected navigate and its passing proof', async () => {
  const test = await scenario(async ({ controller }) => {
    await rejected(controller, urlField, '{{publicUrl}}', 'url-unreplaced');
    await controller.perform(navigate('{{run.publicUrl}}'));
    await pass(controller);
    return success;
  });
  passed(await test.execute());
  expect(await test.trace()).toEqual({
    events: [navigate('{{run.publicUrl}}')], verification: [visible('Dashboard ready')],
    verificationCoverage: { 'dashboard-reached': 0 },
  });
});

it.each(['success', 'failure'] as const)('TEST-6 preserves the old entry after unresolved navigate and provider %s', async (outcome) => {
  const test = await scenario(async ({ controller }) => {
    await rejected(controller, urlField, '{{publicUrl}}', 'url-unreplaced');
    await controller.perform({ type: 'click', element: SUBMIT });
    await controller.perform(fill('Search term'));
    await pass(controller);
    return { outcome };
  }, { oldEntry: true });
  const before = await test.bytes();
  finalError(await test.execute(), urlField);
  expect(await test.bytes()).toBe(before);
});

it.each(['no fill', 'failed fill', 'successful fill'] as const)('TEST-6 handles an unresolved fill followed by %s', async (next) => {
  const test = await scenario(async ({ controller }) => {
    await rejected(controller, fillField, '{{publicUrl}}', 'ambiguous');
    await controller.perform(navigate('/dashboard'));
    if (next === 'failed fill') await expect(controller.perform(fill('Search term'))).rejects.toThrow('Browser fill failed');
    if (next === 'successful fill') await controller.perform(fill('Search term'));
    await pass(controller);
    return success;
  }, { browser: { onPerform: (action) => {
    if (action.type === 'fill' && next === 'failed fill') throw new Error('Browser fill failed');
  } } });
  const outcome = await test.execute();
  if (next === 'successful fill') passed(outcome);
  else finalError(outcome, fillField);
});

const twoCriteria: TestStep = {
  ...aiStep(),
  instructionCoverage: [
    { id: 'a', kind: 'success', sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 16 } },
    { id: 'b', kind: 'success', sourceSpan: { startLine: 3, startColumn: 18, endLine: 3, endColumn: 34 } },
  ],
};
const twoCriterionSteps = [capture('publicUrl'), capture('title', SUBMIT), twoCriteria];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function abortReason(outcome: Outcome, reason: string) {
  expect(report(outcome).envelope.errors[0]).toMatchObject({ code: 'CASE_ABORTED', details: { reason } });
}

it('TEST-7 clears the check on a failed evaluation without counting a target rejection', async () => {
  const test = await scenario(async ({ controller }) => {
    await rejected(controller, textField, '{{run.none}}', 'not-captured');
    expect((await controller.evaluateAssert(visible('Missing dashboard'))).passed).toBe(false);
    return { outcome: 'failure' };
  }, { browser: { assertOutcome: { passed: false, message: 'Missing dashboard' } } });
  expect(report(await test.execute()).envelope.errors[0]).toMatchObject({
    code: 'AGENTIC_STEP_FAILED', details: { targetRejections: 0, assertions: 1, failedAssertions: 1 },
  });
});

it.each([false, true])('TEST-7 requires fresh proof of criterion a (rechecked: %s)', async (rechecked) => {
  const test = await scenario(async ({ controller }) => {
    await pass(controller, 'First proof of account', 'a');
    await rejected(controller, textField, '{{run.none}}', 'not-captured', 'b');
    await pass(controller, 'Billing page', 'b');
    if (rechecked) await pass(controller, 'Account menu', 'a');
    return success;
  }, { steps: twoCriterionSteps, oldEntry: true });
  const before = await test.bytes();
  const outcome = await test.execute();
  if (rechecked) {
    passed(outcome);
    expect(await test.trace()).toEqual({
      events: [visible('First proof of account')],
      verification: [visible('Billing page'), visible('Account menu')],
      verificationCoverage: { b: 0, a: 1 },
    });
  } else {
    abortReason(outcome, 'agentic-coverage-inexact');
    expect(await test.bytes()).toBe(before);
  }
});

it('TEST-7 accepts a different assertion covering the rejected check criterion', async () => {
  const test = await scenario(async ({ controller }) => {
    await rejected(controller, textField, '{{run.none}}', 'not-captured', 'dashboard-reached');
    await pass(controller, 'Replacement proof');
    return success;
  });
  passed(await test.execute());
  expect(await test.trace()).toMatchObject({
    events: [], verification: [visible('Replacement proof')], verificationCoverage: { 'dashboard-reached': 0 },
  });
});

const badCalls = [
  { field: urlField, text: '{{publicUrl}}', reason: 'url-unreplaced' },
  { field: fillField, text: '{{publicUrl}}', reason: 'ambiguous' },
  { field: textField, text: '{{run.none}}', reason: 'not-captured' },
] as const;
for (const [index, first] of badCalls.entries()) {
  for (const second of badCalls.slice(index + 1)) {
    it.each([false, true])(
      `TEST-7b prioritizes unresolved ${first.field.name} over ${second.field.name} (reverse: %s)`, async (reverse) => {
        const test = await scenario(async ({ controller }) => {
          for (const { field, text, reason } of reverse ? [second, first] : [first, second]) {
            await rejected(controller, field, text, reason);
          }
          return success;
        });
        finalError(await test.execute(), first.field);
      },
    );
  }
}

it('TEST-7b leaves navigate unresolved when a previously admitted navigate succeeds late', async () => {
  const entered = deferred();
  const release = deferred();
  const test = await scenario(async ({ controller }) => {
    const perform = test.session.perform.bind(test.session);
    vi.spyOn(test.session, 'perform').mockImplementationOnce(async (action) => {
      entered.resolve();
      await release.promise;
      await perform(action);
    });
    const old = controller.perform(navigate('/previous'));
    await entered.promise;
    try {
      await rejected(controller, urlField, '{{publicUrl}}', 'url-unreplaced');
    } finally {
      release.resolve();
      await old;
    }
    await pass(controller);
    return success;
  });
  finalError(await test.execute(), urlField);
  expect(await test.session.currentUrl()).toBe('https://example.test/previous');
});

it.each([
  'unresolved', 'different criterion', 'same criterion', 'failed replacement',
  'snapshot before old pass', 'snapshot after old pass', 'snapshot without fresh proof',
] as const)('TEST-7b keeps an old deferred pass out of terminal evidence with %s', async (sequence) => {
  const two = sequence === 'different criterion';
  const criterion = two ? 'b' : 'dashboard-reached';
  const entered = deferred();
  const release = deferred();
  const test = await scenario(async ({ controller }) => {
    const evaluate = test.session.evaluateAssert.bind(test.session);
    vi.spyOn(test.session, 'evaluateAssert').mockImplementation(async (check) => {
      if (check.check === 'text-visible' && check.text === 'Old proof') {
        entered.resolve();
        await release.promise;
        return evaluate(check);
      }
      if (check.check === 'text-visible' && check.text === 'Failed replacement') {
        return { passed: false, message: 'Replacement never appeared' };
      }
      return evaluate(check);
    });
    const old = pass(controller, 'Old proof', two ? 'a' : criterion);
    await entered.promise;
    try {
      await rejected(controller, textField, '{{run.none}}', 'not-captured');
      if (sequence === 'different criterion' || sequence === 'same criterion'
        || sequence === 'snapshot before old pass' || sequence === 'snapshot after old pass') {
        await pass(controller, 'Fresh proof', criterion);
      } else if (sequence !== 'unresolved') {
        expect((await controller.evaluateAssert(visible('Failed replacement'), criterion)).passed).toBe(false);
      }
      if (sequence === 'snapshot before old pass') await controller.snapshotForResolution();
    } finally {
      release.resolve();
      await old;
    }
    if (sequence === 'different criterion' || sequence === 'same criterion') {
      await pass(controller, 'Final proof', criterion);
    }
    if (sequence === 'snapshot after old pass' || sequence === 'snapshot without fresh proof') {
      await controller.snapshotForResolution();
    }
    return success;
  }, { oldEntry: true, ...(two ? { steps: twoCriterionSteps } : {}) });
  const before = await test.bytes();
  const outcome = await test.execute();
  if (sequence === 'unresolved') finalError(outcome, textField);
  else if (sequence === 'different criterion') abortReason(outcome, 'agentic-coverage-inexact');
  else if (sequence === 'same criterion') {
    passed(outcome);
    expect(await test.trace()).toEqual({
      events: [visible('Fresh proof'), visible('Old proof')], verification: [visible('Final proof')],
      verificationCoverage: { 'dashboard-reached': 0 },
    });
  } else if (sequence === 'snapshot after old pass') {
    passed(outcome);
    expect(await test.trace()).toBeUndefined();
  } else abortReason(outcome, 'agentic-no-terminal-evidence');
  if (sequence !== 'same criterion' && sequence !== 'snapshot after old pass') expect(await test.bytes()).toBe(before);
});

it.each(fields)('preserves tool and path when the adapter propagates a $name rejection', async (field) => {
  const test = await scenario(async ({ controller }) => {
    await field.send(controller, '{{run.none}}');
    return success;
  });
  finalError(await test.execute(), field);
});

it.each([
  ['timeout', 'AI_EXECUTOR_UNAVAILABLE'], ['abort', 'INTERRUPTED'], ['adapter error', 'INTEGRITY_VIOLATION'],
] as const)('preserves the %s after a reference rejection', async (ending, code) => {
  const caller = new AbortController();
  const entered = deferred();
  const test = await scenario(async ({ controller, signal }) => {
    try {
      await rejected(controller, urlField, '{{publicUrl}}', 'url-unreplaced');
    } finally {
      entered.resolve();
    }
    if (ending === 'adapter error') throw new IntegrityViolationError('The adapter rejected the response.');
    if (ending === 'abort') caller.abort();
    await new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    return success;
  }, { deps: { signal: caller.signal }, oldEntry: true });
  const before = await test.bytes();
  const expiry = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(expiry.signal);
  try {
    const pending = test.execute();
    await entered.promise;
    if (ending === 'timeout') expiry.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    const errors = report(await pending).envelope.errors;
    expect(errors.map(({ code: actual }) => actual)).toContain(code);
    expect(errors.map(({ code: actual }) => actual)).not.toContain('AI_RESPONSE_INVALID');
    if (ending === 'adapter error') {
      expect(errors[0]?.message).toBe('The adapter rejected the response.');
    }
    expect(await test.bytes()).toBe(before);
  } finally {
    timeout.mockRestore();
  }
});
