import { describe, expect, it } from 'vitest';
import { toCodexStrictSchema, restoreCodexStrictValue, CodexStrictRestoreError } from '#adapters/ai/codex-cli/strict-schema.js';
import { typedJsonSchema } from '#core/ai/typed-json-schema.js';
import { ElementBindingProposalResponse, GeneratedPlanResponse, GeneratedPlanResponseRequest } from '#core/ir/schema.js';
import { encodeCodexStrictValue } from '../../../../support/codex-strict-encoding.js';

type Schema = Record<string, unknown>;
const string = { type: 'string' };
const closed = (properties: Schema, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const nullable = (schema: Schema) => ({ anyOf: [schema, { type: 'null' }] });
const record = (value: Schema) => ({ type: 'object', additionalProperties: value });
const entries = (value: Schema) => closed({ entries: { type: 'array', items: closed({ key: string, value }, ['key', 'value']) } }, ['entries']);
const schemas = [ElementBindingProposalResponse, GeneratedPlanResponseRequest, GeneratedPlanResponse].map(schema => typedJsonSchema(schema));

/** Visits schema positions so a property named pattern remains ordinary data. */
function nodes(schema: Schema): Schema[] {
  const children = [
    ...Object.values((schema.properties ?? {}) as Record<string, Schema>),
    ...Object.values((schema.$defs ?? {}) as Record<string, Schema>),
    ...((schema.anyOf ?? []) as Schema[]), ...((schema.oneOf ?? []) as Schema[]),
    ...(typeof schema.items === 'object' ? [schema.items as Schema] : []),
    ...(typeof schema.additionalProperties === 'object' ? [schema.additionalProperties as Schema] : []),
  ];
  return [schema, ...children.flatMap(nodes)];
}

describe('Codex strict schema contracts', () => {
  it('TEST-CXS-1 preserves nested union order and input', () => {
    const schema = { oneOf: [string, { oneOf: [{ type: 'number' }, { type: 'boolean' }] }] };
    const before = structuredClone(schema);
    expect(toCodexStrictSchema(schema)).toStrictEqual({ anyOf: [string, { anyOf: [{ type: 'number' }, { type: 'boolean' }] }] });
    expect(schema).toStrictEqual(before);
  });
  it('TEST-CXS-2 requires every property in declaration order including empty objects', () => {
    expect(toCodexStrictSchema(closed({ z: string, a: string, b: { type: 'number' } }, ['z']))).toStrictEqual(closed({ z: string, a: nullable(string), b: nullable({ type: 'number' }) }, ['z', 'a', 'b']));
    expect(toCodexStrictSchema(closed({}))).toStrictEqual(closed({}));
    expect(toCodexStrictSchema({ type: 'object', properties: { x: string }, additionalProperties: false })).toStrictEqual(closed({ x: nullable(string) }, ['x']));
  });
  it('TEST-CXS-3 wraps records and removes propertyNames', () => {
    expect(toCodexStrictSchema({ ...record(string), propertyNames: { minLength: 1 } })).toStrictEqual(entries(string));
  });
  it('TEST-CXS-4 removes all four lookarounds without deleting a property named pattern', () => {
    const properties = Object.fromEntries(['(?=x)x', '(?!x)y', '(?<=x)y', '(?<!x)y', '^x$'].map((pattern, i) => [`p${i}`, { type: 'string', pattern }]));
    properties.pattern = { type: 'string', pattern: '^kept$' };
    const expected = { p0: string, p1: string, p2: string, p3: string, p4: { type: 'string', pattern: '^x$' }, pattern: { type: 'string', pattern: '^kept$' } };
    expect(toCodexStrictSchema(closed(properties, Object.keys(properties)))).toStrictEqual(closed(expected, Object.keys(expected)));
  });
  it('TEST-CXS-5 recursively transforms definitions, items, union branches and record values', () => {
    const leaf = { oneOf: [{ type: 'string', pattern: '(?!x).*' }, closed({ x: string }), { ...record(string), propertyNames: { minLength: 1 } }] };
    const converted = { anyOf: [string, closed({ x: nullable(string) }, ['x']), entries(string)] };
    const schema = { $defs: { leaf }, anyOf: [{ type: 'array', items: leaf }, record(leaf)] };
    const before = structuredClone(schema);
    expect(toCodexStrictSchema(schema)).toStrictEqual({ $defs: { leaf: converted }, anyOf: [{ type: 'array', items: converted }, entries(converted)] });
    expect(schema).toStrictEqual(before);
  });
  it('TEST-CXS-6 leaves the element proposal schema equal', () => {
    expect(toCodexStrictSchema(schemas[0]!)).toStrictEqual(schemas[0]);
  });
  it.each(schemas.slice(1))('TEST-CXS-7 satisfies every strict rule for a generation schema', schema => {
    const result = nodes(toCodexStrictSchema(schema));
    for (const node of result) {
      expect(node).not.toHaveProperty('oneOf');
      expect(node).not.toHaveProperty('propertyNames');
      if (typeof node.pattern === 'string') expect(node.pattern).not.toMatch(/\(\?[=!]|\(\?<[=!]/);
      if (node.type === 'object') {
        expect(node.additionalProperties).toBe(false);
        expect(node.required).toStrictEqual(Object.keys(node.properties as object));
      }
    }
    expect(result.filter(node => node.type === 'object' && Object.hasOwn((node.properties ?? {}) as object, 'entries'))).toHaveLength(2);
  });
  const unsupported: Schema[] = [
    {}, { type: ['string', 'null'] },
    ...['patternProperties', 'allOf', 'not', 'if', 'prefixItems'].map(key => ({ [key]: key === 'allOf' || key === 'prefixItems' ? [string] : string })),
    { type: 'object', properties: {}, additionalProperties: string },
    { type: 'object', additionalProperties: true }, { type: 'object' },
    ...[{ type: 'null' }, { const: null }, { enum: [null, 'x'] }, { anyOf: [string, { type: 'null' }] }, { oneOf: [string, { type: 'null' }] }, { description: 'x' }].map(child => closed({ x: child })),
    { ...closed({ x: { $ref: '#/$defs/n' } }), $defs: { n: { type: 'null' } } },
  ];
  it.each(unsupported)('TEST-CXS-8 rejects unsupported schema %j', schema => {
    const before = structuredClone(schema);
    try {
      expect(() => toCodexStrictSchema(schema)).toThrow(Error);
    } finally {
      expect(schema).toStrictEqual(before);
    }
  });
  it.each([
    { $defs: { bad: {} }, type: 'string' },
    { type: 'array', items: { type: ['number', 'null'] } },
    { anyOf: [string, { allOf: [string] }] },
    record({ not: string }),
    closed({ x: { type: 'object', additionalProperties: true } }, ['x']),
  ])('TEST-CXS-8 rejects unsupported constructs at every recursive position %j', schema => {
    const before = structuredClone(schema);
    try {
      expect(() => toCodexStrictSchema(schema)).toThrow(Error);
    } finally {
      expect(schema).toStrictEqual(before);
    }
  });
  it.each([closed({ x: { type: 'string', enum: [null, 'x'] } }), closed({ x: record({ type: 'null' }) })])('TEST-CXS-8 checks null semantically at the field itself %j', schema => {
    const before = structuredClone(schema);
    try {
      expect(() => toCodexStrictSchema(schema)).not.toThrow();
    } finally {
      expect(schema).toStrictEqual(before);
    }
  });
  const referenceDefinitions = { box: closed({ map: string }, ['map']), 'a/b': string };
  const rejectedNodes: { name: string; node: Schema }[] = [
    { name: 'non-string reference', node: { $ref: 42 } },
    { name: 'root reference', node: { $ref: '#' } },
    { name: 'definition descendant reference', node: { $ref: '#/$defs/box/properties/map' } },
    { name: 'external reference', node: { $ref: 'other.json#/$defs/box' } },
    { name: 'missing root definition', node: { $ref: '#/$defs/missing' } },
    { name: 'tilde-encoded reference', node: { $ref: '#/$defs/a~1b' } },
    { name: 'percent-encoded reference', node: { $ref: '#/$defs/%62ox' } },
    { name: 'nested-only definition reference', node: { $defs: { nested: string }, $ref: '#/$defs/nested' } },
    { name: 'oneOf then anyOf', node: { oneOf: [string], anyOf: [string] } },
    { name: 'anyOf then oneOf', node: { anyOf: [string], oneOf: [string] } },
  ];
  const schemaPositions: { position: string; wrap: (node: Schema) => Schema }[] = [
    { position: 'root', wrap: node => node },
    { position: 'properties', wrap: node => closed({ value: node }, ['value']) },
    { position: 'items', wrap: node => ({ type: 'array', items: node }) },
    { position: 'anyOf branch', wrap: node => ({ anyOf: [string, node] }) },
    { position: 'oneOf branch', wrap: node => ({ oneOf: [string, node] }) },
    { position: 'additionalProperties', wrap: node => record(node) },
    { position: '$defs definition', wrap: node => ({ type: 'string', $defs: { target: node } }) },
  ];
  // At root, the node's own $defs becomes the root $defs, making its reference valid.
  it.each(rejectedNodes.flatMap(({ name, node }) => schemaPositions.filter(({ position }) => name !== 'nested-only definition reference' || position !== 'root').map(({ position, wrap }) => {
    const wrapped = wrap(structuredClone(node));
    return { name, position, schema: { ...wrapped, $defs: { ...referenceDefinitions, ...wrapped.$defs as Schema } } };
  })))('TEST-CXS-8 rejects $name at $position without mutating input', ({ schema }) => {
    const before = structuredClone(schema);
    try {
      expect(() => toCodexStrictSchema(schema)).toThrow(Error);
    } finally {
      expect(schema).toStrictEqual(before);
    }
  });
  it.each([
    { name: 'root definition reference', schema: { $defs: { box: string }, $ref: '#/$defs/box' } },
    { name: 'reference with a sibling description', schema: { $defs: { box: string }, $ref: '#/$defs/box', description: 'Box' } },
    { name: 'oneOf alone', schema: { oneOf: [string] } },
    { name: 'anyOf alone', schema: { anyOf: [string] } },
    { name: 'unions on separate nodes', schema: { oneOf: [{ anyOf: [string] }] } },
    { name: 'union and reference property names', schema: closed({ oneOf: string, anyOf: string, $ref: string }, ['oneOf', 'anyOf', '$ref']) },
    { name: 'schema-like const data', schema: { const: { $ref: '#', oneOf: [], anyOf: [] } } },
    { name: 'schema-like enum data', schema: { enum: [{ $ref: '#', oneOf: [], anyOf: [] }] } },
    { name: 'recursive root definition', schema: { $defs: { box: { anyOf: [string, { type: 'array', items: { $ref: '#/$defs/box' } }] } }, $ref: '#/$defs/box' } },
    { name: 'nested definitions without invalid references', schema: { type: 'array', items: { type: 'string', $defs: { nested: string } } } },
  ])('TEST-CXS-8 accepts control $name without mutating input', ({ schema }) => {
    const before = structuredClone(schema);
    try {
      expect(() => toCodexStrictSchema(schema)).not.toThrow();
    } finally {
      expect(schema).toStrictEqual(before);
    }
  });
  it.each(schemas)('TEST-CXS-9 supports every current response schema', schema => {
    expect(() => toCodexStrictSchema(schema)).not.toThrow();
  });
  it('TEST-CXS-10 removes only omission sentinels and mutates neither input', () => {
    const schema = closed({ omitted: string, present: string, map: record({ type: 'null' }), list: { type: 'array', items: { type: 'null' } } }, ['map', 'list']);
    const value = { omitted: null, present: 'kept', map: { entries: [{ key: 'a', value: null }] }, list: [null] };
    const before = structuredClone({ schema, value });
    expect(restoreCodexStrictValue(schema, value)).toStrictEqual({ present: 'kept', map: { a: null }, list: [null] });
    expect({ schema, value }).toStrictEqual(before);
  });
  const jsonCases: [unknown, unknown][] = [
    [{}, { entries: [] }], [[], []], [{ a: {} }, { entries: [{ key: 'a', value: { entries: [] } }] }],
    [[[]], [[]]], [[{ key: 'k', value: 1 }], [{ entries: [{ key: 'key', value: 'k' }, { key: 'value', value: 1 }] }]],
    [{ entries: [] }, { entries: [{ key: 'entries', value: [] }] }],
    [{ key: 1, value: 2 }, { entries: [{ key: 'key', value: 1 }, { key: 'value', value: 2 }] }],
  ];
  it.each(jsonCases)('TEST-CXS-11 restores literal JsonValue %j', (common, wire) => {
    const generated = schemas[2]!;
    const properties = generated.properties as Record<string, Schema>;
    const schema = { $defs: generated.$defs, ...properties.ambiguities!.items as Schema };
    expect(encodeCodexStrictValue(schema, common)).toStrictEqual(wire);
    expect(restoreCodexStrictValue(schema, wire)).toStrictEqual(common);
  });
  it('TEST-CXS-11 preserves an own __proto__ key and resolves references from a union branch', () => {
    const schema = { $defs: { map: record({ type: 'number' }) }, anyOf: [{ $ref: '#/$defs/map' }, string] };
    const wire = { entries: [{ key: '__proto__', value: 1 }] };
    const result = restoreCodexStrictValue(schema, wire);
    expect(result).toStrictEqual(JSON.parse('{"__proto__":1}'));
    expect(Object.hasOwn(result as object, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  });
  it('TEST-CXS-13 accepts equal matching restorations', () => {
    expect(restoreCodexStrictValue({ anyOf: [{ type: 'string', minLength: 1 }, { type: 'string', maxLength: 5 }] }, 'abc')).toBe('abc');
  });
  it('TEST-CXS-13 rejects differing matching restorations at the union root', () => {
    const schema = { anyOf: [closed({ x: string }), closed({ x: nullable(string) }, ['x'])] };
    let error: unknown;
    try { restoreCodexStrictValue(schema, { x: null }); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(CodexStrictRestoreError);
    expect(error).toMatchObject({ path: [] });
  });
  it('TEST-CXS-25 preserves every unrelated keyword literally', () => {
    const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema', $defs: { text: { type: 'string', minLength: 1, maxLength: 5, pattern: '^x$', description: 'Text' } }, type: 'array', minItems: 1, maxItems: 3, items: { anyOf: [{ $ref: '#/$defs/text' }, { type: 'number', minimum: 0, maximum: 9, exclusiveMinimum: -1, const: 1, enum: [1, 2] }] }, description: 'Values' };
    expect(toCodexStrictSchema(schema)).toStrictEqual({ $schema: 'https://json-schema.org/draft/2020-12/schema', $defs: { text: { type: 'string', minLength: 1, maxLength: 5, pattern: '^x$', description: 'Text' } }, type: 'array', minItems: 1, maxItems: 3, items: { anyOf: [{ $ref: '#/$defs/text' }, { type: 'number', minimum: 0, maximum: 9, exclusiveMinimum: -1, const: 1, enum: [1, 2] }] }, description: 'Values' });
    for (const common of schemas.slice(1)) {
      const before = nodes(common);
      const after = nodes(toCodexStrictSchema(common));
      for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'const', 'enum', '$ref', '$schema', 'description', 'pattern']) {
        const count = before.filter(node => Object.hasOwn(node, key)).length;
        expect(after.filter(node => Object.hasOwn(node, key))).toHaveLength(key === 'pattern' ? count - 25 : count);
      }
    }
  });
});
