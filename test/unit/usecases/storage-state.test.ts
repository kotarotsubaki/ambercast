import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ResolvedConfig } from '#core/config/schema.js';
import { StorageStateInvalidError, type StorageStateInvalidReason } from '#core/errors/storage-state-invalid-error.js';
import type { LoadedStorageState } from '#ports/browser.js';
import { assertStorageStatesReady, createStorageStateStore } from '#usecases/storage-state.js';
import { createInMemoryStorage } from '../../doubles/create-in-memory-storage.js';
import { loadCorpus } from '../../support/corpus.js';

const PATH = '/state/marker-state-path-xyz.json';
const MARKERS = ['marker-cookie-name-xyz', 'marker-cookie-value-xyz', 'marker-local-key-xyz', 'marker-local-value-xyz', PATH];

function state() {
  return {
    cookies: [{ name: MARKERS[0]!, value: MARKERS[1]!, domain: '.example.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const }],
    origins: [
      { origin: 'https://example.test', localStorage: [{ name: MARKERS[2]!, value: MARKERS[3]! }] },
      { origin: 'https://identity.other.test', localStorage: [{ name: 'marker-other-key', value: 'marker-other-value' }] },
    ],
  };
}

async function rejected(operation: () => Promise<unknown>, reason: StorageStateInvalidReason, target = 'member'): Promise<StorageStateInvalidError> {
  let caught: unknown;
  try { await operation(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(StorageStateInvalidError);
  if (!(caught instanceof StorageStateInvalidError)) throw new Error('Expected a classified saved-state failure.');
  expect(caught.kind).toBe('storage-state-invalid');
  expect(caught.details).toStrictEqual({ target, reason });
  expect(caught.cause).toBeUndefined();
  const diagnostic = `${caught.message} ${caught.stack} ${JSON.stringify(caught)} ${String(caught.cause)}`;
  for (const marker of MARKERS) expect(diagnostic).not.toContain(marker);
  return caught;
}

describe('createStorageStateStore', () => {
  it.each(loadCorpus(new URL('../../fixtures/corpus/storage-state/content.jsonl', import.meta.url), {
    value: z.unknown(),
    expected: z.discriminatedUnion('status', [
      z.object({ status: z.literal('accepted'), state: z.object({ cookies: z.array(z.unknown()), origins: z.array(z.unknown()) }) }),
      z.object({ status: z.literal('rejected'), reason: z.enum(['unsupported-content', 'invalid-shape']) }),
    ]),
  }))('line $line: $note', async (entry) => {
    const store = createStorageStateStore({ readText: async () => JSON.stringify(entry.value) });
    if (entry.expected.status === 'accepted') {
      expect(await store.load('member', PATH)).toStrictEqual(entry.expected.state);
    } else {
      await rejected(() => store.load('member', PATH), entry.expected.reason);
    }
  });

  it('does not read until a target is loaded', () => {
    const readText = vi.fn(async () => JSON.stringify(state()));
    createStorageStateStore({ readText });
    expect(readText).not.toHaveBeenCalled();
  });

  it.each([
    ['ENOENT', 'missing'], ['EISDIR', 'unreadable'], ['EACCES', 'unreadable'], ['EIO', 'unreadable'],
  ] as const)('classifies %s and discards the original error and its cause', async (code, reason) => {
    const original = Object.assign(new Error(MARKERS.join(' '), { cause: new Error(PATH) }), { code, path: PATH });
    const readText = vi.fn(async () => { throw original; });
    const store = createStorageStateStore({ readText });
    await rejected(() => store.load('member', PATH), reason);
    expect(readText).toHaveBeenCalledExactlyOnceWith(PATH);
  });

  it.each([new Error(MARKERS.join(' ')), MARKERS.join(' '), null, { message: PATH }])(
    'classifies a read rejection without an errno as unreadable (%j)', async (failure) => {
      const store = createStorageStateStore({ readText: async () => { throw failure; } });
      await rejected(() => store.load('member', PATH), 'unreadable');
    },
  );

  it.each(['', '{', `{"${MARKERS[0]}":"${MARKERS[1]}"`, `${JSON.stringify(state())} trailing`])(
    'classifies malformed JSON without retaining parser input (%j)', async (text) => {
      const store = createStorageStateStore({ readText: async () => text });
      await rejected(() => store.load('member', PATH), 'invalid-json');
    },
  );

  it.each([null, [], 1, 'marker-cookie-value-xyz', {}, { cookies: [] }, { origins: [] }, { cookies: {}, origins: [] }, { cookies: [], origins: null }])(
    'requires both raw arrays before scanning unsupported fields (%j)', async (value) => {
      const store = createStorageStateStore({ readText: async () => JSON.stringify(value) });
      await rejected(() => store.load('member', PATH), 'invalid-shape');
    },
  );

  it('gives missing raw arrays precedence over unsupported content', async () => {
    const store = createStorageStateStore({ readText: async () => JSON.stringify({ cookies: [], indexedDB: [MARKERS[1]] }) });
    await rejected(() => store.load('member', PATH), 'invalid-shape');
  });

  it.each(['top-level', 'origin'] as const)('detects unsupported %s content before malformed cookie validation', async (location) => {
    const value = { ...state(), cookies: [{ name: MARKERS[0] }] };
    const raw = location === 'top-level' ? { ...value, opfs: { data: MARKERS[1] } }
      : { ...value, origins: [{ ...value.origins[0], indexedDB: [{ name: MARKERS[2] }] }] };
    const store = createStorageStateStore({ readText: async () => JSON.stringify(raw) });
    await rejected(() => store.load('member', PATH), 'unsupported-content');
  });

  it.each(['indexedDB', 'opfs', 'unknownState'])('rejects nonempty %s at the top level', async (key) => {
    const store = createStorageStateStore({ readText: async () => JSON.stringify({ ...state(), [key]: [{ marker: MARKERS[1] }] }) });
    await rejected(() => store.load('member', PATH), 'unsupported-content');
  });

  it.each(['indexedDB', 'opfs', 'unknownState'])('rejects nonempty %s on any origin, including an unrelated origin', async (key) => {
    const value = state();
    const origins = [value.origins[0], { ...value.origins[1], [key]: { marker: MARKERS[3] } }];
    const store = createStorageStateStore({ readText: async () => JSON.stringify({ ...value, origins }) });
    await rejected(() => store.load('member', PATH), 'unsupported-content');
  });

  it.each([[], {}, null])('accepts and drops empty extra state %j at both supported scan levels', async (empty) => {
    const value = state();
    const raw = { ...value, indexedDB: empty, opfs: empty, unknownState: empty,
      origins: value.origins.map((origin) => ({ ...origin, indexedDB: empty, opfs: empty, unknownState: empty })),
    };
    const store = createStorageStateStore({ readText: async () => JSON.stringify(raw) });
    expect(await store.load('member', PATH)).toStrictEqual(value);
  });

  it('scans later raw origins before validating an earlier malformed origin', async () => {
    const raw = { cookies: [], origins: [{ origin: 17, localStorage: [] }, { ...state().origins[1], indexedDB: [{ marker: MARKERS[1] }] }] };
    const store = createStorageStateStore({ readText: async () => JSON.stringify(raw) });
    await rejected(() => store.load('member', PATH), 'unsupported-content');
  });

  it.each(['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite'] as const)(
    'requires the Playwright cookie field %s', async (field) => {
      const value = state();
      const cookie: Record<string, unknown> = { ...value.cookies[0] };
      delete cookie[field];
      const store = createStorageStateStore({ readText: async () => JSON.stringify({ ...value, cookies: [cookie] }) });
      await rejected(() => store.load('member', PATH), 'invalid-shape');
    },
  );

  it.each([
    ['name', 1], ['value', false], ['domain', []], ['path', null], ['expires', '123'],
    ['httpOnly', 1], ['secure', 'true'], ['sameSite', 'lax'], ['sameSite', 'Unsupported'],
    ['partitionKey', true], ['_crHasCrossSiteAncestor', 'false'],
  ] as const)('rejects wrong cookie field %s=%j', async (field, invalid) => {
    const value = state();
    const store = createStorageStateStore({ readText: async () => JSON.stringify({ ...value, cookies: [{ ...value.cookies[0], [field]: invalid }] }) });
    await rejected(() => store.load('member', PATH), 'invalid-shape');
  });

  it.each(['Strict', 'Lax', 'None'] as const)('accepts cookie sameSite %s and an empty cookie value', async (sameSite) => {
    const value = state();
    const expected = { ...value, cookies: [{ ...value.cookies[0]!, value: '', sameSite }] };
    const store = createStorageStateStore({ readText: async () => JSON.stringify(expected) });
    expect(await store.load('member', PATH)).toStrictEqual(expected);
  });

  it.each([
    null, {}, { origin: 'https://example.test' }, { localStorage: [] },
    { origin: 12, localStorage: [] }, { origin: 'https://example.test', localStorage: {} },
    { origin: 'https://example.test', localStorage: [{}] },
    { origin: 'https://example.test', localStorage: [{ name: MARKERS[2] }] },
    { origin: 'https://example.test', localStorage: [{ value: MARKERS[3] }] },
    { origin: 'https://example.test', localStorage: [{ name: 1, value: MARKERS[3] }] },
    { origin: 'https://example.test', localStorage: [{ name: MARKERS[2], value: null }] },
  ])('rejects malformed origin or localStorage entries (%j)', async (origin) => {
    const store = createStorageStateStore({ readText: async () => JSON.stringify({ cookies: [], origins: [origin] }) });
    await rejected(() => store.load('member', PATH), 'invalid-shape');
  });

  it('retains all origins and accepts empty localStorage values', async () => {
    const value = state();
    value.origins[1]!.localStorage[0]!.value = '';
    const store = createStorageStateStore({ readText: async () => JSON.stringify(value) });
    expect(await store.load('member', PATH)).toStrictEqual(value);
  });

  it('accepts empty state arrays', async () => {
    const store = createStorageStateStore({ readText: async () => '{"cookies":[],"origins":[]}' });
    expect(await store.load('guest', PATH)).toStrictEqual({ cookies: [], origins: [] });
  });

  it('reads only once across sequential successful loads', async () => {
    const readText = vi.fn(async () => JSON.stringify(state()));
    const store = createStorageStateStore({ readText });
    await store.load('member', PATH);
    await store.load('member', PATH);
    await store.load('member', '/state/changed-path.json');
    expect(readText).toHaveBeenCalledExactlyOnceWith(PATH);
  });

  it('shares an in-flight read but returns independent success copies', async () => {
    let release!: (value: string) => void;
    const readText = vi.fn(() => new Promise<string>((resolve) => { release = resolve; }));
    const store = createStorageStateStore({ readText });
    const first = store.load('member', PATH);
    const second = store.load('member', PATH);
    await Promise.resolve();
    expect(readText).toHaveBeenCalledExactlyOnceWith(PATH);
    release(JSON.stringify(state()));
    const [a, b] = await Promise.all([first, second]);
    expect(a).toStrictEqual(state());
    expect(b).toStrictEqual(state());
    expect(a).not.toBe(b);
    expect(a.cookies[0]).not.toBe(b.cookies[0]);
    expect(a.origins[0]?.localStorage[0]).not.toBe(b.origins[0]?.localStorage[0]);
  });

  it.each(['missing', 'unreadable', 'invalid-json', 'invalid-shape', 'unsupported-content'] as const)(
    'memoizes a classified %s failure even if the source is subsequently fixed', async (reason) => {
      const readText = vi.fn(async () => {
        if (reason === 'missing' || reason === 'unreadable') throw Object.assign(new Error(PATH), { code: reason === 'missing' ? 'ENOENT' : 'EACCES' });
        if (reason === 'invalid-json') return '{';
        if (reason === 'invalid-shape') return '{}';
        return JSON.stringify({ ...state(), indexedDB: [MARKERS[1]] });
      });
      const store = createStorageStateStore({ readText });
      await rejected(() => store.load('member', PATH), reason);
      readText.mockImplementation(async () => JSON.stringify(state()));
      await rejected(() => store.load('member', PATH), reason);
      expect(readText).toHaveBeenCalledExactlyOnceWith(PATH);
    },
  );

  it('memoizes concurrent read failures', async () => {
    const readText = vi.fn(async () => { throw Object.assign(new Error(PATH), { code: 'ENOENT' }); });
    const store = createStorageStateStore({ readText });
    await Promise.all([
      rejected(() => store.load('member', PATH), 'missing'),
      rejected(() => store.load('member', PATH), 'missing'),
    ]);
    expect(readText).toHaveBeenCalledExactlyOnceWith(PATH);
  });

  it('detaches every nested array and object from previous loads', async () => {
    const store = createStorageStateStore({ readText: async () => JSON.stringify(state()) });
    const first = await store.load('member', PATH);
    const mutable = first as ReturnType<typeof state>;
    mutable.cookies[0]!.name = 'changed-cookie-name';
    mutable.cookies[0]!.value = 'changed-cookie-value';
    mutable.cookies.push({ ...mutable.cookies[0]! });
    mutable.origins[0]!.origin = 'https://changed.test';
    mutable.origins[0]!.localStorage[0]!.name = 'changed-key';
    mutable.origins[0]!.localStorage[0]!.value = 'changed-value';
    mutable.origins[0]!.localStorage.push({ name: 'added', value: 'added' });
    mutable.origins.push({ origin: 'https://added.test', localStorage: [] });
    const second = await store.load('member', PATH);
    expect(second).toStrictEqual(state());
    expect(second.cookies).not.toBe(first.cookies);
    expect(second.origins).not.toBe(first.origins);
    expect(second.origins[1]).not.toBe(first.origins[1]);
  });

  it('keeps the first file contents for this store and re-reads for a new command', async () => {
    const storage = createInMemoryStorage();
    const original = JSON.stringify(state());
    await storage.writeText(PATH, original);
    const readText = vi.fn(storage.readText);
    const firstStore = createStorageStateStore({ readText });
    expect(await firstStore.load('member', PATH)).toStrictEqual(state());
    const changed = state();
    changed.cookies[0]!.value = 'marker-replacement-value';
    const replacement = JSON.stringify(changed);
    await storage.writeText(PATH, replacement);
    expect(await firstStore.load('member', PATH)).toStrictEqual(state());
    expect(readText).toHaveBeenCalledTimes(1);
    expect(await createStorageStateStore({ readText }).load('member', PATH)).toStrictEqual(changed);
    expect(readText).toHaveBeenCalledTimes(2);
    expect(await storage.readText(PATH)).toBe(replacement);
  });

  it('retries a previous command failure in a new store', async () => {
    const readText = vi.fn(async (): Promise<string> => { throw Object.assign(new Error(PATH), { code: 'ENOENT' }); });
    await rejected(() => createStorageStateStore({ readText }).load('member', PATH), 'missing');
    readText.mockImplementation(async () => JSON.stringify(state()));
    expect(await createStorageStateStore({ readText }).load('member', PATH)).toStrictEqual(state());
    expect(readText).toHaveBeenCalledTimes(2);
  });

  it('uses target identity rather than a shared path as the cache key', async () => {
    const readText = vi.fn(async () => JSON.stringify(state()));
    const store = createStorageStateStore({ readText });
    const member = await store.load('member', PATH);
    const admin = await store.load('admin', PATH);
    expect(readText).toHaveBeenCalledTimes(2);
    expect(member).toStrictEqual(admin);
    expect(member.cookies[0]).not.toBe(admin.cookies[0]);
  });

  it.each(['constructor', '__proto__', 'toString'])('memoizes the own target identity %s without prototype collisions', async (target) => {
    const readText = vi.fn(async () => JSON.stringify(state()));
    const store = createStorageStateStore({ readText });
    expect(await store.load(target, PATH)).toStrictEqual(state());
    expect(await store.load(target, PATH)).toStrictEqual(state());
    expect(readText).toHaveBeenCalledExactlyOnceWith(PATH);
  });
});

describe('assertStorageStatesReady', () => {
  function config() {
    const target = { baseUrl: 'https://example.test', executor: { kind: 'playwright', browser: 'chromium' } as const, healReplayIsolation: 'stateful' as const, resolveTimeoutMs: 5000 };
    return {
      targets: { member: { ...target, storageState: PATH }, admin: { ...target, storageState: '/state/absent-admin.json' }, guest: target },
    } as unknown as ResolvedConfig;
  }

  it('loads configured state only for plan-referenced targets', async () => {
    const load = vi.fn(async (_target: string, _path: string): Promise<LoadedStorageState> => state());
    await assertStorageStatesReady({ load }, { member: { surface: 'web', baseUrl: 'https://example.test' }, guest: { surface: 'web', baseUrl: 'https://example.test' } }, config());
    expect(load).toHaveBeenCalledExactlyOnceWith('member', PATH);
  });

  it('checks every referenced configured target even when URLs coincide', async () => {
    const load = vi.fn(async (_target: string, _path: string): Promise<LoadedStorageState> => state());
    const target = { surface: 'web' as const, baseUrl: 'https://example.test' };
    await assertStorageStatesReady({ load }, { member: target, admin: target }, config());
    expect(load).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledWith('member', PATH);
    expect(load).toHaveBeenCalledWith('admin', '/state/absent-admin.json');
  });

  it.each(['empty plan', 'no configured state'] as const)('does not load for %s', async (caseName) => {
    const load = vi.fn(async (): Promise<LoadedStorageState> => state());
    const targets = caseName === 'empty plan' ? {} : { guest: { surface: 'web' as const, baseUrl: 'https://example.test' } };
    await assertStorageStatesReady({ load }, targets, config());
    expect(load).not.toHaveBeenCalled();
  });

  it('propagates the classified store failure unchanged', async () => {
    const failure = new StorageStateInvalidError('member', 'missing');
    const load = vi.fn(async () => { throw failure; });
    await expect(assertStorageStatesReady({ load }, { member: { surface: 'web', baseUrl: 'https://example.test' } }, config())).rejects.toBe(failure);
  });

  it('waits for state validation before resolving readiness', async () => {
    let release!: (value: LoadedStorageState) => void;
    const load = vi.fn(() => new Promise<LoadedStorageState>((resolve) => { release = resolve; }));
    let ready = false;
    const pending = assertStorageStatesReady({ load }, { member: { surface: 'web', baseUrl: 'https://example.test' } }, config()).then(() => { ready = true; });
    await Promise.resolve();
    expect(ready).toBe(false);
    expect(load).toHaveBeenCalledExactlyOnceWith('member', PATH);
    release(state());
    await pending;
    expect(ready).toBe(true);
  });
});
