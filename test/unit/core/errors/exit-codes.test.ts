import { describe, expect, it } from 'vitest';
import { ERROR_EXIT_CODES, type ErrorExitCode } from '../../../../src/core/errors/exit-codes.js';
import type { ErrorKind } from '../../../../src/core/errors/types.js';

const ALL_ERROR_KINDS = [
  'storage-state-invalid',
  'assertion-failed',
  'case-aborted',
  'config-invalid',
  'executor-unsupported',
  'prompt-ambiguous',
  'secret-unresolved',
  'target-unresolved',
  'prompt-path-invalid',
  'secret-literal-rejected',
  'secret-consent-required',
  'secret-env-var-collision',
  'secret-syntax-rejected',
  'missing-plan',
  'stale-ir',
  'integrity-violation',
  'grounding-unresolved',
  'browser-launch-failed',
  'port-unavailable',
  'ai-executor-unavailable',
  'agentic-step-failed',
  'ai-response-invalid',
  'fs-io-error',
  'unexpected-crash',
  'interrupted',
  'no-tests-found',
] as const;

function assertNever(value: never): never {
  throw new Error(`Unexpected error kind: ${value}`);
}

/**
 * Deliberately independent from the production table so a future weakening of
 * its `satisfies` clause cannot also weaken this exhaustiveness check.
 */
function exitCodeFor(kind: ErrorKind | 'interrupted' | 'storage-state-invalid'): ErrorExitCode {
  switch (kind) {
    case 'assertion-failed':
      return 1;
    case 'config-invalid':
    case 'storage-state-invalid':
    case 'executor-unsupported':
    case 'prompt-ambiguous':
    case 'secret-unresolved':
    case 'target-unresolved':
    case 'prompt-path-invalid':
    case 'secret-literal-rejected':
    case 'secret-consent-required':
    case 'secret-env-var-collision':
    case 'secret-syntax-rejected':
      return 2;
    case 'case-aborted':
    case 'browser-launch-failed':
    case 'port-unavailable':
    case 'ai-executor-unavailable':
    case 'agentic-step-failed':
    case 'ai-response-invalid':
    case 'fs-io-error':
    case 'unexpected-crash':
    case 'interrupted':
      return 3;
    case 'missing-plan':
    case 'stale-ir':
    case 'integrity-violation':
    case 'grounding-unresolved':
      return 4;
    case 'no-tests-found':
      return 5;
    default:
      return assertNever(kind);
  }
}

describe('ERROR_EXIT_CODES', () => {
  it('issue 754 assigns saved-state failures usage exit 2', () => {
    expect((ERROR_EXIT_CODES as Record<string, number>)['storage-state-invalid']).toBe(2);
  });
  it('matches the independently authored exhaustive exit-code switch for every error kind', () => {
    for (const kind of ALL_ERROR_KINDS) {
      expect((ERROR_EXIT_CODES as Record<string, ErrorExitCode>)[kind]).toBe(exitCodeFor(kind));
    }

    expect(new Set(ALL_ERROR_KINDS)).toStrictEqual(new Set(Object.keys(ERROR_EXIT_CODES)));
  });

  it('contains only non-success exit statuses in the documented range', () => {
    for (const value of Object.values(ERROR_EXIT_CODES)) {
      expect([1, 2, 3, 4, 5]).toContain(value);
    }
  });

  it('assigns grounding-unresolved the fail-closed usage exit status', () => {
    expect(ERROR_EXIT_CODES['grounding-unresolved']).toBe(4);
  });
});
