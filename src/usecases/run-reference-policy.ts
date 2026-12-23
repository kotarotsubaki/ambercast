/**
 * Generation and heal Stage 2 share this policy for accepting candidate plans.
 * Keeping it outside the plan schema preserves how check, run, and heal
 * classify existing plans. Report violations so the caller can reject the
 * candidate without rewriting it. An unprefixed name could be literal text
 * or refer to a different variable, and guessing could make a wrong test pass.
 */
import type { Step, StepId } from '#core/ir/schema.js';
import { locateReferenceTokens, runReferenceField } from '#core/ir/run-ref.js';
import { detectSecretLiteral } from './generator-secret-policy.js';

/**
 * `url-unreplaced` marks an opening brace pair outside run tokens in a URL,
 * even if it never closes. `malformed` marks a malformed run token or a
 * dotted name, since a reference must name one variable. `not-captured`
 * marks a well-formed name with no earlier capture. `ambiguous` marks a
 * bare token outside navigation whose name matches a capture anywhere.
 */
export type RunReferenceIssueReason = 'url-unreplaced' | 'malformed' | 'not-captured' | 'ambiguous';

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
 * Collects all capture names first, then walks steps in order to track which
 * names were captured before each field. Captures are shared across targets.
 *
 * In a navigate URL, check every opening brace pair, including overlapping
 * pairs, for a pair sharing no character with any run token. Unreplaced
 * braces in an address are likely a mistake, and literal braces can be
 * percent-encoded. Elsewhere, reject a bare token only if its name matches
 * a capture anywhere in the plan, with case preserved in the comparison.
 * Text such as `{{name}}` can be legitimate on a page about templates.
 *
 * Report issues in step order with a zero-based field path and step ID.
 * Within a field, emit at most one `url-unreplaced` issue first, then emit
 * one issue per violating token in source order, including repeats. Decide
 * malformed syntax before checking whether the name was captured earlier.
 */
export function validateRunReferences(steps: readonly Step[]): readonly RunReferenceIssue[] {
  const captured = new Set(steps.flatMap((step) => step.kind === 'capture' ? [step.variable] : []));
  const earlier = new Set<string>();
  const issues: RunReferenceIssue[] = [];

  steps.forEach((step, index) => {
    const field = runReferenceField(step);
    if (field !== undefined) {
      const report = (reason: RunReferenceIssueReason, raw?: string): void => {
        issues.push({
          reason,
          path: ['steps', index, field.name],
          stepId: step.id,
          ...(raw !== undefined && disclosable(raw) ? { token: raw } : {}),
        });
      };

      const tokens = locateReferenceTokens(field.value);
      if (field.name === 'url' && hasUnreplacedBraces(field.value, tokens)) {
        report('url-unreplaced', tokens.find(({ form }) => form === 'bare')?.raw);
      }

      for (const { form, raw, name, malformed } of tokens) {
        if (form === 'run') {
          if (malformed || name === undefined || name.includes('.')) {
            report('malformed', raw);
          } else if (!earlier.has(name)) {
            report('not-captured', raw);
          }
        } else if (field.name !== 'url' && name !== undefined && captured.has(name)) {
          report('ambiguous', raw);
        }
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
