import { describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import {
  RawConfig,
  type ConfigEnvSnapshot,
  type ResolvedConfig,
} from '#core/config/schema.js';
import { CLI_MANIFEST } from '#core/cli/manifest.js';
import { ConfigInvalidError } from '#core/errors/config-invalid-error.js';
import { DEFAULT_RAW_CONFIG } from '#config/defaults.js';
import { loadConfig } from '#config/load.js';
import { computeInputsDigest } from '#core/ir/digest.js';
import { normalizeTestMd } from '#core/ir/normalize.js';
import { promptTemplateFingerprint } from '#core/ai/prompt-envelope.js';
import { planProducerBundleFingerprint } from '#core/ai/plan-producer-bundle.js';
import { toTargetDefinition } from '#core/target/resolve.js';
import type { StorageAdapter } from '#ports/storage.js';
import { EXPECTED_DEFAULT_CONFIG } from './expected-default-config.fixture.js';
import { createInMemoryStorage } from '../../doubles/create-in-memory-storage.js';

const CONFIG_SCHEMA_URL = 'https://ambercast.dev/schema/config.json';
const CWD = '/workspace/project/apps/client';
const ANCESTOR_CONFIG_PATH = '/workspace/project/ambercast.config.json';
const COMMAND_CONFIG_PATH = `${CWD}/settings/command.json`;
const ENVIRONMENT_CONFIG_PATH = `${CWD}/settings/environment.json`;
const ABSOLUTE_COMMAND_CONFIG_PATH = '/workspace/explicit/command.json';
const ABSOLUTE_ENVIRONMENT_CONFIG_PATH = '/workspace/explicit/environment.json';
const APP_TARGET = { baseUrl: 'http://app.test' } as const;
const ADMIN_TARGET = { baseUrl: 'http://admin.test' } as const;
const RESOLVED_APP_TARGET = { ...APP_TARGET, executor: { kind: 'playwright' as const, browser: 'chromium' as const }, surface: 'web' as const, healReplayIsolation: 'stateful' as const, resolveTimeoutMs: 5000 };
const RESOLVED_ADMIN_TARGET = { ...ADMIN_TARGET, executor: { kind: 'playwright' as const, browser: 'chromium' as const }, surface: 'web' as const, healReplayIsolation: 'stateful' as const, resolveTimeoutMs: 5000 };

interface LoadOptions {
  readonly cwd?: string | undefined;
  readonly configPathOverride?: string | undefined;
  readonly configEnv?: ConfigEnvSnapshot | undefined;
}

function expectedDefaults(configRoot: string): ResolvedConfig {
  const rootPrefix = configRoot === '/' ? '' : configRoot;

  return {
    testDir: `${rootPrefix}/tests/ambercast`,
    runsDir: `${rootPrefix}/tests/ambercast/.runs`,
    projectRoot: configRoot,
    testMatch: ['**/*.test.md'],
    testIgnore: ['**/.runs/**', '**/*.ambercast.plan.json', '**/*.ambercast.grounding.json'],
    targets: {
      'web-user': {
        baseUrl: 'http://localhost:3000',
        executor: { kind: 'playwright', browser: 'chromium' },
        surface: 'web',
        healReplayIsolation: 'stateful',
        resolveTimeoutMs: 5000,
      },
    },
    defaultTarget: 'web-user',
    secrets: { allow: [] },
    ai: {
      provider: 'auto',
      timeoutMs: 600_000,
      maxGenerateAttempts: 2,
    },
    viewer: {
      port: 4_600,
    },
    ci: {
      heal: false,
      updateGroundingCache: false,
    },
    grounding: {
      repositoryPolicy: 'committed',
      localWriteBack: 'auto',
    },
    heal: {
      caseTimeoutMs: 300_000,
    },
  };
}

function withoutDefaultTarget(config: ResolvedConfig): Omit<ResolvedConfig, 'defaultTarget'> {
  const { defaultTarget: _defaultTarget, ...configWithoutDefaultTarget } = config;
  return configWithoutDefaultTarget;
}

function containsIssuePath(value: unknown, expectedPath: readonly string[]): boolean {
  if (Array.isArray(value)) {
    const isExpectedPath = value.length === expectedPath.length
      && value.every((segment, index) => segment === expectedPath[index]);

    return isExpectedPath || value.some((member) => containsIssuePath(member, expectedPath));
  }

  if (value !== null && typeof value === 'object') {
    return Object.values(value).some((member) => containsIssuePath(member, expectedPath));
  }

  return false;
}

async function writeConfig(storage: StorageAdapter, path: string, content: Record<string, unknown>): Promise<void> {
  await storage.writeText(path, JSON.stringify({ $schema: CONFIG_SCHEMA_URL, ...content }));
}

async function load(storage: StorageAdapter, options: LoadOptions = {}): Promise<ResolvedConfig> {
  const loaded: unknown = await loadConfig({
    cwd: options.cwd ?? CWD,
    storage,
    ...(options.configPathOverride === undefined ? {} : { configPathOverride: options.configPathOverride }),
    ...(options.configEnv === undefined ? {} : { configEnv: options.configEnv }),
  });

  return isLoadedConfig(loaded) ? loaded.resolved : loaded as ResolvedConfig;
}

function isLoadedConfig(value: unknown): value is { readonly resolved: ResolvedConfig; readonly source: { readonly path: string | null } } {
  return value !== null && typeof value === 'object' && 'resolved' in value && 'source' in value;
}

async function expectConfigInvalid(operation: Promise<unknown>): Promise<ConfigInvalidError> {
  let thrown: unknown;

  try {
    await operation;
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBeInstanceOf(ConfigInvalidError);

  if (!(thrown instanceof ConfigInvalidError)) {
    throw new Error('Expected a ConfigInvalidError.');
  }

  expect(thrown.kind).toBe('config-invalid');
  expect(thrown.exitCode).toBe(2);
  return thrown;
}

function expectNestedGroupsToBeIndependent(first: ResolvedConfig, second: ResolvedConfig): void {
  expect(first.testMatch).not.toBe(second.testMatch);
  expect(first.testMatch).not.toBe(DEFAULT_RAW_CONFIG.testMatch);
  expect(second.testMatch).not.toBe(DEFAULT_RAW_CONFIG.testMatch);

  expect(first.testIgnore).not.toBe(second.testIgnore);
  expect(first.testIgnore).not.toBe(DEFAULT_RAW_CONFIG.testIgnore);
  expect(second.testIgnore).not.toBe(DEFAULT_RAW_CONFIG.testIgnore);

  expect(first.targets).not.toBe(second.targets);
  expect(first.targets).not.toBe(DEFAULT_RAW_CONFIG.targets);
  expect(second.targets).not.toBe(DEFAULT_RAW_CONFIG.targets);

  for (const targetName of Object.keys(first.targets)) {
    expect(first.targets[targetName]).not.toBe(second.targets[targetName]);
  }

  expect(first.ai).not.toBe(second.ai);
  expect(first.ai).not.toBe(DEFAULT_RAW_CONFIG.ai);
  expect(second.ai).not.toBe(DEFAULT_RAW_CONFIG.ai);

  expect(first.viewer).not.toBe(second.viewer);
  expect(first.viewer).not.toBe(DEFAULT_RAW_CONFIG.viewer);
  expect(second.viewer).not.toBe(DEFAULT_RAW_CONFIG.viewer);

  expect(first.ci).not.toBe(second.ci);
  expect(first.ci).not.toBe(DEFAULT_RAW_CONFIG.ci);
  expect(second.ci).not.toBe(DEFAULT_RAW_CONFIG.ci);

  expect(first.grounding).not.toBe(second.grounding);
  expect(first.grounding).not.toBe(DEFAULT_RAW_CONFIG.grounding);
  expect(second.grounding).not.toBe(DEFAULT_RAW_CONFIG.grounding);
}

async function createDiscoveryConflictFixture(): Promise<StorageAdapter> {
  const storage = createInMemoryStorage();

  await writeConfig(storage, ANCESTOR_CONFIG_PATH, { viewer: { port: 4_601 } });
  await writeConfig(storage, COMMAND_CONFIG_PATH, { viewer: { port: 4_602 } });
  await writeConfig(storage, ENVIRONMENT_CONFIG_PATH, { viewer: { port: 4_603 } });
  await writeConfig(storage, ABSOLUTE_COMMAND_CONFIG_PATH, { viewer: { port: 4_604 } });
  await writeConfig(storage, ABSOLUTE_ENVIRONMENT_CONFIG_PATH, { viewer: { port: 4_605 } });
  return storage;
}

describe('loadConfig', () => {
  describe('saved browser state paths', () => {
    it.each(['/workspace/unrelated', CWD, '/'])('anchors a relative state path to the selected config directory from cwd %s', async (cwd) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, ANCESTOR_CONFIG_PATH, {
        targets: { app: { ...APP_TARGET, storageState: '.auth/member.json' } }, defaultTarget: 'app',
      });
      const config = await load(storage, { cwd, configPathOverride: ANCESTOR_CONFIG_PATH });
      expect(config.targets.app).toHaveProperty('storageState', '/workspace/project/.auth/member.json');
    });

    it('preserves an absolute state path', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, ANCESTOR_CONFIG_PATH, {
        targets: { app: { ...APP_TARGET, storageState: '/state/marker-member.json' } }, defaultTarget: 'app',
      });
      expect((await load(storage)).targets.app).toHaveProperty('storageState', '/state/marker-member.json');
    });

    it.each(['~/.auth/member.json', '$HOME/member.json', '${HOME}/member.json', '%X%/member.json'])(
      'treats %s as literal relative path text', async (storageState) => {
        const storage = createInMemoryStorage();
        await writeConfig(storage, ANCESTOR_CONFIG_PATH, { targets: { app: { ...APP_TARGET, storageState } }, defaultTarget: 'app' });
        expect((await load(storage)).targets.app).toHaveProperty('storageState', `/workspace/project/${storageState}`);
      },
    );

    it('rejects an empty state path at the configuration key', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, ANCESTOR_CONFIG_PATH, { targets: { app: { ...APP_TARGET, storageState: '' } }, defaultTarget: 'app' });
      const error = await expectConfigInvalid(load(storage));
      expect(error.message).toContain('targets.app.storageState');
    });

    it.each([
      './marker-state.json', '../marker-state.json', '.auth/./marker-state.json', '.auth/../marker-state.json',
      '.auth//marker-state.json', '/state/./marker-state.json', '/state/../marker-state.json', '/state//marker-state.json',
    ])('rejects non-normalized state path %s without disclosing its value', async (storageState) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, ANCESTOR_CONFIG_PATH, { targets: { app: { ...APP_TARGET, storageState } }, defaultTarget: 'app' });
      const error = await expectConfigInvalid(load(storage));
      expect(error.message).toContain('targets.app.storageState');
      expect(`${error.message} ${JSON.stringify(error.details)} ${String(error.cause)}`).not.toContain(storageState);
      expect(`${error.message} ${JSON.stringify(error.details)} ${String(error.cause)}`).not.toContain('marker-state');
    });

    it('does not inspect the state file while loading configuration', async () => {
      const backing = createInMemoryStorage();
      await writeConfig(backing, ANCESTOR_CONFIG_PATH, {
        targets: { app: { ...APP_TARGET, storageState: '.auth/absent.json' } }, defaultTarget: 'app',
      });
      const readText = vi.fn(backing.readText);
      const exists = vi.fn(backing.exists);
      const readTextSnapshot = vi.fn(backing.readTextSnapshot);
      const readTextSnapshotIfExists = vi.fn(backing.readTextSnapshotIfExists);
      const config = await load({ ...backing, readText, exists, readTextSnapshot, readTextSnapshotIfExists });
      expect(config.targets.app).toHaveProperty('storageState', '/workspace/project/.auth/absent.json');
      for (const reader of [readText, exists, readTextSnapshot, readTextSnapshotIfExists]) {
        expect(reader.mock.calls.flat()).not.toContain('/workspace/project/.auth/absent.json');
      }
    });

    it.each(['add', 'change', 'rewrite'] as const)('keeps the target projection and inputsDigest unchanged after state %s', async (operation) => {
      const storage = createInMemoryStorage();
      const firstPath = '/state/marker-first.json';
      const secondPath = '/state/marker-second.json';
      await storage.writeText(firstPath, '{"marker":"original-content"}');
      await writeConfig(storage, ANCESTOR_CONFIG_PATH, {
        targets: { app: { ...APP_TARGET, ...(operation === 'add' ? {} : { storageState: firstPath }) } }, defaultTarget: 'app',
      });
      const first = await load(storage);
      if (operation === 'rewrite') {
        await storage.writeText(firstPath, '{"marker":"changed-content"}');
      } else {
        await writeConfig(storage, ANCESTOR_CONFIG_PATH, { targets: { app: { ...APP_TARGET, storageState: secondPath } }, defaultTarget: 'app' });
      }
      const second = await load(storage);
      const before = toTargetDefinition(first.targets.app!);
      const after = toTargetDefinition(second.targets.app!);
      expect(before).toEqual({ surface: 'web', baseUrl: APP_TARGET.baseUrl });
      expect(after).toStrictEqual(before);
      const digest = (targetDefinitions: ReturnType<typeof toTargetDefinition>) => computeInputsDigest({
        normalizedTestMd: normalizeTestMd('# Saved-state fixture\n'), schemaVersion: 5,
        generatorPromptTemplateFingerprint: promptTemplateFingerprint(),
        planProducerBundleFingerprint: planProducerBundleFingerprint(), targetDefinitions: { app: targetDefinitions },
      });
      expect(digest(after)).toBe(digest(before));
    });
  });
  describe('TEST-L1 target locale', () => {
    it.each([
      ['ja-jp', 'ja-JP'],
      ['en-US', 'en-US'],
      ['zh-Hant-TW', 'zh-Hant-TW'],
      ['und', 'und'],
    ] as const)('canonicalizes %s to %s', async (locale, expected) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, ANCESTOR_CONFIG_PATH, { targets: { app: { baseUrl: 'http://app.test', locale } } });
      expect((await load(storage)).targets.app?.locale).toBe(expected);
    });

    it.each(['', 'not a locale!!', 123] as const)('rejects invalid locale %s at the dotted path', async (locale) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, ANCESTOR_CONFIG_PATH, { targets: { app: { baseUrl: 'http://app.test', locale } } });
      const error = await expectConfigInvalid(load(storage));
      expect(error.kind).toBe('config-invalid');
      expect(error.exitCode).toBe(2);
      expect(error.message).toContain('targets.app.locale');
      if (locale === '') expect(error.message).not.toContain('""');
      if (locale === 123) expect(error.message).not.toContain('123');
    });
  });
  describe('configuration selection', () => {
    it.each([
      [
        'a relative command override ahead of the environment override and ancestor file',
        'settings/command.json',
        { configPathOverride: 'settings/environment.json' },
        `${CWD}/settings`,
        4_602,
      ],
      [
        'an absolute command override ahead of the environment override and ancestor file',
        ABSOLUTE_COMMAND_CONFIG_PATH,
        { configPathOverride: ABSOLUTE_ENVIRONMENT_CONFIG_PATH },
        '/workspace/explicit',
        4_604,
      ],
      [
        'the environment override when the command override is an empty string',
        '',
        { configPathOverride: 'settings/environment.json' },
        `${CWD}/settings`,
        4_603,
      ],
      [
        'a relative environment override ahead of an ancestor file',
        undefined,
        { configPathOverride: 'settings/environment.json' },
        `${CWD}/settings`,
        4_603,
      ],
      [
        'an absolute environment override ahead of an ancestor file',
        undefined,
        { configPathOverride: ABSOLUTE_ENVIRONMENT_CONFIG_PATH },
        '/workspace/explicit',
        4_605,
      ],
      [
        'the nearest ancestor file when the environment override is an empty string',
        undefined,
        { configPathOverride: '' },
        '/workspace/project',
        4_601,
      ],
      [
        'the nearest ancestor file when neither explicit source is supplied',
        undefined,
        undefined,
        '/workspace/project',
        4_601,
      ],
    ] as const)(
      'selects %s',
      async (_description, configPathOverride, configEnv, expectedRoot, expectedViewerPort) => {
        const config = await load(await createDiscoveryConflictFixture(), { configPathOverride, configEnv });

        expect(config).toStrictEqual({
          ...expectedDefaults(expectedRoot),
          viewer: { port: expectedViewerPort },
        });
      },
    );

    it.each([
      ['a command override', { configPathOverride: '/workspace/missing-command.json' }],
      ['an environment override', { configEnv: { configPathOverride: '/workspace/missing-environment.json' } }],
    ] as const)('treats a missing %s as terminal instead of falling through', async (_source, options) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, ANCESTOR_CONFIG_PATH, { viewer: { port: 4_601 } });

      await expectConfigInvalid(load(storage, options));
    });

    it('selects the nearest ambercast.config.json and ignores another marker while walking ancestors', async () => {
      const storage = createInMemoryStorage();
      await storage.writeText('/workspace/project/package.json', '{"name":"project"}');
      await writeConfig(storage, '/workspace/ambercast.config.json', { viewer: { port: 4_606 } });
      await writeConfig(storage, ANCESTOR_CONFIG_PATH, { viewer: { port: 4_607 } });

      const config = await load(storage);

      expect(config).toStrictEqual({
        ...expectedDefaults('/workspace/project'),
        viewer: { port: 4_607 },
      });
    });

    it('reaches the filesystem root and uses defaults when no configuration file exists', async () => {
      const config = await load(createInMemoryStorage(), { cwd: '/' });

      expect(config).toStrictEqual(expectedDefaults('/'));
    });

    it('returns the selected configuration path with the resolved configuration', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, ANCESTOR_CONFIG_PATH, {});

      await expect(loadConfig({ cwd: CWD, storage })).resolves.toStrictEqual({
        resolved: expectedDefaults('/workspace/project'),
        source: { path: ANCESTOR_CONFIG_PATH },
      });
    });

    it('returns a null source path when no configuration file exists', async () => {
      const storage = createInMemoryStorage();

      await expect(loadConfig({ cwd: CWD, storage })).resolves.toStrictEqual({
        resolved: expectedDefaults(CWD),
        source: { path: null },
      });
    });

    it('checks the root candidate before falling back to defaults', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, '/ambercast.config.json', { viewer: { port: 4_608 } });

      const config = await load(storage);

      expect(config).toStrictEqual({
        ...expectedDefaults('/'),
        viewer: { port: 4_608 },
      });
    });

    it('sets projectRoot to the selected configuration file parent directory', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, ANCESTOR_CONFIG_PATH, {});

      const config = await load(storage);

      expect(config.projectRoot).toBe('/workspace/project');
    });

    it('sets projectRoot to cwd when no configuration file exists', async () => {
      const config = await load(createInMemoryStorage());

      expect(config.projectRoot).toBe(CWD);
    });

    it.each([
      ['a command override with a dot segment', { configPathOverride: './ambercast.config.json' }],
      ['a command override with a repeated separator', { configPathOverride: 'settings//ambercast.config.json' }],
      ['an environment override with a dot segment', { configEnv: { configPathOverride: './ambercast.config.json' } }],
      ['an environment override with a repeated separator', { configEnv: { configPathOverride: 'settings//ambercast.config.json' } }],
      ['a command override with an absolute dot segment', { configPathOverride: '/workspace/./ambercast.config.json' }],
      ['a command override with an absolute dot-dot segment', { configPathOverride: '/workspace/../ambercast.config.json' }],
      ['a command override with an absolute repeated separator', { configPathOverride: '/workspace//ambercast.config.json' }],
      ['a command override with an absolute trailing separator', { configPathOverride: '/workspace/ambercast.config.json/' }],
      ['an environment override with an absolute dot segment', { configEnv: { configPathOverride: '/workspace/./ambercast.config.json' } }],
      ['an environment override with an absolute dot-dot segment', { configEnv: { configPathOverride: '/workspace/../ambercast.config.json' } }],
      ['an environment override with an absolute repeated separator', { configEnv: { configPathOverride: '/workspace//ambercast.config.json' } }],
      ['an environment override with an absolute trailing separator', { configEnv: { configPathOverride: '/workspace/ambercast.config.json/' } }],
    ] as const)('classifies %s as invalid configuration rather than leaking RangeError', async (_description, options) => {
      await expectConfigInvalid(load(createInMemoryStorage(), options));
    });
  });

  describe('parsing and validation failures', () => {
    it('wraps malformed JSON in ConfigInvalidError while retaining its SyntaxError cause', async () => {
      const storage = createInMemoryStorage();
      const malformedJson = '{"$schema":';
      await storage.writeText(`${CWD}/ambercast.config.json`, malformedJson);

      const error = await expectConfigInvalid(load(storage));

      expect(error.cause).toBeInstanceOf(SyntaxError);
    });

    // A `null` top-level document is the only non-object case whose observable
    // behavior depends on `rejectUnsafeRawKeys` returning early:
    // `Object.prototype.hasOwnProperty.call` throws for `null` but not boxed
    // primitives or arrays, so it alone merits dedicated coverage.
    it('wraps a null top-level document in ConfigInvalidError', async () => {
      const storage = createInMemoryStorage();
      await storage.writeText(`${CWD}/ambercast.config.json`, 'null');

      await expectConfigInvalid(load(storage));
    });

    it('retains the failing Zod issue path for schema-invalid content', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, { viewer: { port: 0 } });

      const error = await expectConfigInvalid(load(storage));

      expect(error.details).toBeDefined();
      expect(containsIssuePath(error.details, ['viewer', 'port'])).toBe(true);
    });

    it('rejects a malformed secrets allowlist', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, { secrets: { allow: 'not-an-array-or-star' } });

      const error = await expectConfigInvalid(load(storage));

      expect(containsIssuePath(error.details, ['secrets', 'allow'])).toBe(true);
    });

    it('retains every failing Zod issue path for schema-invalid content with multiple violations', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, {
        ai: { provider: 'unsupported' },
        viewer: { port: 0 },
      });

      const error = await expectConfigInvalid(load(storage));

      expect(error.details).toBeDefined();
      expect(containsIssuePath(error.details, ['ai', 'provider'])).toBe(true);
      expect(containsIssuePath(error.details, ['viewer', 'port'])).toBe(true);
    });

    it.each([
      ['__proto__', `{"$schema":"${CONFIG_SCHEMA_URL}","__proto__":{}}`],
      ['constructor', `{"$schema":"${CONFIG_SCHEMA_URL}","constructor":{}}`],
    ] as const)('rejects a raw JSON %s key before any merge can use it', async (_key, rawDocument) => {
      const storage = createInMemoryStorage();
      await storage.writeText(`${CWD}/ambercast.config.json`, rawDocument);

      await expectConfigInvalid(load(storage));
    });

    it.each([
      ['testDir', { testDir: './checks' }],
      ['runsDir', { runsDir: 'artifacts//runs' }],
      ['testDir with an absolute dot segment', { testDir: '/workspace/./checks' }],
      ['testDir with an absolute dot-dot segment', { testDir: '/workspace/../checks' }],
      ['testDir with an absolute repeated separator', { testDir: '/workspace//checks' }],
      ['testDir with an absolute trailing separator', { testDir: '/workspace/checks/' }],
      ['runsDir with an absolute dot segment', { runsDir: '/workspace/./artifacts' }],
      ['runsDir with an absolute dot-dot segment', { runsDir: '/workspace/../artifacts' }],
      ['runsDir with an absolute repeated separator', { runsDir: '/workspace//artifacts' }],
      ['runsDir with an absolute trailing separator', { runsDir: '/workspace/artifacts/' }],
    ] as const)('rejects a resolved %s with non-normalized POSIX path syntax', async (_field, rawConfig) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, rawConfig);

      await expectConfigInvalid(load(storage));
    });

    it('surfaces a selected-file storage read error without reclassifying it', async () => {
      const selectedPath = `${CWD}/ambercast.config.json`;
      const sentinelError = new Error('sentinel storage read failure');
      const storage: StorageAdapter = {
        listDirectories: async () => [],
        realPath: async () => undefined,
        async readText(): Promise<string> {
          throw sentinelError;
        },
        async readTextSnapshot(): Promise<{ readonly text: string; readonly bytes: Uint8Array }> {
          throw sentinelError;
        },
        async readTextSnapshotIfExists(): Promise<{ readonly text: string; readonly bytes: Uint8Array } | null> {
          throw sentinelError;
        },
        async updateTextExclusive(): Promise<void> {
          throw sentinelError;
        },
        async writeText(): Promise<void> {},
        async readBinary(): Promise<Uint8Array> {
          return new Uint8Array();
        },
        async writeBinary(): Promise<void> {},
        async exists(path: string): Promise<boolean> {
          return path === selectedPath;
        },
        async listFiles(): Promise<readonly string[]> {
          return [];
        },
        async ensureDir(): Promise<void> {},
      };

      await expect(load(storage)).rejects.toBe(sentinelError);
    });
  });

  describe('merging and target validation', () => {
    it.each([
      ['omitted', undefined],
      ['kind only', { kind: 'playwright' }],
      ['explicit browser', { kind: 'playwright', browser: 'chromium' }],
    ] as const)('resolves the %s executor to Playwright Chromium', async (_description, executor) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, {
        targets: { app: { ...APP_TARGET, ...(executor === undefined ? {} : { executor }) } },
        defaultTarget: 'app',
      });
      expect((await load(storage)).targets.app?.executor).toStrictEqual({ kind: 'playwright', browser: 'chromium' });
    });

    it.each([
      ['unknown kind', { kind: 'stagehand' }, ['targets', 'app', 'executor', 'kind']],
      ['unsupported browser', { kind: 'playwright', browser: 'firefox' }, ['targets', 'app', 'executor', 'browser']],
      ['unknown key', { kind: 'playwright', extra: true }, ['targets', 'app', 'executor']],
    ] as const)('rejects an executor with %s', async (_description, executor, issuePath) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, { targets: { app: { ...APP_TARGET, executor } } });
      const error = await expectConfigInvalid(load(storage));
      expect(containsIssuePath(error.details, issuePath)).toBe(true);
    });

    it.each([
      [{ app: { ...APP_TARGET, browser: 'chromium' } }, 'app'],
      [{ admin: ADMIN_TARGET, app: { ...APP_TARGET, browser: 'chromium' } }, 'app'],
    ] as const)('reports the legacy browser key for target %s', async (targets, target) => {
      const storage = createInMemoryStorage();
      const configPath = `${CWD}/ambercast.config.json`;
      await writeConfig(storage, configPath, { targets });
      const error = await expectConfigInvalid(load(storage));
      expect(error.message).toBe(`targets.${target}.browser has moved to targets.${target}.executor.browser.`);
      expect(error.details).toStrictEqual({ configPath, target });
    });

    it('defaults an omitted resolveTimeoutMs to 5000 and keeps it equivalent to an explicit default', async () => {
      const omittedStorage = createInMemoryStorage();
      const explicitStorage = createInMemoryStorage();
      await writeConfig(omittedStorage, `${CWD}/ambercast.config.json`, { targets: { app: APP_TARGET }, defaultTarget: 'app' });
      await writeConfig(explicitStorage, `${CWD}/ambercast.config.json`, {
        targets: { app: { ...APP_TARGET, resolveTimeoutMs: 5000 } }, defaultTarget: 'app',
      });

      const [omitted, explicit] = await Promise.all([load(omittedStorage), load(explicitStorage)]);

      expect(omitted.targets.app?.resolveTimeoutMs).toBe(5000);
      expect(explicit.targets.app?.resolveTimeoutMs).toBe(omitted.targets.app?.resolveTimeoutMs);
    });

    it.each([-1, 60_001, 1.5, Number.NaN] as const)('rejects an invalid resolveTimeoutMs value %s', async (resolveTimeoutMs) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, {
        targets: { app: { ...APP_TARGET, resolveTimeoutMs } }, defaultTarget: 'app',
      });

      await expectConfigInvalid(load(storage));
    });

    it.each([0, 60_000] as const)('accepts resolveTimeoutMs boundary value %s', async (resolveTimeoutMs) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, {
        targets: { app: { ...APP_TARGET, resolveTimeoutMs } }, defaultTarget: 'app',
      });

      await expect(load(storage)).resolves.toMatchObject({ targets: { app: { resolveTimeoutMs } } });
    });

    it('keeps inputsDigest unchanged when resolveTimeoutMs changes', async () => {
      const firstStorage = createInMemoryStorage();
      const secondStorage = createInMemoryStorage();
      await writeConfig(firstStorage, `${CWD}/ambercast.config.json`, {
        targets: { app: { ...APP_TARGET, resolveTimeoutMs: 0 } }, defaultTarget: 'app',
      });
      await writeConfig(secondStorage, `${CWD}/ambercast.config.json`, {
        targets: { app: { ...APP_TARGET, resolveTimeoutMs: 60_000 } }, defaultTarget: 'app',
      });
      const [first, second] = await Promise.all([load(firstStorage), load(secondStorage)]);
      const digestFor = (target: NonNullable<typeof first.targets.app>) => computeInputsDigest({
        normalizedTestMd: normalizeTestMd('# test'),
        schemaVersion: 3,
        generatorPromptTemplateFingerprint: promptTemplateFingerprint(),
        planProducerBundleFingerprint: planProducerBundleFingerprint(),
        targetDefinitions: { app: toTargetDefinition(target) },
      });

      expect(digestFor(first.targets.app!)).toBe(digestFor(second.targets.app!));
    });

    it('deduplicates and UTF-16-sorts an explicit secret allowlist during resolution', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, {
        secrets: { allow: ['zeta', 'Alpha', 'zeta', 'account.password'] },
      });

      await expect(load(storage)).resolves.toMatchObject({
        secrets: { allow: ['Alpha', 'account.password', 'zeta'] },
      });
    });

    it('preserves an unrestricted secret allowlist during resolution', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, { secrets: { allow: '*' } });

      await expect(load(storage)).resolves.toMatchObject({ secrets: { allow: '*' } });
    });

    it('uses an explicit secret allowlist instead of the empty default', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, { secrets: { allow: ['account.password'] } });

      await expect(load(storage)).resolves.toMatchObject({ secrets: { allow: ['account.password'] } });
    });

    it('replaces targets atomically and clears the built-in default target when the file omits it', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, {
        targets: { app: RESOLVED_APP_TARGET, admin: RESOLVED_ADMIN_TARGET },
      });

      const config = await load(storage);

      expect(config).toStrictEqual({
        ...withoutDefaultTarget(expectedDefaults(CWD)),
        targets: { app: RESOLVED_APP_TARGET, admin: RESOLVED_ADMIN_TARGET },
      });
    });

    it('preserves a valid secret-sink origin map and rejects an invalid one while loading targets', async () => {
      const acceptedStorage = createInMemoryStorage();
      await writeConfig(acceptedStorage, `${CWD}/ambercast.config.json`, {
        targets: {
          app: {
            ...APP_TARGET,
            secretSinkOrigins: { '{{secrets.app.password}}': ['https://idp.example.test'] },
          },
        },
        defaultTarget: 'app',
      });

      await expect(load(acceptedStorage)).resolves.toMatchObject({
        targets: {
          app: {
            secretSinkOrigins: { '{{secrets.app.password}}': ['https://idp.example.test'] },
          },
        },
      });

      const rejectedStorage = createInMemoryStorage();
      await writeConfig(rejectedStorage, `${CWD}/ambercast.config.json`, {
        targets: {
          app: {
            ...APP_TARGET,
            secretSinkOrigins: { '{{secrets.app.password}}': ['https://idp.example.test/path'] },
          },
        },
        defaultTarget: 'app',
      });

      await expectConfigInvalid(load(rejectedStorage));
    });

    it('clears the built-in default target even when an atomic replacement still declares web-user', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, {
        targets: { 'web-user': RESOLVED_APP_TARGET },
      });

      const config = await load(storage);

      expect(config).toStrictEqual({
        ...withoutDefaultTarget(expectedDefaults(CWD)),
        targets: { 'web-user': RESOLVED_APP_TARGET },
      });
    });

    it('uses a supplied default target only when it names a supplied replacement target', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, {
        targets: { app: RESOLVED_APP_TARGET },
        defaultTarget: 'app',
      });

      const config = await load(storage);

      expect(config).toStrictEqual({
        ...expectedDefaults(CWD),
        targets: { app: RESOLVED_APP_TARGET },
        defaultTarget: 'app',
      });
    });

    it('allows the built-in default target when the file does not replace targets', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, { defaultTarget: 'web-user' });

      await expect(load(storage)).resolves.toStrictEqual(expectedDefaults(CWD));
    });

    it.each([
      ['a defaultTarget that names no replacement target', { targets: { app: APP_TARGET }, defaultTarget: 'missing' }],
      ['a defaultTarget that names no built-in target', { defaultTarget: 'missing' }],
      ['an empty targets replacement', { targets: {} }],
    ] as const)('rejects %s', async (_description, rawConfig) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, rawConfig);

      await expectConfigInvalid(load(storage));
    });

    it('merges ai, viewer, ci, and grounding one level deep while replacing other supplied top-level values', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, {
        testMatch: ['specs/**/*.test.md'],
        testIgnore: [],
        ai: { provider: 'claude', timeoutMs: 321, maxGenerateAttempts: 4 },
        viewer: { port: 4_321 },
        ci: { heal: true },
        grounding: { repositoryPolicy: 'uncommitted' },
      });

      const config = await load(storage);

      expect(config).toStrictEqual({
        ...expectedDefaults(CWD),
        testMatch: ['specs/**/*.test.md'],
        testIgnore: [],
        ai: { provider: 'claude', timeoutMs: 321, maxGenerateAttempts: 4 },
        viewer: { port: 4_321 },
        ci: { heal: true, updateGroundingCache: false },
        grounding: { repositoryPolicy: 'uncommitted', localWriteBack: 'auto' },
      });
    });

    it('rejects a supplied testMatch pattern that does not end in .test.md without echoing it', async () => {
      const storage = createInMemoryStorage();
      const invalidPattern = 'specs/**/*.md';
      await writeConfig(storage, `${CWD}/ambercast.config.json`, { testMatch: [invalidPattern] });

      const error = await expectConfigInvalid(load(storage));

      expect(error.message).toBe('Every testMatch pattern must end with .test.md.');
      expect(error.message).not.toContain(invalidPattern);
    });

    it('accepts an all-eligible multi-pattern testMatch array', async () => {
      const storage = createInMemoryStorage();
      const testMatch = ['specs/**/*.test.md', 'focused/*.test.md'];
      await writeConfig(storage, `${CWD}/ambercast.config.json`, { testMatch });

      await expect(load(storage)).resolves.toMatchObject({ testMatch });
    });

    // The fixed, pattern-free error contract makes within-array priority a code-review property rather than a black-box assertion.
    it.each([
      ['invalid-first', ['specs/**/*.md', 'focused/*.test.md']],
      ['invalid-last', ['focused/*.test.md', 'specs/**/*.md']],
    ] as const)('rejects a multi-pattern testMatch array when its %s pattern is invalid', async (_position, testMatch) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, { testMatch });

      const error = await expectConfigInvalid(load(storage));

      expect(error.message).toBe('Every testMatch pattern must end with .test.md.');
    });

    it('defaults an omitted grounding repository policy when the file supplies local write-back', async () => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, {
        grounding: { localWriteBack: 'explicit' },
      });

      await expect(load(storage)).resolves.toStrictEqual({
        ...expectedDefaults(CWD),
        grounding: { repositoryPolicy: 'committed', localWriteBack: 'explicit' },
      });
    });

    it.each([
      ['grounding.repositoryPolicy', { grounding: { repositoryPolicy: 'unsupported' } }],
      ['grounding.localWriteBack', { grounding: { localWriteBack: 'unsupported' } }],
    ] as const)('rejects an invalid %s enum value', async (_field, rawConfig) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, rawConfig);

      await expectConfigInvalid(load(storage));
    });
  });

  describe('environment AI provider precedence', () => {
    it.each(['claude', 'codex', 'auto'] as const)('overrides the file AI provider with valid raw value %s', async (provider) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, { ai: { provider: 'codex' } });

      const config = await load(storage, { configEnv: { aiProviderRaw: provider } });

      expect(config).toStrictEqual({
        ...expectedDefaults(CWD),
        ai: { provider, timeoutMs: 600_000, maxGenerateAttempts: 2 },
      });
    });

    it.each(['unsupported', ''] as const)('rejects an invalid raw AI provider %j', async (aiProviderRaw) => {
      await expectConfigInvalid(load(createInMemoryStorage(), { configEnv: { aiProviderRaw } }));
    });
  });

  describe('generate attempt configuration', () => {
    it('resolves the default when maxGenerateAttempts is omitted and honors an explicit override', async () => {
      const defaulted = await load(createInMemoryStorage());
      const storage = createInMemoryStorage();
      await writeConfig(storage, `${CWD}/ambercast.config.json`, { ai: { maxGenerateAttempts: 5 } });

      await expect(load(storage)).resolves.toMatchObject({ ai: { maxGenerateAttempts: 5 } });
      expect(defaulted.ai.maxGenerateAttempts).toBe(2);
    });
  });

  describe('path anchoring and result isolation', () => {
    it.each([
      [
        'relative directories against the ancestor config file directory',
        { testDir: 'checks', runsDir: 'artifacts' },
        '/workspace/project/checks',
        '/workspace/project/artifacts',
      ],
      [
        'absolute directories without re-anchoring them to the ancestor config file directory',
        { testDir: '/shared/checks', runsDir: '/shared/artifacts' },
        '/shared/checks',
        '/shared/artifacts',
      ],
      [
        'empty relative directories exactly at the selected config file directory',
        { testDir: '', runsDir: '' },
        '/workspace/project',
        '/workspace/project',
      ],
      [
        'the root directory unchanged instead of falling back to a default directory',
        { testDir: '/', runsDir: '/' },
        '/',
        '/',
      ],
    ] as const)('resolves %s', async (_description, rawConfig, testDir, runsDir) => {
      const storage = createInMemoryStorage();
      await writeConfig(storage, ANCESTOR_CONFIG_PATH, rawConfig);

      const config = await load(storage);

      expect(config).toStrictEqual({
        ...expectedDefaults('/workspace/project'),
        testDir,
        runsDir,
      });
    });

    it('creates non-aliased defaulted arrays and nested objects for every result and the defaults template', async () => {
      const storage = createInMemoryStorage();
      const first = await load(storage);
      const second = await load(storage);
      const mutableFirst = first as unknown as {
        testMatch: string[];
        testIgnore: string[];
        targets: Record<string, { baseUrl: string; executor: { kind: 'playwright'; browser: 'chromium' } }>;
        ai: { provider: 'claude' | 'codex' | 'auto' };
        viewer: { port: number };
        ci: { heal: boolean; updateGroundingCache: boolean };
        grounding: { repositoryPolicy: 'committed' | 'uncommitted'; localWriteBack: 'auto' | 'explicit' };
      };

      expectNestedGroupsToBeIndependent(first, second);

      mutableFirst.testMatch.push('mutated/**/*.test.md');
      mutableFirst.testIgnore.push('mutated-ignore');
      mutableFirst.targets['web-user']!.baseUrl = 'http://mutated.test';
      mutableFirst.ai.provider = 'claude';
      mutableFirst.viewer.port = 9_999;
      mutableFirst.ci.heal = true;
      mutableFirst.grounding.repositoryPolicy = 'uncommitted';

      expect(second).toStrictEqual(expectedDefaults(CWD));
      expect(DEFAULT_RAW_CONFIG).toStrictEqual(EXPECTED_DEFAULT_CONFIG);
    });

    it('creates non-aliased file-supplied arrays and nested objects for every result and the defaults template', async () => {
      const storage = createInMemoryStorage();
      const fileConfig = {
        testMatch: ['file/**/*.test.md'],
        testIgnore: ['file-ignore'],
        targets: { app: APP_TARGET },
        ai: { provider: 'codex', timeoutMs: 120_000, maxGenerateAttempts: 2 },
        viewer: { port: 4_321 },
        ci: { heal: true, updateGroundingCache: true },
        grounding: { repositoryPolicy: 'uncommitted', localWriteBack: 'explicit' },
      } as const;
      await writeConfig(storage, `${CWD}/ambercast.config.json`, fileConfig);

      const first = await load(storage);
      const second = await load(storage);
      const mutableFirst = first as unknown as {
        testMatch: string[];
        testIgnore: string[];
        targets: Record<string, { baseUrl: string; executor: { kind: 'playwright'; browser: 'chromium' } }>;
        ai: { provider: 'claude' | 'codex' | 'auto' };
        viewer: { port: number };
        ci: { heal: boolean; updateGroundingCache: boolean };
        grounding: { repositoryPolicy: 'committed' | 'uncommitted'; localWriteBack: 'auto' | 'explicit' };
      };

      expectNestedGroupsToBeIndependent(first, second);

      mutableFirst.testMatch.push('mutated/**/*.test.md');
      mutableFirst.testIgnore.push('mutated-ignore');
      mutableFirst.targets.app!.baseUrl = 'http://mutated.test';
      mutableFirst.ai.provider = 'claude';
      mutableFirst.viewer.port = 9_999;
      mutableFirst.ci.heal = false;
      mutableFirst.grounding.repositoryPolicy = 'committed';

      expect(second).toStrictEqual({
        ...withoutDefaultTarget(expectedDefaults(CWD)),
        ...fileConfig,
        targets: { app: RESOLVED_APP_TARGET },
        ai: { provider: 'codex', timeoutMs: 120_000, maxGenerateAttempts: 2 },
      });
      expect(DEFAULT_RAW_CONFIG).toStrictEqual(EXPECTED_DEFAULT_CONFIG);
    });
  });
});

describe('public AI configuration descriptions', () => {
  const timeoutDescription = 'Deadline in milliseconds for one provider dispatch. Applies to every generate, run, and heal dispatch. The heal case deadline is an admission boundary only, so an admitted dispatch may still run up to this value. Default 600000.';
  const maxGenerateAttemptsDescription = 'Maximum provider attempts per prompt during generate when the local validators reject a response. Between 1 and 5, default 2. Never applies to heal repairs.';

  async function documentationSection(setting: string): Promise<string> {
    const documentation = await readFile(new URL('../../../docs/configuration.md', import.meta.url), 'utf8');
    const heading = `## \`${setting}\`\n\n`;
    const sectionStart = documentation.indexOf(heading);
    expect(sectionStart).toBeGreaterThanOrEqual(0);
    const bodyStart = sectionStart + heading.length;
    const nextHeading = documentation.indexOf('\n## ', bodyStart);
    return documentation.slice(bodyStart, nextHeading === -1 ? undefined : nextHeading).trim();
  }

  function schemaDescriptions(): { readonly timeoutMs: string | undefined; readonly maxGenerateAttempts: string | undefined } {
    const aiSchema = RawConfig.shape.ai.unwrap();
    return {
      timeoutMs: aiSchema.shape.timeoutMs.description,
      maxGenerateAttempts: aiSchema.shape.maxGenerateAttempts.description,
    };
  }

  it('keeps the ai.timeoutMs description byte-identical across schema, CLI help, and documentation', async () => {
    const surfaces = [
      schemaDescriptions().timeoutMs,
      CLI_MANIFEST.helpFooter,
      await documentationSection('ai.timeoutMs'),
    ];

    for (const surface of surfaces) expect(surface).toContain(timeoutDescription);
  });

  it('keeps the ai.maxGenerateAttempts description byte-identical across schema, CLI help, and documentation', async () => {
    const surfaces = [
      schemaDescriptions().maxGenerateAttempts,
      CLI_MANIFEST.helpFooter,
      await documentationSection('ai.maxGenerateAttempts'),
    ];

    for (const surface of surfaces) expect(surface).toContain(maxGenerateAttemptsDescription);
  });
});
