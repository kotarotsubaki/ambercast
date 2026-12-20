import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule, { type FormatsPlugin } from 'ajv-formats';

type Schema = Record<string, unknown>;

/** Encodes fixtures from the common contract, independently of the adapter. */
export function encodeCodexStrictValue(schema: Schema, value: unknown): unknown {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  (addFormatsModule as unknown as FormatsPlugin)(ajv);
  const defs = schema.$defs;
  function matchesDiscriminants(node: Schema, input: unknown): boolean {
    const branches = (node.oneOf ?? node.anyOf) as Schema[] | undefined;
    if (branches) return branches.some(branch => matchesDiscriminants(branch, input));
    return node.type === 'object' && input !== null && typeof input === 'object' && !Array.isArray(input)
      && Object.entries((node.properties ?? {}) as Record<string, Schema>).every(([key, child]) =>
        !Object.hasOwn(child, 'const') || (input as Record<string, unknown>)[key] === child.const);
  }
  function encode(node: Schema, input: unknown): unknown {
    if (typeof node.$ref === 'string') {
      const name = node.$ref.replace('#/$defs/', '').replaceAll('~1', '/').replaceAll('~0', '~');
      return encode((defs as Record<string, Schema>)[name]!, input);
    }
    const branches = (node.oneOf ?? node.anyOf) as Schema[] | undefined;
    if (branches) {
      const branch = branches.find(candidate => ajv.compile({ ...candidate, ...(defs ? { $defs: defs } : {}) })(input))
        // Invalid fixtures still need their original branch's transport shape.
        ?? branches.find(candidate => matchesDiscriminants(candidate, input));
      if (!branch) throw new Error('Fixture does not match a common union branch.');
      return encode(branch, input);
    }
    if (Array.isArray(input) && node.items) return input.map(item => encode(node.items as Schema, item));
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
      const record = input as Record<string, unknown>;
      if (node.properties) {
        return Object.fromEntries(Object.entries(node.properties as Record<string, Schema>).map(([key, child]) =>
          [key, Object.hasOwn(record, key) ? encode(child, record[key]) : null]));
      }
      if (typeof node.additionalProperties === 'object' && node.additionalProperties !== null) {
        return { entries: Object.entries(record).map(([key, child]) => ({ key, value: encode(node.additionalProperties as Schema, child) })) };
      }
    }
    return structuredClone(input);
  }
  return encode(schema, value);
}
