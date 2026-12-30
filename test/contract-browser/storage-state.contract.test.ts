import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext } from 'playwright-core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlaywrightUiExecutor, type PlaywrightPageHandle } from '#adapters/browser/chromium.js';
import { createSystemClock } from '#adapters/system/system-clock.js';
import type { ResolvedTargetConfigEntry } from '#core/config/schema.js';
import type { ElementRef, GroundingDocument, PlanDocument } from '#core/ir/schema.js';
import { run } from '#usecases/run.js';
import { buildRunReport } from '#usecases/run-report.js';
import { createStorageStateStore } from '#usecases/storage-state.js';
import { assertDiagnosable, assertZeroAiCalls } from '../support/report-assertions.js';
import { createFreshPlan, createScenario, DEFAULT_OPTIONS, elementGrounding, intentDigestsFor, RESOLVED_TARGETS, seedFreshArtifacts, writePrompt, type TestStep } from '../support/run-scenario.js';
import { resolveChromiumAvailability } from './support/chromium-availability.js';
import { FIXTURE_CREDENTIALS, SESSION_COOKIE_NAME, startFixtureApp, type FixtureApp } from './support/fixture-app.js';
import { IDENTITY_COOKIE, IDENTITY_KEY, installPublicSharePages, installStorageStatePages } from './support/storage-state-pages.js';

type SavedStateTarget = ResolvedTargetConfigEntry & { readonly storageState?: string };
const definitionsFor = (targets: Record<string, SavedStateTarget>): PlanDocument['targets'] => Object.fromEntries(Object.entries(targets).map(([name, entry]) => [name, {
  surface: 'web' as const, baseUrl: entry.baseUrl, ...(entry.secretSinkOrigins === undefined ? {} : { secretSinkOrigins: entry.secretSinkOrigins }),
}]));

const cookie = (name: string, value: string, domain = '127.0.0.1') => ({ name, value, domain, path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' as const });
const identityState = (origin: string, identity: string, channel: 'cookie' | 'local-storage') => ({
  cookies: channel === 'cookie' ? [cookie(IDENTITY_COOKIE, identity)] : [],
  origins: channel === 'local-storage' ? [{ origin, localStorage: [{ name: IDENTITY_KEY, value: identity }] }] : [],
});
const stepsFor = (path: string, text: string, target = 'web'): TestStep[] => [
  { id: `open-${target}`, target, kind: 'action', action: 'navigate', url: path },
  { id: `identity-${target}`, target, kind: 'assert', check: 'text-visible', text },
];

describe('saved browser state with real Chromium (#754)', () => {
  let available = false;
  let directory: string;
  let app: FixtureApp;
  const otherApps: FixtureApp[] = [];

  beforeAll(async () => { available = await resolveChromiumAvailability(() => chromium.launch()); });
  beforeEach(async (context) => {
    if (!available) context.skip('Local Chromium is unavailable.');
    directory = await mkdtemp(join(tmpdir(), 'ambercast-storage-state-'));
    app = await startFixtureApp();
    installStorageStatePages(app);
  });
  afterEach(async () => {
    await Promise.all(otherApps.splice(0).map(other => other.stop()));
    await app?.stop();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  async function stateFile(value: unknown, name = 'state.json'): Promise<string> {
    const path = join(directory, name);
    await writeFile(path, JSON.stringify(value));
    return path;
  }

  function scenario(targets: Record<string, SavedStateTarget>, afterFirstClose?: () => Promise<void>) {
    let closed = 0;
    const launch = vi.fn(async (...args: Parameters<ReturnType<typeof createPlaywrightUiExecutor>['launch']>) => {
      const session = await createPlaywrightUiExecutor({ kind: 'playwright', browser: 'chromium' }).launch(...args);
      return new Proxy(session, { get(instance, key) {
        if (key === 'close') return async () => {
          await instance.close();
          if (++closed === 1) await afterFirstClose?.();
        };
        const value: unknown = Reflect.get(instance, key, instance);
        return typeof value === 'function' ? value.bind(instance) : value;
      } });
    });
    const base = createScenario({
      clock: { ...createSystemClock(), monotonicMs: () => Math.round(performance.now()) },
      uiExecutor: () => ({ ...createPlaywrightUiExecutor({ kind: 'playwright', browser: 'chromium' }), kind: 'playwright', surface: 'web', capabilities: createPlaywrightUiExecutor({ kind: 'playwright', browser: 'chromium' }).capabilities, launch }),
    });
    const storage = { ...base.deps.storage, readText: async (path: string) => path.startsWith(directory + '/') ? readFile(path, 'utf8') : base.deps.storage.readText(path) };
    const deps = { ...base.deps, storage, storageStates: createStorageStateStore(storage), config: { ...base.deps.config, targets, defaultTarget: Object.keys(targets)[0]! } };
    return { ...base, deps, launch };
  }

  const target = (storageState?: string): SavedStateTarget => ({ ...RESOLVED_TARGETS.web, baseUrl: app.baseUrl, resolveTimeoutMs: 100, ...(storageState === undefined ? {} : { storageState }) });

  async function execute(f: ReturnType<typeof scenario>, steps: TestStep[], definitions = f.deps.config.targets, fixture?: {
    prompt: string;
    entries: GroundingDocument['entries'];
  }) {
    const path = await writePrompt(f.deps.storage, undefined, fixture?.prompt);
    if (fixture === undefined) await createFreshPlan(f.deps.storage, path, steps, definitionsFor(definitions));
    else await seedFreshArtifacts(f.deps.storage, path, steps, fixture.entries, definitionsFor(definitions));
    const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve: false });
    const envelope = buildRunReport({ startedAt: '2026-12-20T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false }, outcome }).envelope;
    assertDiagnosable(envelope);
    assertZeroAiCalls(envelope);
    expect(f.resolveAiExecutor).not.toHaveBeenCalled();
    return { outcome, envelope };
  }

  it('round-trips a Chromium partitioned cookie through the state loader', async () => {
    const browser = await chromium.launch();
    try {
      const source = await browser.newContext();
      const partitioned = {
        ...cookie('partitioned', 'synthetic', 'example.test'),
        secure: true, sameSite: 'None' as const,
        partitionKey: 'https://example.test', _crHasCrossSiteAncestor: false,
      };
      await source.addCookies([partitioned]);
      const saved = await source.storageState({ path: join(directory, 'partitioned.json') });
      expect(saved.cookies).toEqual([expect.objectContaining(partitioned)]);
      const store = createStorageStateStore({ readText: path => readFile(path, 'utf8') });
      const restored = await browser.newContext({ storageState: await store.load('web', join(directory, 'partitioned.json')) });
      expect(await restored.storageState()).toEqual(saved);
    } finally {
      await browser.close();
    }
  });

  it('fails the same dashboard case without state and passes with its login cookie', async () => {
    const browser = await chromium.launch();
    let saved;
    try {
      const context = await browser.newContext();
      const response = await context.request.post(app.url('/login'), { form: FIXTURE_CREDENTIALS });
      expect(response.ok()).toBe(true);
      saved = await context.storageState();
      expect(saved.cookies.some(entry => entry.name === SESSION_COOKIE_NAME)).toBe(true);
    } finally { await browser.close(); }
    const path = await stateFile(saved);
    const steps = stepsFor('/dashboard', 'Signed in');
    const absent = await execute(scenario({ web: target() }), steps);
    expect(absent.outcome.results[0]?.result.status).toBe('failed');
    expect(absent.outcome.results[0]?.result.steps.find(step => step.id === 'identity-web')?.status).toBe('failed');
    expect((await execute(scenario({ web: target(path) }), steps)).outcome.results[0]?.result.status).toBe('passed');
  });

  it('fails the same localStorage case without state and passes with saved localStorage', async () => {
    const path = await stateFile(identityState(app.baseUrl, 'member', 'local-storage'));
    const steps = stepsFor('/saved-local-storage', 'Identity: member');
    const absent = await execute(scenario({ web: target() }), steps);
    expect(absent.outcome.results[0]?.result.status).toBe('failed');
    expect(absent.outcome.results[0]?.result.steps.find(step => step.id === 'identity-web')?.status).toBe('failed');
    expect((await execute(scenario({ web: target(path) }), steps)).outcome.results[0]?.result.status).toBe('passed');
  });

  it.each(['cookie', 'local-storage'] as const)('isolates admin/member/guest at one baseUrl using %s and ignores an unreferenced missing file', async channel => {
    const admin = await stateFile(identityState(app.baseUrl, 'admin', channel), 'admin.json');
    const member = await stateFile(identityState(app.baseUrl, 'member', channel), 'member.json');
    const targets = { admin: target(admin), member: target(member), guest: target(), unused: target(join(directory, 'missing.json')) };
    const f = scenario(targets);
    const { unused: _unused, ...referenced } = targets;
    const steps = ['admin', 'member', 'guest'].flatMap(name => stepsFor(`/saved-${channel}`, `Identity: ${name}`, name));
    const { outcome } = await execute(f, steps, referenced);
    expect(outcome.results[0]?.result.status).toBe('passed');
    for (const name of ['admin', 'member', 'guest']) expect(outcome.results[0]?.result.steps.find(step => step.id === `identity-${name}`)?.status).toBe('passed');
    expect(f.launch).toHaveBeenCalledTimes(3);
  });

  it.each([
    { channel: 'cookie', secretSinkOrigins: undefined },
    { channel: 'local-storage', secretSinkOrigins: undefined },
    { channel: 'cookie', secretSinkOrigins: { '{{secrets.fixture}}': ['https://unrelated.example.test'] } },
    { channel: 'local-storage', secretSinkOrigins: { '{{secrets.fixture}}': ['https://unrelated.example.test'] } },
  ])('preserves $channel outside baseUrl independently of secretSinkOrigins $secretSinkOrigins', async ({ channel, secretSinkOrigins }) => {
    const other = await startFixtureApp();
    otherApps.push(other);
    installStorageStatePages(other);
    const otherOrigin = other.baseUrl.replace('127.0.0.1', 'localhost');
    const storageState = { cookies: [cookie('fixture_other_cookie', 'synthetic-other-cookie', 'localhost')], origins: [{ origin: otherOrigin, localStorage: [{ name: 'fixture_other_key', value: 'synthetic-other-value' }] }] };
    // Inspect the adapter-created context directly: replay navigation intentionally
    // cannot leave the target origin, whereas saved state covers every origin.
    for (const withState of [false, true]) {
      const browser = await chromium.launch();
      let captured: BrowserContext | undefined;
      try {
        const executor = createPlaywrightUiExecutor({ kind: 'playwright', browser: 'chromium' }, {
          launcher: { launch: async () => ({
            close: () => browser.close(),
            newContext: async options => {
              const context = await browser.newContext(options);
              captured = context;
              return {
                close: () => context.close(),
                newPage: async () => {
                  const page = await context.newPage();
                  return new Proxy(page, { get(instance, key) {
                    if (key === 'navigationGeneration') return () => 0;
                    const value: unknown = Reflect.get(instance, key, instance);
                    return typeof value === 'function' ? value.bind(instance) : value;
                  } }) as unknown as PlaywrightPageHandle;
                },
              };
            },
          }) },
        });
        const session = await executor.launch({ surface: 'web', baseUrl: app.baseUrl, ...(secretSinkOrigins === undefined ? {} : { secretSinkOrigins }) }, withState ? { targetName: 'web', storageState } : undefined);
        try {
          if (captured === undefined) throw new Error('Adapter did not create a context');
          if (channel === 'cookie') {
            const cookies = await captured.cookies();
            expect(cookies.some(entry => entry.name === 'fixture_other_cookie' && entry.value === 'synthetic-other-cookie' && entry.domain === 'localhost')).toBe(withState);
          } else {
            const page = await captured.newPage();
            try {
              await page.goto(`${otherOrigin}/saved-origin-local-storage`);
              expect(await page.evaluate(() => localStorage.getItem('fixture_other_key'))).toBe(withState ? 'synthetic-other-value' : null);
            } finally { await page.close(); }
          }
        } finally { await session.close(); }
      } finally { await browser.close(); }
    }
  });

  it('rejects a real nonempty IndexedDB export before any replay browser launch', async () => {
    const browser = await chromium.launch();
    let saved;
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(app.baseUrl);
      await page.evaluate(async () => {
        await new Promise<void>((resolve, reject) => {
          const request = indexedDB.open('synthetic-fixture-db', 1);
          request.onupgradeneeded = () => request.result.createObjectStore('entries');
          request.onerror = () => reject(new Error('Fixture IndexedDB setup failed'));
          request.onsuccess = () => {
            const transaction = request.result.transaction('entries', 'readwrite');
            transaction.objectStore('entries').put('synthetic-fixture-value', 'key');
            transaction.oncomplete = () => { request.result.close(); resolve(); };
            transaction.onerror = () => reject(new Error('Fixture IndexedDB write failed'));
          };
        });
      });
      saved = await context.storageState({ indexedDB: true });
      expect(saved).toMatchObject({ origins: [{ indexedDB: [{ name: 'synthetic-fixture-db', stores: [{ name: 'entries', records: [{ key: 'key', value: 'synthetic-fixture-value' }] }] }] }] });
    } finally { await browser.close(); }
    const f = scenario({ web: target(await stateFile(saved)) });
    const { envelope } = await execute(f, stepsFor('/dashboard', 'Signed in'));
    expect(envelope.errors).toEqual([expect.objectContaining({ code: 'STORAGE_STATE_INVALID', details: { target: 'web', reason: 'unsupported-content' } })]);
    expect(f.launch).not.toHaveBeenCalled();
  });

  it.each(['cookie', 'local-storage'] as const)('keeps the first %s file contents for the next real context after replacement mid-command', async channel => {
    const original = identityState(app.baseUrl, 'member', channel);
    const path = await stateFile(original);
    const replacement = JSON.stringify(identityState(app.baseUrl, 'admin', channel));
    const f = scenario({ web: target(path) }, () => writeFile(path, replacement));
    for (const name of ['first.test.md', 'second.test.md']) {
      const testPath = await writePrompt(f.deps.storage, name);
      await createFreshPlan(f.deps.storage, testPath, stepsFor(`/saved-${channel}`, 'Identity: member'), definitionsFor(f.deps.config.targets));
    }
    const outcome = await run({ ...f.deps, discoverTestFiles: async () => ['first.test.md', 'second.test.md'] }, { ...DEFAULT_OPTIONS, resolve: false });
    const envelope = buildRunReport({ startedAt: '2026-12-20T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false }, outcome }).envelope;
    assertDiagnosable(envelope);
    assertZeroAiCalls(envelope);
    expect(outcome.results.map(row => row.result.status)).toEqual(['passed', 'passed']);
    expect(f.launch).toHaveBeenCalledTimes(2);
    expect(await readFile(path, 'utf8')).toBe(replacement);
    expect(f.resolveAiExecutor).not.toHaveBeenCalled();
  });

  describe('signed-out access with real Chromium (#755)', () => {
    beforeEach(() => { installPublicSharePages(app); });

    const setupLines = [
      'Fill "Username" and "Passcode" and click "Sign in" on web.',
      'Capture "Public URL" on web.',
    ];
    const guestPublicPage = 'On guest, open the captured public URL and check that "dogfood-seed" and the "Sign in" button are visible.';
    const webPublicPage = 'On web, open the captured public URL and check that "dogfood-seed" and "Signed in" are visible.';
    const guestDashboard = 'On guest, open /dashboard and check that "Account access" and the "Sign in" button are visible.';
    const webSignInControl = 'On web, check that the "Sign in" button is visible.';
    const ref = (role: ElementRef['role'], name: string): ElementRef => ({ strategy: 'accessibility', role, name });
    const username = ref('textbox', 'Username');
    const passcode = ref('textbox', 'Passcode');
    const signIn = ref('button', 'Sign in');
    const publicUrl = ref('link', 'Public URL');
    function intent(element: ElementRef, line: number, instruction = setupLines[line - 1]!) {
      const column = instruction.indexOf(element.name) + 1;
      return {
        description: element.name,
        roleHint: element.role,
        sourceSpan: { startLine: line, endLine: line, startColumn: 1, endColumn: instruction.length + 1 },
        quote: { text: element.name, sourceSpan: { startLine: line, endLine: line, startColumn: column, endColumn: column + element.name.length } },
      };
    }
    const targets = () => ({ web: { ...target(), resolveTimeoutMs: 5000 }, guest: { ...target(), resolveTimeoutMs: 5000, description: 'A visitor who is not signed in' } });
    const login: TestStep[] = [
      { id: 'open-login', target: 'web', kind: 'action', action: 'navigate', url: '/login' },
      { id: 'fill-username', target: 'web', kind: 'action', action: 'fill', intent: intent(username, 1), value: FIXTURE_CREDENTIALS.username },
      { id: 'fill-passcode', target: 'web', kind: 'action', action: 'fill', intent: intent(passcode, 1), value: FIXTURE_CREDENTIALS.passcode },
      { id: 'submit-login', target: 'web', kind: 'action', action: 'click', intent: intent(signIn, 1) },
      { id: 'login-succeeded', target: 'web', kind: 'assert', check: 'text-visible', text: 'Signed in' },
    ];
    const share: TestStep[] = [
      { id: 'open-share-settings', target: 'web', kind: 'action', action: 'navigate', url: '/share-settings' },
      { id: 'capture-public-url', target: 'web', kind: 'capture', intent: intent(publicUrl, 2), variable: 'publicUrl' },
    ];
    const signInVisible = (viewer: 'web' | 'guest', instruction: string, line = 3): TestStep => ({
      id: 'sign-in-visible', target: viewer, kind: 'assert', check: 'element-visible', intent: intent(signIn, line, instruction),
    });
    const publicPage = (viewer: 'web' | 'guest'): TestStep[] => [
      { id: `open-public-url-${viewer}`, target: viewer, kind: 'action', action: 'navigate', url: '{{run.publicUrl}}' },
      { id: `public-content-${viewer}`, target: viewer, kind: 'assert', check: 'text-visible', text: 'dogfood-seed' },
    ];

    async function groundedFixture(steps: TestStep[], promptLines: string[]) {
      const session = await createPlaywrightUiExecutor({ kind: 'playwright', browser: 'chromium' })
        .launch({ surface: 'web', baseUrl: app.baseUrl });
      const entries: GroundingDocument['entries'] = {};
      const digests = intentDigestsFor(steps);
      try {
        await session.perform({ type: 'navigate', url: app.url('/login') });
        for (const [id, element] of [['fill-username', username], ['fill-passcode', passcode], ['submit-login', signIn], ['capture-public-url', publicUrl]] as const) {
          if (digests[id] === undefined) continue;
          if (id === 'capture-public-url') {
            await session.perform({ type: 'navigate', url: app.url('/share-settings') });
            await session.awaitElementPresence(publicUrl, targets().web.resolveTimeoutMs);
          }
          const result = await session.resolveGrounded(element, { mode: 'compute', resolvedSecrets: [] });
          if (result.kind !== 'hit') throw new Error(`Could not ground ${id}: ${result.kind}`);
          Object.assign(entries, elementGrounding([id], { [id]: element }, result.element.fingerprint, digests));
          if (digests['capture-public-url'] === undefined) continue;
          if (id === 'fill-username') {
            await session.perform({ type: 'fill', target: result.element, value: FIXTURE_CREDENTIALS.username });
          } else if (id === 'fill-passcode') {
            await session.perform({ type: 'fill', target: result.element, value: FIXTURE_CREDENTIALS.passcode });
          } else if (id === 'submit-login') {
            await session.perform({ type: 'click', target: result.element });
          }
        }
      } finally { await session.close(); }
      return { entries, prompt: promptLines.join('\n') + '\n' };
    }

    it('TEST-755-5 opens a captured URL as guest while web stays signed in', async () => {
      const configured = targets();
      const f = scenario(configured);
      const steps: TestStep[] = [
        ...login, ...share, ...publicPage('guest'),
        // The public content is also visible to a signed-in visitor, so check the guest-only button too.
        signInVisible('guest', guestPublicPage),
        ...publicPage('web'),
        { id: 'public-page-signed-in', target: 'web', kind: 'assert', check: 'text-visible', text: 'Signed in' },
        ...stepsFor('/dashboard', 'Signed in'),
      ];
      const { outcome } = await execute(f, steps, configured, await groundedFixture(steps, [...setupLines, guestPublicPage, webPublicPage, 'On web, open /dashboard and check that "Signed in" is visible.']));
      expect(outcome.results[0]?.result).toMatchObject({
        status: 'passed', steps: steps.map(({ id }) => ({ id, status: 'passed' })),
      });
      expect(f.launch).toHaveBeenCalledTimes(2);
    });

    it('TEST-755-5 sees the same public content on web but fails the guest-only assertion', async () => {
      const configured = targets();
      const f = scenario(configured);
      const steps: TestStep[] = [
        ...login, ...share, ...publicPage('web'),
        { id: 'public-page-signed-in', target: 'web', kind: 'assert', check: 'text-visible', text: 'Signed in' },
        signInVisible('web', webSignInControl, 4),
      ];
      const { outcome } = await execute(f, steps, { web: configured.web }, await groundedFixture(steps, [...setupLines, webPublicPage, webSignInControl]));
      expect(outcome.results[0]?.result).toMatchObject({
        status: 'failed',
        steps: [
          ...steps.slice(0, -1).map(({ id }) => ({ id, status: 'passed' })),
          { id: 'sign-in-visible', status: 'failed', kind: 'assertion', actual: 'matched 0' },
        ],
      });
    });

    it('TEST-755-5 redirects guest to login when web already has a session', async () => {
      const configured = targets();
      const f = scenario(configured);
      const steps = [...login, ...stepsFor('/dashboard', 'Account access', 'guest'), signInVisible('guest', guestDashboard, 2)];
      const { outcome } = await execute(f, steps, configured, await groundedFixture(steps, [setupLines[0]!, guestDashboard]));
      expect(outcome.results[0]?.result).toMatchObject({
        status: 'passed', steps: steps.map(({ id }) => ({ id, status: 'passed' })),
      });
    });
  });
});
