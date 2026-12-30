import type { Step } from './schema.js';

/**
 * One run-reference token found in a text-bearing plan field.
 *
 * `raw` always preserves the source token, including malformed syntax, so
 * validation and obligation comparison cannot silently discard a reference.
 * `name` is present only for a recognized token; `malformed` lets consumers
 * retain the original spelling while applying their own failure policy.
 */
export interface RunReferenceToken {
  readonly raw: string;
  readonly name: string | undefined;
  readonly malformed: boolean;
}

/**
 * `url-unreplaced` marks an opening brace pair outside run tokens in navigate's `url`,
 * even if it never closes. `malformed` marks a malformed run token or a
 * dotted name, since a reference must name one variable. `not-captured`
 * marks a well-formed name absent from the caller's captured set. `ambiguous`
 * marks a bare token matching the caller's ambiguity set in other fields,
 * including a url-matches assertion's `pattern`.
 *
 * @remarks Core owns these verdicts so core errors, adapters, and use cases
 * can share them.
 */
export type RunReferenceIssueReason = 'url-unreplaced' | 'malformed' | 'not-captured' | 'ambiguous';

/**
 * Finds run-reference tokens for candidate validation, obligation comparison, and stored-trace validation before replay.
 *
 * @param value - One text-bearing step field to scan.
 * @returns Tokens in source order, including malformed tokens as raw values.
 * @remarks
 * A single pure matcher prevents core obligation fingerprints and usecase
 * validation from drifting into incompatible interpretations. It recognizes
 * rather than rejects malformed syntax because callers need to preserve it as
 * an obligation or classify it at their own validation boundary. Replay keeps
 * malformed tokens visible so it can reject them as integrity violations.
 */
export function matchRunReferenceTokens(value: string): readonly RunReferenceToken[] {
  return locateReferenceTokens(value).filter(({ form }) => form === 'run').map(({ raw, name, malformed }) => ({ raw, name, malformed }));
}

/**
 * Extracts every run reference used by the text-bearing fields of a step.
 *
 * @param step - The plan step whose supported text fields are inspected.
 * @returns Raw reference tokens in encounter order, without deduplication.
 * @remarks
 * The extractor covers navigation URLs, fill values, text assertion
 * values, URL-match patterns, and AI instructions. Order and repetition are
 * obligations: a candidate that uses an output twice, or in a different
 * citation sequence, is not interchangeable with one that uses it once.
 * Malformed tokens remain in the result so they cannot be laundered away.
 * Field selection comes from `runReferenceField`.
 */
export function extractStepRunRefs(step: Step): readonly string[] {
  const field = runReferenceField(step);
  return field === undefined ? [] : matchRunReferenceTokens(field.value).map(({ raw }) => raw);
}

/**
 * A token with half-open offsets into the original field, from inclusive start
 * to exclusive end.
 *
 * @internal
 */
export interface LocatedReferenceToken {
  readonly form: 'run' | 'bare';
  readonly raw: string;
  readonly name: string | undefined;
  readonly malformed: boolean;
  readonly start: number;
  readonly end: number;
}

/**
 * Returns the name and value of the step's sole reference-bearing field, or
 * undefined for a step without one.
 *
 * @remarks
 * Candidate validation and obligation extraction share this selection so they
 * cover the same fields and validation can identify the field in diagnostics.
 */
export function runReferenceField(step: Step): { readonly name: 'url' | 'value' | 'text' | 'pattern' | 'instruction'; readonly value: string } | undefined {
  if (step.kind === 'action' && step.action === 'navigate') return { name: 'url', value: step.url };
  if (step.kind === 'action' && step.action === 'fill') return { name: 'value', value: step.value };
  if (step.kind === 'assert' && (step.check === 'text-visible' || step.check === 'text-equals')) return { name: 'text', value: step.text };
  if (step.kind === 'assert' && step.check === 'url-matches') return { name: 'pattern', value: step.pattern };
  if (step.kind === 'ai') return { name: 'instruction', value: step.instruction };
  return undefined;
}

/**
 * Finds bare references in source order, preserving their spelling and name.
 *
 * A bare token has double braces, optional whitespace, an optional `run.`
 * prefix, and a name of ASCII letters, digits, or underscores. Examples are
 * `{{x}}`, `{{ x }}`, `{{ run.x }}`, and the inner `{{x}}` of `{{{x}}}`.
 * The immediate prefix in `{{run.x }}` makes it a run token.
 *
 * @remarks
 * Drop a match if it shares any character with a run token. Match against the
 * original field because deleting or blanking run tokens can join separate
 * braces into a token the author never wrote.
 */
export function matchBareReferenceTokens(value: string): readonly { readonly raw: string; readonly name: string }[] {
  return locateReferenceTokens(value).flatMap(({ form, raw, name }) => {
    if (form === 'bare' && name !== undefined) return [{ raw, name }];
    return [];
  });
}

/**
 * Returns run and bare tokens in source order with half-open offsets.
 *
 * The policy needs positions to check brace overlap and order mixed issues.
 * The public matchers expose token content alone so their callers need not
 * depend on scanner coordinates. Scan the field and sweep ordered ranges with
 * forward-only cursors to keep the cost linear even on adversarial input.
 * This function owns recognition of both forms. The two public matchers
 * project its results, so candidate validation, obligation comparison, and
 * stored-trace validation before replay interpret malformed run syntax the same
 * way. Replay needs malformed tokens to reject them as integrity violations.
 *
 * @internal
 */
export function locateReferenceTokens(value: string): readonly LocatedReferenceToken[] {
  const runs = [...value.matchAll(/\{\{run\.(?:[\s\S]*?\}\}|[\s\S]*$)/g)].map((match): LocatedReferenceToken => {
    const raw = match[0];
    const closed = raw.endsWith('}}');
    const name = closed ? raw.slice('{{run.'.length, -'}}'.length) : raw.slice('{{run.'.length);
    const valid = closed && /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/.test(name);
    return { form: 'run', raw, name: valid ? name : undefined, malformed: !valid, start: match.index, end: match.index + raw.length };
  });
  const tokens: LocatedReferenceToken[] = [];
  let next = 0;
  for (const match of value.matchAll(/\{\{(?!run\.)\s*(?:run\.)?([A-Za-z0-9_]+)\s*\}\}/g)) {
    const start = match.index;
    const end = start + match[0].length;
    while (next < runs.length && runs[next]!.end <= start) tokens.push(runs[next++]!);
    if (next < runs.length && runs[next]!.start < end) continue;
    tokens.push({ form: 'bare', raw: match[0], name: match[1]!, malformed: false, start, end });
  }
  return [...tokens, ...runs.slice(next)];
}
