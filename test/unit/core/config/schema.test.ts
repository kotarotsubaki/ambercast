import { describe, expect, expectTypeOf, it } from 'vitest';
import { RawConfig, UiExecutorKind, type ResolvedConfig, type ResolvedUiExecutorConfig } from '#core/config/schema.js';
import { UI_EXECUTOR_KINDS, type UiExecutorKind as CoreUiExecutorKind } from '#core/executor/kinds.js';

interface SchemaUnderTest {
  safeParse(value: unknown): { success: boolean };
}

const CONFIG_SCHEMA_URL = 'https://ambercast.dev/schema/config.json';
const TARGET = { baseUrl: 'https://example.test', executor: { kind: 'playwright', browser: 'chromium' } } as const;

function expectAccepted(schema: SchemaUnderTest, value: unknown): void {
  expect(schema.safeParse(value).success).toBe(true);
}

function expectRejected(schema: SchemaUnderTest, value: unknown): void {
  expect(schema.safeParse(value).success).toBe(false);
}

describe('RawConfig', () => {
  it.each(['.auth/member.json', '/state/member.json', '~/.auth/member.json', '$HOME/member.json', '%X%/member.json'])(
    'accepts an optional nonempty storageState string %s without expanding it', (storageState) => {
      const parsed = RawConfig.parse({ $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, storageState } } });
      expect(parsed.targets?.app).toHaveProperty('storageState', storageState);
    },
  );

  it.each(['', null, false, 42, [], {}])('rejects an invalid storageState value %j', (storageState) => {
    expectRejected(RawConfig, { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, storageState } } });
  });

  it('keeps storageState absent when it is not configured', () => {
    const parsed = RawConfig.parse({ $schema: CONFIG_SCHEMA_URL, targets: { app: TARGET } });
    expect(parsed.targets?.app).not.toHaveProperty('storageState');
  });
  it('derives the resolved executor kind from the shared vocabulary', () => {
    expect(UiExecutorKind.options).toEqual(UI_EXECUTOR_KINDS);
    expectTypeOf<ResolvedUiExecutorConfig['kind']>().toEqualTypeOf<CoreUiExecutorKind>();
  });
  it('accepts the minimal present config file', () => {
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL });
  });

  it('accepts a complete config file and partial nested overrides', () => {
    expectAccepted(RawConfig, {
      $schema: CONFIG_SCHEMA_URL,
      testDir: 'tests/ambercast',
      runsDir: 'tests/ambercast/.runs',
      testMatch: ['**/*.test.md'],
      testIgnore: ['**/node_modules/**'],
      targets: { app: TARGET },
      defaultTarget: 'app',
      secrets: { allow: ['account.password'] },
      ai: { provider: 'codex' },
      viewer: { port: 4_321 },
      ci: { heal: true, updateGroundingCache: false },
      grounding: { repositoryPolicy: 'uncommitted', localWriteBack: 'explicit' },
    });
    expectAccepted(RawConfig, {
      $schema: CONFIG_SCHEMA_URL,
      ai: {},
      viewer: {},
      ci: {},
      grounding: {},
    });
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, ci: { heal: true } });
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, ci: { updateGroundingCache: false } });
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, grounding: { repositoryPolicy: 'committed' } });
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, grounding: { localWriteBack: 'auto' } });
  });

  it('accepts empty collection overrides at the raw-schema boundary', () => {
    expectAccepted(RawConfig, {
      $schema: CONFIG_SCHEMA_URL,
      testMatch: [],
      testIgnore: [],
      targets: {},
    });
  });

  it('accepts optional secret consent with validated names or an unrestricted allowlist', () => {
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL });
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, secrets: { allow: ['account.password'] } });
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, secrets: { allow: '*' } });
  });

  it.each([
    ['an empty secret name', { $schema: CONFIG_SCHEMA_URL, secrets: { allow: [''] } }],
    ['an unknown secrets key', { $schema: CONFIG_SCHEMA_URL, secrets: { allow: [], unexpected: true } }],
  ] as const)('rejects %s', (_description, value) => {
    expectRejected(RawConfig, value);
  });

  it('requires resolved configurations to contain secret consent', () => {
    const resolvedSecrets = { secrets: { allow: ['account.password'] } } satisfies Pick<ResolvedConfig, 'secrets'>;
    // @ts-expect-error Resolved configuration always includes a secret consent policy.
    const missingResolvedSecrets: Pick<ResolvedConfig, 'secrets'> = {};

    expect(resolvedSecrets.secrets.allow).toStrictEqual(['account.password']);
    void missingResolvedSecrets;
  });

  it('requires $schema whenever a config file is parsed', () => {
    expectRejected(RawConfig, {});
    expectRejected(RawConfig, { testDir: 'tests/ambercast' });
  });

  it.each([
    ['top level', { $schema: CONFIG_SCHEMA_URL, unexpected: true }],
    ['ai', { $schema: CONFIG_SCHEMA_URL, ai: { provider: 'auto', unexpected: true } }],
    ['viewer', { $schema: CONFIG_SCHEMA_URL, viewer: { port: 3_000, unexpected: true } }],
    ['ci', { $schema: CONFIG_SCHEMA_URL, ci: { heal: true, unexpected: true } }],
    ['grounding', { $schema: CONFIG_SCHEMA_URL, grounding: { repositoryPolicy: 'committed', unexpected: true } }],
    ['target definition', { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, unexpected: true } } }],
  ] as const)('rejects an unknown %s key', (_level, value) => {
    expectRejected(RawConfig, value);
  });

  it.each([
    ['$schema', { $schema: 1 }],
    ['testDir', { $schema: CONFIG_SCHEMA_URL, testDir: 1 }],
    ['runsDir', { $schema: CONFIG_SCHEMA_URL, runsDir: false }],
    ['testMatch', { $schema: CONFIG_SCHEMA_URL, testMatch: '**/*.test.md' }],
    ['testMatch member', { $schema: CONFIG_SCHEMA_URL, testMatch: [1] }],
    ['testIgnore', { $schema: CONFIG_SCHEMA_URL, testIgnore: {} }],
    ['testIgnore member', { $schema: CONFIG_SCHEMA_URL, testIgnore: [false] }],
    ['targets', { $schema: CONFIG_SCHEMA_URL, targets: [] }],
    ['targets.app.baseUrl', { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, baseUrl: 42 } } }],
    ['targets.app.executor.browser', { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, executor: { kind: 'playwright', browser: 1 } } } }],
    ['defaultTarget', { $schema: CONFIG_SCHEMA_URL, defaultTarget: 1 }],
    ['ai', { $schema: CONFIG_SCHEMA_URL, ai: 'auto' }],
    ['ai.provider', { $schema: CONFIG_SCHEMA_URL, ai: { provider: 1 } }],
    ['viewer', { $schema: CONFIG_SCHEMA_URL, viewer: 3_000 }],
    ['viewer.port', { $schema: CONFIG_SCHEMA_URL, viewer: { port: '3000' } }],
    ['ci', { $schema: CONFIG_SCHEMA_URL, ci: true }],
    ['ci.heal', { $schema: CONFIG_SCHEMA_URL, ci: { heal: 'yes' } }],
    ['ci.updateGroundingCache', { $schema: CONFIG_SCHEMA_URL, ci: { updateGroundingCache: 1 } }],
    ['grounding', { $schema: CONFIG_SCHEMA_URL, grounding: true }],
    ['grounding.repositoryPolicy', { $schema: CONFIG_SCHEMA_URL, grounding: { repositoryPolicy: 'local' } }],
    ['grounding.localWriteBack', { $schema: CONFIG_SCHEMA_URL, grounding: { localWriteBack: 'manual' } }],
  ] as const)('rejects a wrong type for %s', (_field, value) => {
    expectRejected(RawConfig, value);
  });

  it('reuses TargetDefinition by accepting only Chromium targets without malformed secret-sink origins or embedded secret references', () => {
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, targets: { app: TARGET } });
    expectAccepted(RawConfig, {
      $schema: CONFIG_SCHEMA_URL,
      targets: { app: { ...TARGET, secretSinkOrigins: { '{{secrets.app.password}}': ['https://idp.example.test'] } } },
    });
    expectRejected(RawConfig, { $schema: CONFIG_SCHEMA_URL, targets: { app: { baseUrl: TARGET.baseUrl, executor: { kind: 'playwright', browser: 'firefox' } } } });
    expectRejected(RawConfig, { $schema: CONFIG_SCHEMA_URL, targets: { app: { baseUrl: TARGET.baseUrl, executor: { kind: 'playwright', browser: 'webkit' } } } });
    expectRejected(RawConfig, { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, baseUrl: 'https://example.com/{{secrets.TOKEN}}' } } });
    expectRejected(RawConfig, {
      $schema: CONFIG_SCHEMA_URL,
      targets: { app: { ...TARGET, secretSinkOrigins: { '{{secrets.app.password}}': ['https://idp.example.test/path'] } } },
    });
  });

  it.each(['claude', 'codex', 'auto'] as const)('accepts %s as an AI provider', (provider) => {
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, ai: { provider } });
  });

  it.each(['anthropic', 'openai', 'Claude'] as const)('rejects %s as an unsupported AI provider', (provider) => {
    expectRejected(RawConfig, { $schema: CONFIG_SCHEMA_URL, ai: { provider } });
  });

  it('accepts an AI timeout of one millisecond at the positive-integer boundary', () => {
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, ai: { timeoutMs: 1, maxGenerateAttempts: 2 } });
  });

  it.each([0, -1, 1.5, '1000'] as const)('rejects an invalid AI timeout value: %j', (timeoutMs) => {
    expectRejected(RawConfig, { $schema: CONFIG_SCHEMA_URL, ai: { timeoutMs, maxGenerateAttempts: 2 } });
  });

  it.each([1, 2, 3, 4, 5])('accepts maxGenerateAttempts %d within the inclusive range', (maxGenerateAttempts) => {
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, ai: { maxGenerateAttempts } });
  });

  it.each([0, 6, 1.5, '2'] as const)('rejects an invalid maxGenerateAttempts value: %j', (maxGenerateAttempts) => {
    expectRejected(RawConfig, { $schema: CONFIG_SCHEMA_URL, ai: { maxGenerateAttempts } });
  });

  it.each([1, 65_535])('accepts viewer port %d at the inclusive boundary', (port) => {
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, viewer: { port } });
  });

  it.each(['committed', 'uncommitted'] as const)('accepts %s as a grounding repository policy', (repositoryPolicy) => {
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, grounding: { repositoryPolicy } });
  });

  it.each(['auto', 'explicit'] as const)('accepts %s as a grounding write-back posture', (localWriteBack) => {
    expectAccepted(RawConfig, { $schema: CONFIG_SCHEMA_URL, grounding: { localWriteBack } });
  });

  it.each([0, 65_536, 1.5])('rejects viewer port %d outside the integer range', (port) => {
    expectRejected(RawConfig, { $schema: CONFIG_SCHEMA_URL, viewer: { port } });
  });
});
