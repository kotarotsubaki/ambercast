import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { getConfigJsonSchema } from '#core/config/json-schema.js';
import { RawConfig } from '#core/config/schema.js';

const CONFIG_SCHEMA_URL = 'https://ambercast.dev/schema/config.json';
const TARGET = { baseUrl: 'https://example.test' } as const;

describe('config JSON Schema document', () => {
  it('publishes optional nonempty targets.*.storageState', () => {
    const schema = getConfigJsonSchema() as unknown as { properties: { targets: { additionalProperties: { required?: string[]; properties: Record<string, unknown> } } } };
    const target = schema.properties.targets.additionalProperties;
    expect(target.properties).toHaveProperty('storageState', expect.objectContaining({ type: 'string', minLength: 1 }));
    expect(target.required ?? []).not.toContain('storageState');
  });

  it.each([
    ['.auth/member.json', true], ['/state/member.json', true], ['~/.auth/member.json', true],
    ['$HOME/member.json', true], ['%X%/member.json', true], ['', false], [null, false], [42, false], [false, false], [[], false], [{}, false],
  ] as const)('validates storageState %j consistently at both schema boundaries', (storageState, accepted) => {
    const document = { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, storageState } } };
    const validator = new Ajv2020({ strict: true }).compile(getConfigJsonSchema());
    expect.soft(RawConfig.safeParse(document).success).toBe(accepted);
    expect(validator(document)).toBe(accepted);
  });
  it('TEST-L6 publishes optional string targets.*.locale', () => {
    const schema = getConfigJsonSchema() as unknown as { properties: { targets: { additionalProperties: { required?: string[]; properties: { locale: { type: string } } } } } };
    const target = schema.properties.targets.additionalProperties;
    expect(target.properties.locale.type).toBe('string');
    expect(target.required ?? []).not.toContain('locale');
  });
  it('returns a strict-compilable JSON Schema 2020-12 document', () => {
    const schema = getConfigJsonSchema();

    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(() => new Ajv2020({ strict: true }).compile(schema)).not.toThrow();
  });

  it('derives an equal but independent schema for every call', () => {
    const first = getConfigJsonSchema();
    const second = getConfigJsonSchema();

    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  it('publishes the exact config schema metadata', () => {
    const schema = getConfigJsonSchema();

    expect(schema.$id).toBe('https://kotarotsubaki.github.io/ambercast/schemas/config.schema.json');
    expect(schema.title).toBe('ambercast config schema');
    expect(schema.description).toBe('Validates the parsed contents of a present Ambercast configuration file.');
  });

  it.each([
    ['a minimal present config file', { $schema: CONFIG_SCHEMA_URL }, true],
    ['a document missing its required $schema', {}, false],
    ['an unknown top-level key', { $schema: CONFIG_SCHEMA_URL, unexpected: true }, false],
    ['a target using the default executor', { $schema: CONFIG_SCHEMA_URL, targets: { app: TARGET } }, true],
    ['an explicit Playwright executor', { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, executor: { kind: 'playwright', browser: 'chromium' } } } }, true],
    ['an unsupported executor kind', { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, executor: { kind: 'stagehand' } } } }, false],
    ['an unknown executor key', { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, executor: { kind: 'playwright', unexpected: true } } } }, false],
    ['a target with a secret-sink origin', { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, secretSinkOrigins: { '{{secrets.app.password}}': ['https://idp.example.test'] } } } }, true],
    ['a legacy target browser', { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, browser: 'chromium' } } }, false],
    ['an unsupported browser', { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, executor: { kind: 'playwright', browser: 'firefox' } } } }, false],
    ['a target URL embedding a secret reference', { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, baseUrl: 'https://example.com/{{secrets.TOKEN}}' } } }, false],
    ['a target secret-sink origin with a path', { $schema: CONFIG_SCHEMA_URL, targets: { app: { ...TARGET, secretSinkOrigins: { '{{secrets.app.password}}': ['https://idp.example.test/path'] } } } }, false],
    ['a supported AI provider', { $schema: CONFIG_SCHEMA_URL, ai: { provider: 'codex' } }, true],
    ['an invalid AI provider', { $schema: CONFIG_SCHEMA_URL, ai: { provider: 'openai' } }, false],
    ['the positive AI timeout boundary', { $schema: CONFIG_SCHEMA_URL, ai: { timeoutMs: 1, maxGenerateAttempts: 2 } }, true],
    ['a zero AI timeout', { $schema: CONFIG_SCHEMA_URL, ai: { timeoutMs: 0, maxGenerateAttempts: 2 } }, false],
    ['a negative AI timeout', { $schema: CONFIG_SCHEMA_URL, ai: { timeoutMs: -1, maxGenerateAttempts: 2 } }, false],
    ['a fractional AI timeout', { $schema: CONFIG_SCHEMA_URL, ai: { timeoutMs: 1.5, maxGenerateAttempts: 2 } }, false],
    ['a wrong-typed AI timeout', { $schema: CONFIG_SCHEMA_URL, ai: { timeoutMs: '1000', maxGenerateAttempts: 2 } }, false],
    ['one generate attempt', { $schema: CONFIG_SCHEMA_URL, ai: { maxGenerateAttempts: 1 } }, true],
    ['two generate attempts', { $schema: CONFIG_SCHEMA_URL, ai: { maxGenerateAttempts: 2 } }, true],
    ['three generate attempts', { $schema: CONFIG_SCHEMA_URL, ai: { maxGenerateAttempts: 3 } }, true],
    ['four generate attempts', { $schema: CONFIG_SCHEMA_URL, ai: { maxGenerateAttempts: 4 } }, true],
    ['five generate attempts', { $schema: CONFIG_SCHEMA_URL, ai: { maxGenerateAttempts: 5 } }, true],
    ['a zero generate-attempt budget', { $schema: CONFIG_SCHEMA_URL, ai: { maxGenerateAttempts: 0 } }, false],
    ['an overlarge generate-attempt budget', { $schema: CONFIG_SCHEMA_URL, ai: { maxGenerateAttempts: 6 } }, false],
    ['a fractional generate-attempt budget', { $schema: CONFIG_SCHEMA_URL, ai: { maxGenerateAttempts: 1.5 } }, false],
    ['the lowest valid viewer port', { $schema: CONFIG_SCHEMA_URL, viewer: { port: 1 } }, true],
    ['the highest valid viewer port', { $schema: CONFIG_SCHEMA_URL, viewer: { port: 65_535 } }, true],
    ['a viewer port below the range', { $schema: CONFIG_SCHEMA_URL, viewer: { port: 0 } }, false],
    ['a viewer port above the range', { $schema: CONFIG_SCHEMA_URL, viewer: { port: 65_536 } }, false],
    ['a non-integer viewer port', { $schema: CONFIG_SCHEMA_URL, viewer: { port: 1.5 } }, false],
    ['a committed grounding policy', { $schema: CONFIG_SCHEMA_URL, grounding: { repositoryPolicy: 'committed' } }, true],
    ['an uncommitted grounding policy', { $schema: CONFIG_SCHEMA_URL, grounding: { repositoryPolicy: 'uncommitted' } }, true],
    ['an automatic grounding write-back posture', { $schema: CONFIG_SCHEMA_URL, grounding: { localWriteBack: 'auto' } }, true],
    ['an explicit grounding write-back posture', { $schema: CONFIG_SCHEMA_URL, grounding: { localWriteBack: 'explicit' } }, true],
    ['a complete grounding group', { $schema: CONFIG_SCHEMA_URL, grounding: { repositoryPolicy: 'committed', localWriteBack: 'explicit' } }, true],
    ['an empty grounding group', { $schema: CONFIG_SCHEMA_URL, grounding: {} }, true],
    ['an invalid grounding policy', { $schema: CONFIG_SCHEMA_URL, grounding: { repositoryPolicy: 'local' } }, false],
    ['an invalid grounding write-back posture', { $schema: CONFIG_SCHEMA_URL, grounding: { localWriteBack: 'manual' } }, false],
    ['an unknown grounding key', { $schema: CONFIG_SCHEMA_URL, grounding: { unexpected: true } }, false],
  ] as const)('matches RawConfig for %s', (_name, document, expected) => {
    const validator = new Ajv2020({ strict: true }).compile(getConfigJsonSchema());
    const zodVerdict = RawConfig.safeParse(document).success;
    const ajvVerdict = validator(document);

    expect.soft(zodVerdict).toBe(expected);
    expect.soft(ajvVerdict).toBe(expected);
    expect(ajvVerdict).toBe(zodVerdict);
  });

  it('derives the optional maxGenerateAttempts property and its stable description', () => {
    const schema = getConfigJsonSchema();
    expect(schema).toMatchObject({
      properties: {
        ai: {
          properties: {
            maxGenerateAttempts: {
              type: 'integer',
              minimum: 1,
              maximum: 5,
              description: 'Maximum provider attempts per prompt during generate when the local validators reject a response. Between 1 and 5, default 2. Never applies to heal repairs.',
            },
          },
        },
      },
    });
    const aiSchema = (schema as unknown as { properties: { ai: { required?: readonly string[] } } }).properties.ai;
    expect(aiSchema.required ?? []).not.toContain('maxGenerateAttempts');
  });

  it('publishes optional target executor and the supported kind', () => {
    const schema = getConfigJsonSchema() as unknown as { properties: { targets: { additionalProperties: { required: readonly string[]; properties: { executor: { properties: { kind: { enum: readonly string[] } } } } } } } };
    const target = schema.properties.targets.additionalProperties;
    expect(target.required).toStrictEqual(['baseUrl']);
    expect(target.properties.executor.properties.kind.enum).toStrictEqual(['playwright']);
  });
});
