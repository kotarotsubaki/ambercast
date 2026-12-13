/**
 * Keeps Codex's strict transport representation inside the adapter so the
 * common response schema remains authoritative and plan fingerprints stay
 * independent of provider restrictions. Restoration does not establish trust:
 * the adapter must validate both the wire value and the restored common value.
 */

import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule, { type FormatsPlugin } from 'ajv-formats';

// Node ESM resolves this default export to a callable, while the package's
// CommonJS metadata makes TypeScript's NodeNext resolver expose its namespace.
const addFormats = addFormatsModule as unknown as FormatsPlugin;

/**
 * Identifies the first wire location whose restoration would lose information.
 *
 * @remarks
 * Duplicate record keys and disagreeing union restorations cannot be resolved
 * safely by choosing one value. Duplicate keys report the containing entries
 * array's path without an entry index or key suffix; disagreeing branch
 * restorations report the union value's path. Both use wire coordinates.
 * The path is internal, unredacted evidence; the
 * adapter must redact it against the wire root before constructing a response
 * validation error, retaining the original provider text in that error.
 */
export class CodexStrictRestoreError extends Error {
  constructor(readonly path: readonly (string | number)[]) {
    super('Codex response could not be restored to the common shape.');
  }
}

type Schema = Record<string, unknown>;
type SchemaNode = Schema | boolean;
type Path = readonly (string | number)[];

function isSchemaObject(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => jsonValuesEqual(value, right[index]));
  }
  if (!isSchemaObject(left) || !isSchemaObject(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && jsonValuesEqual(left[key], right[key]));
}

/** Root definitions keep partial-schema checks consistent with whole-response validation. */
function createSchemaChecker() {
  const ajv = new Ajv2020({ allErrors: true });
  addFormats(ajv);
  return (node: SchemaNode, defs: unknown) => ajv.compile(
    typeof node === 'boolean' ? node : { ...node, ...(defs === undefined ? {} : { $defs: defs }) },
  );
}

/**
 * Derives a Codex strict-output schema without mutating the common schema.
 *
 * @param schema - The common response schema, including its root definitions.
 * @returns A transport schema; it may be deeply equal to the input.
 * @throws {Error} When the schema cannot be represented by the supported rules
 * without making restoration ambiguous.
 * @remarks
 * Recursion follows schema positions, including definitions, rather than
 * arbitrary object keys. Optional fields use null as an omission sentinel,
 * while entries arrays carry record keys through the closed-object protocol.
 * Lookaround patterns and record-name restrictions are left to
 * common-schema validation after restoration; other keywords are preserved.
 * An optional field that already accepts null cannot use that sentinel. This
 * is determined by validating null against the original field with root $defs
 * available, using Ajv2020, allErrors and registered formats, rather than by
 * searching its syntax for null. Unsupported constructs fail before any
 * provider call instead of silently weakening the transport contract.
 * The supported boundary excludes empty schema objects, array-valued type,
 * patternProperties, allOf, not, if and prefixItems, as well as open objects
 * and objects combining declared properties with a schema-valued catch-all.
 * References outside named root definitions are unsupported because restoration
 * and the transport form cannot follow them. A node combining oneOf and anyOf
 * is also unsupported because both would collide in the transport union.
 */
export function toCodexStrictSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const compile = createSchemaChecker();
  const definitions = schema.$defs;

  function convert(node: SchemaNode): SchemaNode {
    if (typeof node === 'boolean') return node;
    const properties = node.properties as Record<string, SchemaNode> | undefined;
    const required = node.required as string[] | undefined;
    const additional = node.additionalProperties;
    const object = node.type === 'object' || properties !== undefined;
    if (Object.hasOwn(node, '$ref')) {
      const reference = node.$ref;
      const match = typeof reference === 'string' ? /^#\/\$defs\/([^/~%]+)$/.exec(reference) : null;
      if (match === null || match[0] !== reference || !isSchemaObject(definitions)
        || !Object.hasOwn(definitions, match[1]!)) {
        throw new Error('Unsupported Codex response schema.');
      }
    }
    if (
      Object.keys(node).length === 0 || Array.isArray(node.type)
      || (Object.hasOwn(node, 'oneOf') && Object.hasOwn(node, 'anyOf'))
      || ['patternProperties', 'allOf', 'not', 'if', 'prefixItems'].some((key) => Object.hasOwn(node, key))
      || (properties !== undefined && isSchemaObject(additional))
      || (object && (additional === true || additional === undefined))
    ) {
      throw new Error('Unsupported Codex response schema.');
    }

    const result: Schema = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === 'properties') {
        result.properties = Object.fromEntries(Object.entries(properties!).map(([name, field]) => {
          const converted = convert(field);
          if (required?.includes(name)) return [name, converted];
          if (compile(field, schema.$defs)(null)) {
            throw new Error('Optional Codex response fields cannot accept null.');
          }
          return [name, { anyOf: [converted, { type: 'null' }] }];
        }));
      } else if (key === '$defs') {
        result[key] = Object.fromEntries(Object.entries(value as Record<string, SchemaNode>)
          .map(([name, definition]) => [name, convert(definition)]));
      } else if (key === 'items' || (key === 'additionalProperties' && isSchemaObject(value))) {
        result[key] = convert(value as SchemaNode);
      } else if (key === 'anyOf' || key === 'oneOf') {
        const branches = value as SchemaNode[];
        result[key === 'oneOf' ? 'anyOf' : key] = branches.map(convert);
      } else if (key !== 'pattern' || typeof value !== 'string'
        || !['(?=', '(?!', '(?<=', '(?<!'].some((lookaround) => value.includes(lookaround))) {
        result[key] = value;
      }
    }

    if (properties !== undefined) result.required = Object.keys(properties);
    if (properties === undefined && isSchemaObject(additional)) {
      delete result.propertyNames;
      result.type = 'object';
      result.properties = {
        entries: {
          type: 'array',
          items: {
            type: 'object',
            properties: { key: { type: 'string' }, value: result.additionalProperties },
            required: ['key', 'value'],
            additionalProperties: false,
          },
        },
      };
      result.required = ['entries'];
      result.additionalProperties = false;
    }
    return result;
  }

  return convert(schema) as Schema;
}

/**
 * Restores a validated Codex wire value to the common response representation.
 *
 * @param schema - The original common schema with root definitions in scope.
 * @param value - A value already checked against the derived transport schema.
 * @returns The common value, which still requires common-schema validation.
 * @throws {CodexStrictRestoreError} When duplicate record keys or differing
 * matching-branch results would make restoration lose information.
 * @remarks
 * The common schema distinguishes omission sentinels from meaningful nulls and
 * record wrappers from ordinary arrays or objects. Only nulls introduced for
 * optional fields disappear; record values and array elements retain null.
 * References resolve through root $defs. Matching transport union branches
 * are checked with Ajv2020, allErrors and formats, with converted root $defs
 * available; their restored results must all be deeply equal.
 * Traversal is depth first in common properties order, array index order and
 * entry order, reporting only the first failure. Duplicate keys report the
 * containing entries array's path without an entry index or key suffix;
 * disagreeing branch restorations report the union value's path. Both use
 * wire coordinates before the adapter redacts them. Record
 * reconstruction preserves arbitrary keys, including an own __proto__ key,
 * without assigning through a prototype setter. Neither input is mutated.
 */
export function restoreCodexStrictValue(
  schema: Record<string, unknown>,
  value: unknown,
): unknown {
  const wireSchema = toCodexStrictSchema(schema);
  const compile = createSchemaChecker();
  const validators = new Map<SchemaNode, ReturnType<typeof compile>>();
  const definitions = schema.$defs as Record<string, SchemaNode>;

  function matches(branch: SchemaNode, candidate: unknown): boolean {
    let validator = validators.get(branch);
    if (validator === undefined) {
      const wireBranch = typeof branch === 'boolean' ? branch
        : toCodexStrictSchema({ ...branch, ...(schema.$defs === undefined ? {} : { $defs: schema.$defs }) });
      validator = compile(wireBranch, wireSchema.$defs);
      validators.set(branch, validator);
    }
    return validator(candidate);
  }

  function restore(node: SchemaNode, current: unknown, path: Path): unknown {
    if (typeof node === 'boolean') return current;
    if (typeof node.$ref === 'string') {
      const name = node.$ref.slice('#/$defs/'.length);
      return restore(definitions[name]!, current, path);
    }
    const branches = (node.anyOf ?? node.oneOf) as SchemaNode[] | undefined;
    if (branches !== undefined) {
      const results = branches.filter((branch) => matches(branch, current))
        .map((branch) => restore(branch, current, path));
      if (results.length === 0 || results.some((result) => !jsonValuesEqual(result, results[0]))) {
        throw new CodexStrictRestoreError(path);
      }
      return results[0];
    }
    if (Array.isArray(current) && node.items !== undefined) {
      return current.map((item, index) => restore(node.items as SchemaNode, item, [...path, index]));
    }
    if (isSchemaObject(current)) {
      const properties = node.properties as Record<string, SchemaNode> | undefined;
      const required = node.required as string[] | undefined;
      if (properties !== undefined) {
        return Object.fromEntries(Object.entries(properties)
          .filter(([name]) => Object.hasOwn(current, name)
            && (current[name] !== null || required?.includes(name)))
          .map(([name, field]) => [name, restore(field, current[name], [...path, name])]));
      }
      if (isSchemaObject(node.additionalProperties)) {
        const entries = current.entries as { key: string; value: unknown }[];
        const keys = new Set<string>();
        const restored: [string, unknown][] = [];
        for (const [index, entry] of entries.entries()) {
          if (keys.has(entry.key)) throw new CodexStrictRestoreError([...path, 'entries']);
          keys.add(entry.key);
          restored.push([entry.key, restore(node.additionalProperties, entry.value, [...path, 'entries', index, 'value'])]);
        }
        return Object.fromEntries(restored);
      }
    }
    return current;
  }

  return restore(schema, value, []);
}
