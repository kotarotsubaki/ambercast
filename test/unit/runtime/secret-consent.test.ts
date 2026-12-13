import { PassThrough } from 'node:stream';
import { EventEmitter, getEventListeners } from 'node:events';
import { UnexpectedCrashError } from '#core/errors/unexpected-crash-error.js';
import { describe, expect, it } from 'vitest';
import { createInteractiveSecretConsent } from '#runtime/secret-consent.js';
import type { ConsentRequest } from '#usecases/generate.js';

function request(): ConsentRequest {
  return {
    configPath: '/workspace/ambercast.config.json',
    items: [{
      file: 'a\n.test.md',
      uses: [{ name: 'token\u0000', stepId: 'fill-token', ref: '{{secrets.token}}', selectionSource: 'hint', envVar: 'AMBERCAST_SECRET_TOKEN' }],
    }],
    validateRenames: () => ({ ok: true }),
  } as unknown as ConsentRequest;
}

function requestWithItems(): ConsentRequest {
  return {
    configPath: '/workspace/ambercast.config.json',
    items: [
      { file: 'z.test.md', uses: [
        { name: 'second', stepId: 'step-z', ref: '{{secrets.second}}', selectionSource: 'hint', envVar: 'SECOND' },
        { name: 'first', stepId: 'step-a', ref: '{{secrets.first}}', selectionSource: 'hint', envVar: 'FIRST' },
      ] },
      { file: 'a.test.md', uses: [
        { name: 'third', stepId: 'step-b', ref: '{{secrets.third}}', selectionSource: 'hint', envVar: 'THIRD' },
      ] },
    ],
    validateRenames: () => ({ ok: true }),
  } as unknown as ConsentRequest;
}

function captureOutput(stream: PassThrough): { readonly text: () => string } {
  let value = '';
  stream.on('data', (chunk) => { value += chunk.toString(); });
  return { text: () => value };
}

// Prompts are observed through output events, not timers; cleanup releases pending reads when an assertion fails.
function interactiveSession(consentRequest = requestWithItems()) {
  const input = new PassThrough();
  const output = new PassThrough();
  const controller = new AbortController();
  let prompts = 0;
  const waiters = new Map<number, () => void>();
  output.on('data', (chunk) => {
    prompts += (chunk.toString().match(/keep \(Enter\)/g) ?? []).length;
    for (const [count, resolve] of waiters) {
      if (prompts >= count) {
        waiters.delete(count);
        resolve();
      }
    }
  });
  const pending = createInteractiveSecretConsent({
    input, output, signal: controller.signal, isInteractive: () => true,
  })(consentRequest);
  const onEnd = input.listeners('end')[0]!;
  // Observe rejection immediately, including synchronous abort/error cases.
  void pending.catch(() => {});
  return {
    input, controller, pending,
    prompt: (count: number) => prompts >= count ? Promise.resolve() : new Promise<void>((resolve) => {
      waiters.set(count, resolve);
    }),
    cleanup: async () => {
      input.end();
      // A prematurely closed reader cannot receive stream events; release its waiter directly.
      onEnd();
      await pending.catch(() => {});
      output.end();
    },
  };
}

function expectListening(input: PassThrough): void {
  expect(input.listenerCount('data')).toBe(1);
  expect(input.listenerCount('end')).toBe(1);
  expect(input.isPaused()).toBe(false);
}

function expectClosed(session: ReturnType<typeof interactiveSession>): void {
  for (const event of ['data', 'end', 'error']) {
    expect(session.input.listenerCount(event), event).toBe(0);
  }
  expect(getEventListeners(session.controller.signal, 'abort')).toHaveLength(0);
  expect(session.input.isPaused()).toBe(true);
}

describe('individual consent reader lifetime', () => {
  it('reads three answers written separately after each individual prompt', async () => {
    const session = interactiveSession();
    try {
      session.input.write('i\n');
      for (const [index, answer] of ['second_renamed\n', '\n', '\n'].entries()) {
        await session.prompt(index + 1);
        expectListening(session.input);
        session.input.write(answer);
      }
      await expect(session.pending).resolves.toEqual({
        kind: 'allowed', renames: [{ file: 'z.test.md', name: 'second', newName: 'second_renamed' }],
      });
      expectClosed(session);
    } finally {
      await session.cleanup();
    }
  });

  it.each([
    ['individual allowed', 'i\n\n\n\n', { kind: 'allowed', renames: [] }],
    ['global allowed', 'y\n', { kind: 'allowed', renames: [] }],
    ['declined', 'n\n', { kind: 'declined' }],
  ] as const)('closes all listeners after %s', async (_name, answers, expected) => {
    const session = interactiveSession();
    try {
      session.input.end(answers);
      await expect(session.pending).resolves.toEqual(expected);
      expectClosed(session);
    } finally {
      await session.cleanup();
    }
  });

  it('closes all listeners after bulk EOF during individual questions', async () => {
    const session = interactiveSession();
    try {
      session.input.end('i\nx\n');
      // EOF is emitted in the same synchronous turn, so it is recorded while the individual questions consume the buffered lines.
      session.input.emit('end');
      await expect(session.pending).resolves.toEqual({ kind: 'declined' });
      expectClosed(session);
    } finally {
      await session.cleanup();
    }
  });

  it('closes all listeners after invalid validation retry keys reject', async () => {
    const session = interactiveSession({
      ...requestWithItems(),
      validateRenames: () => ({ ok: false, failedKeys: [{ file: 'missing.test.md', name: 'missing' }] }),
    } as ConsentRequest);
    try {
      session.input.end('i\n\n\n\n');
      await expect(session.pending).rejects.toBeInstanceOf(UnexpectedCrashError);
      expectClosed(session);
    } finally {
      await session.cleanup();
    }
  });

  it('closes all listeners after input error rejects', async () => {
    const session = interactiveSession();
    const reason = new Error('input failed');
    try {
      session.input.emit('error', reason);
      await expect(session.pending).rejects.toMatchObject({ kind: 'fs-io-error', cause: reason });
      expectClosed(session);
    } finally {
      await session.cleanup();
    }
  });

  it('rejects with the abort reason when individual input and abort share a synchronous turn', async () => {
    const session = interactiveSession();
    const reason = new Error('cancel individual consent');
    try {
      session.input.emit('data', Buffer.from('i\n'));
      session.controller.abort(reason);
      await expect(session.pending).rejects.toBe(reason);
      expectClosed(session);
    } finally {
      await session.cleanup();
    }
  });

  it.each(['end', 'abort'] as const)('handles %s after an individual prompt is visible and closes all listeners', async (action) => {
    const session = interactiveSession();
    const reason = new Error('cancel visible individual question');
    try {
      session.input.write('i\n');
      await session.prompt(1);
      const listening = session.input.listenerCount('data');
      if (action === 'end') session.input.end();
      else session.controller.abort(reason);
      // Fail immediately on premature closure instead of waiting for an unreachable result.
      expect(listening).toBe(1);
      if (action === 'end') await expect(session.pending).resolves.toEqual({ kind: 'declined' });
      else await expect(session.pending).rejects.toBe(reason);
      expectClosed(session);
    } finally {
      await session.cleanup();
    }
  });
});

describe('createInteractiveSecretConsent', () => {
  it('short-circuits non-interactive execution without consuming input or writing output', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let outputText = '';
    output.on('data', (chunk) => { outputText += chunk.toString(); });
    const consent = createInteractiveSecretConsent({ input, output, isInteractive: () => false });

    await expect(consent(request())).resolves.toEqual({ kind: 'not-interactive' });
    expect(outputText).toBe('');
  });

  it('presents every dynamic field through displayLine before accepting an individual decision', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let outputText = '';
    output.on('data', (chunk) => { outputText += chunk.toString(); });
    const consent = createInteractiveSecretConsent({ input, output, isInteractive: () => true });
    const pending = consent(request());
    input.end('y\n');

    await expect(pending).resolves.toEqual({ kind: 'allowed', renames: [] });
    expect(outputText).toContain('a\\x0A.test.md');
    expect(outputText).toContain('token\\x00');
  });

  it('renders a fill-secret target as its consent reason', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const captured = captureOutput(output);
    const consent = createInteractiveSecretConsent({ input, output, isInteractive: () => true });
    const pending = consent({
      ...request(),
      items: [{
        file: 'login.test.md',
        uses: [{ name: 'password', stepId: 'fill-password', ref: '{{secrets.password}}', selectionSource: 'target-slug', target: { description: 'Password', sourceSpan: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 9 }, roleHint: 'textbox' }, envVar: 'PASSWORD' }],
      }],
    } as unknown as ConsentRequest);
    input.end('y\n');

    await expect(pending).resolves.toEqual({ kind: 'allowed', renames: [] });
    expect(captured.text()).toContain('fill-secret → Password (textbox)');
  });

  it.each(['y', 'yes'] as const)('accepts every remaining item globally for %s', async (answer) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const captured = captureOutput(output);
    const consent = createInteractiveSecretConsent({ input, output, isInteractive: () => true });
    const pending = consent(requestWithItems());
    input.end(`${answer}\n`);

    await expect(pending).resolves.toEqual({ kind: 'allowed', renames: [] });
    expect(captured.text()).toContain('z.test.md');
    expect(captured.text()).toContain('a.test.md');
  });

  it('enters individual edit mode and returns the accepted rename', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const consent = createInteractiveSecretConsent({ input, output, isInteractive: () => true });
    const pending = consent(request());
    input.end('i\nrenamed_token\n');

    await expect(pending).resolves.toEqual({
      kind: 'allowed',
      renames: [{ file: 'a\n.test.md', name: 'token\u0000', newName: 'renamed_token' }],
    });
  });

  it('treats an uppercase N and EOF as declined decisions that discard edits', async () => {
    for (const answer of ['N\n', '']) {
      const input = new PassThrough();
      const output = new PassThrough();
      const consent = createInteractiveSecretConsent({ input, output, isInteractive: () => true });
      const pending = consent(request());
      input.end(answer);
      await expect(pending).resolves.toEqual({ kind: 'declined' });
    }
  });

  it('asks individual items in first selected occurrence order, then first appearance in each file', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const captured = captureOutput(output);
    const consent = createInteractiveSecretConsent({ input, output, isInteractive: () => true });
    const pending = consent(requestWithItems());
    input.end('i\n\n\n\n');

    await expect(pending).resolves.toEqual({ kind: 'allowed', renames: [] });
    const text = captured.text();
    expect(text.indexOf('z.test.md')).toBeLessThan(text.indexOf('a.test.md'));
    expect(text.indexOf('second')).toBeLessThan(text.indexOf('first'));
    expect(text.indexOf('first')).toBeLessThan(text.indexOf('third'));
  });

  it('re-prompts a failed editable rename and accepts a subsequent keep', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const captured = captureOutput(output);
    const validateRenames = (renames: readonly unknown[]) => (
      renames.length === 0 ? { ok: true } : { ok: false, failedKeys: [{ file: 'a\n.test.md', name: 'token\u0000' }] }
    );
    const consent = createInteractiveSecretConsent({ input, output, isInteractive: () => true });
    const pending = consent({ ...request(), validateRenames } as ConsentRequest);
    input.end('i\nrenamed\n\n');

    await expect(pending).resolves.toEqual({ kind: 'allowed', renames: [] });
    expect(captured.text().match(/keep \(Enter\)/g)).toHaveLength(2);
  });

  it('treats case-insensitive global N as rejection rather than a rename value', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const consent = createInteractiveSecretConsent({ input, output, isInteractive: () => true });
    const pending = consent(requestWithItems());
    input.end('N\n');

    await expect(pending).resolves.toEqual({ kind: 'declined' });
  });

  it('discards every prior edit when EOF occurs before the individual protocol completes', async () => {
    const input = new EventEmitter() as EventEmitter & { pause(): unknown; resume(): unknown };
    input.pause = () => input;
    input.resume = () => input;
    const output = new PassThrough();
    const consent = createInteractiveSecretConsent({ input: input as unknown as PassThrough, output, isInteractive: () => true });
    const pending = consent(requestWithItems());
    input.emit('data', Buffer.from('i\nsecond_renamed\n'));
    input.emit('end');

    await expect(pending).resolves.toEqual({ kind: 'declined' });
  });

  it('replays fresh-derived read-only participants without offering a rename', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const captured = captureOutput(output);
    const consent = createInteractiveSecretConsent({ input, output, isInteractive: () => true });
    const pending = consent({
      ...request(),
      items: [{
        file: 'fresh.test.md',
        uses: [{ name: 'token', stepId: 'fill-token', ref: '{{secrets.token}}', selectionSource: 'existing-plan', envVar: 'TOKEN' }],
      }],
    } as unknown as ConsentRequest);
    input.end('i\nrenamed\n\n');

    await expect(pending).resolves.toEqual({ kind: 'allowed', renames: [] });
    expect(captured.text()).toContain('is read-only: keep (Enter) / n');
  });

  it.each(['N\n'] as const)('discards all accepted edits after a later %s in individual mode', async (terminalAnswer) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const consent = createInteractiveSecretConsent({ input, output, isInteractive: () => true });
    const pending = consent(requestWithItems());
    input.end(`i\nsecond_renamed\n${terminalAnswer}`);

    await expect(pending).resolves.toEqual({ kind: 'declined' });
  });
});
