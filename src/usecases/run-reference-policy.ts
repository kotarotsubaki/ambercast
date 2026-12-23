/**
 * Candidate plans, live AI input, and stored traces share field verdicts.
 * Keeping candidate checks outside the plan schema preserves how check, run,
 * and heal classify existing plans. Report violations so callers can reject
 * a candidate without rewriting it. Unreplaced braces in an address suggest a
 * mistake because literal braces can be percent-encoded. Text such as
 * `{{name}}` can be legitimate on a page about templates.
 */
import type { Step, StepId, TraceAction, TraceAssert, TraceRecord } from '#core/ir/schema.js';
import type { RunReferenceIssueReason } from '#core/ir/run-ref.js';
import type { AgenticReferencePath } from '#core/errors/agentic-reference-rejection.js';
import { locateReferenceTokens, runReferenceField } from '#core/ir/run-ref.js';
import { detectSecretLiteral } from './generator-secret-policy.js';

export interface RunReferenceIssue {
  readonly reason: RunReferenceIssueReason;
  readonly path: readonly ['steps', number, 'url' | 'value' | 'text' | 'pattern' | 'instruction'];
  readonly stepId: StepId;
  /**
   * Retry feedback goes back to the provider, so omit this key for unclosed
   * tokens and arbitrary or secret-looking bodies. Preserve the original
   * spelling. For `url-unreplaced`, consider only the first bare token.
   */
  readonly token?: string;
}

/** Fixed retry guidance by reason. It preserves the value requested by the prompt so an unrelated variable cannot satisfy the retry. */
export const RUN_REFERENCE_FIXES: Readonly<Record<RunReferenceIssueReason, string>> = {
  'url-unreplaced': 'Keep the destination the prompt asks for. If it is a captured value, write {{run.<variable>}} with the variable of the earlier step that captures it. Use %7B%7B and %7D%7D only if the prompt asks for a literal address that contains double braces.',
  'malformed': 'Keep the value the prompt asks for. Write {{run.<variable>}} with exactly one variable name and no spaces.',
  'not-captured': "Keep the value the prompt asks for. Capture that value in an earlier step, then reference that step's variable. Do not substitute an unrelated variable.",
  'ambiguous': 'If this is the captured value, write {{run.<variable>}}. If the prompt asks for this literal text, keep it, give the capture step a different variable name, and update every {{run.<variable>}} that uses it.',
};

function disclosable(raw: string): boolean {
  if (!raw.endsWith('}}')) return false;
  const body = raw.slice(2, -2).trim().replace(/^run\./, '');
  return /^[A-Za-z0-9_.-]{1,64}$/.test(body) && detectSecretLiteral(body) === undefined;
}

/**
 * Uses all plan capture names for ambiguity and earlier capture names for
 * availability. Captures are shared across targets.
 *
 * Report issues in step order with a zero-based field path and step ID.
 * Field verdicts follow {@link inspectReferenceField}.
 */
export function validateRunReferences(steps: readonly Step[]): readonly RunReferenceIssue[] {
  const captured = new Set(steps.flatMap((step) => step.kind === 'capture' ? [step.variable] : []));
  const earlier = new Set<string>();
  const issues: RunReferenceIssue[] = [];

  steps.forEach((step, index) => {
    const field = runReferenceField(step);
    if (field !== undefined) {
      const results = inspectReferenceField(field.name, field.value, { captured: earlier, ambiguous: captured });
      for (const result of results) {
        issues.push({
          reason: result.reason,
          path: ['steps', index, field.name],
          stepId: step.id,
          ...(result.token === undefined ? {} : { token: result.token }),
        });
      }
    }
    if (step.kind === 'capture') earlier.add(step.variable);
  });

  return issues;
}

// Opening pairs can overlap, so advance one character and keep the token cursor moving forward.
function hasUnreplacedBraces(value: string, tokens: readonly { readonly form: 'run' | 'bare'; readonly start: number; readonly end: number }[]): boolean {
  const runs = tokens.filter(({ form }) => form === 'run');
  let next = 0;
  for (let at = value.indexOf('{{'); at !== -1; at = value.indexOf('{{', at + 1)) {
    while (next < runs.length && runs[next]!.end <= at) next += 1;
    if (next === runs.length || runs[next]!.start >= at + 2) return true;
  }
  return false;
}

/**
 * Reports at most one unreplaced opening brace pair first in navigate's `url`, then
 * violating tokens in source order, including repeats. Malformed syntax takes
 * precedence over name lookup. The captured set governs `not-captured` and
 * the ambiguity set governs case-sensitive bare-name matches in other fields.
 * Overlapping opening pairs count when they share no character with a run token.
 * Disclose only closed, safe name-like tokens in their original spelling.
 * For an unreplaced URL, only the first bare token is eligible for disclosure.
 */
export function inspectReferenceField(field: 'url' | 'value' | 'text' | 'pattern' | 'instruction', value: string, names: { readonly captured: ReadonlySet<string>; readonly ambiguous: ReadonlySet<string> }): readonly { readonly reason: RunReferenceIssueReason; readonly token?: string }[] {
  const tokens = locateReferenceTokens(value);
  const results: { readonly reason: RunReferenceIssueReason; readonly token?: string }[] = [];

  const report = (reason: RunReferenceIssueReason, raw?: string): void => {
    results.push({
      reason,
      ...(raw !== undefined && disclosable(raw) ? { token: raw } : {}),
    });
  };

  if (field === 'url' && hasUnreplacedBraces(value, tokens)) {
    report('url-unreplaced', tokens.find(({ form }) => form === 'bare')?.raw);
  }

  for (const { form, raw, name, malformed } of tokens) {
    if (form === 'run') {
      if (malformed || name === undefined || name.includes('.')) {
        report('malformed', raw);
      } else if (!names.captured.has(name)) {
        report('not-captured', raw);
      }
    } else if (field !== 'url' && name !== undefined && names.ambiguous.has(name)) {
      report('ambiguous', raw);
    }
  }

  return results;
}

/**
 * Selects the one field whose text is substituted before use. Role and
 * accessible name are excluded because they are never substituted, so braces
 * in them are always literal.
 */
export function traceReferenceField(entry: TraceAction | TraceAssert): { readonly path: AgenticReferencePath; readonly value: string } | undefined {
  if (entry.type === 'navigate') {
    return { path: ['action', 'url'], value: entry.url };
  }
  if (entry.type === 'fill') {
    return { path: ['action', 'value'], value: entry.value };
  }
  if (entry.type === 'assert') {
    if (entry.check === 'text-visible' || entry.check === 'text-equals') {
      return { path: ['check', 'text'], value: entry.text };
    }
    if (entry.check === 'url-matches') {
      return { path: ['check', 'pattern'], value: entry.pattern };
    }
  }
  return undefined;
}

/**
 * Inspects one live call. The names captured before its step serve as both name
 * sets, because a live step can only mean a value that already exists.
 * Returns undefined only when the entry has no reference field.
 */
export function inspectTraceEntryReferences(entry: TraceAction | TraceAssert, captured: ReadonlySet<string>): { readonly path: AgenticReferencePath; readonly reasons: readonly RunReferenceIssueReason[] } | undefined {
  const reference = traceReferenceField(entry);
  if (reference === undefined) {
    return undefined;
  }
  const path = reference.path;
  const value = reference.value;
  const lastPathElement = path[path.length - 1] as 'url' | 'value' | 'text' | 'pattern';
  const results = inspectReferenceField(lastPathElement, value, { captured, ambiguous: captured });
  return { path, reasons: results.map(r => r.reason) };
}

/**
 * Looks only at navigation in events, independently of captured names.
 * Stored fill and assertion text cannot distinguish confirmed literals from
 * reference mistakes.
 */
export function traceHasUnreplacedUrl(trace: TraceRecord): boolean {
  return trace.events.some(e => e.type === 'navigate' && inspectReferenceField('url', e.url, { captured: new Set(), ambiguous: new Set() }).some(r => r.reason === 'url-unreplaced'));
}
