import { describe, expect, expectTypeOf, it } from 'vitest';
import { StorageStateInvalidError, type StorageStateInvalidReason } from '#core/errors/storage-state-invalid-error.js';

const MESSAGES = [
  ['missing', 'Saved browser state for target "member" was not found.'],
  ['unreadable', 'Saved browser state for target "member" could not be read.'],
  ['invalid-json', 'Saved browser state for target "member" is not valid JSON.'],
  ['invalid-shape', 'Saved browser state for target "member" has an invalid format.'],
  ['unsupported-content', 'Saved browser state for target "member" contains unsupported data.'],
  ['apply-failed', 'Saved browser state for target "member" could not be applied to the browser.'],
] as const;

describe('StorageStateInvalidError', () => {
  it.each(MESSAGES)('uses the fixed message for %s', (reason, message) => {
    expect(new StorageStateInvalidError('member', reason).message).toBe(message);
  });

  it.each(MESSAGES)('exposes only safe details and no cause for %s', (reason) => {
    const error = new StorageStateInvalidError('member', reason);
    expect(error).toBeInstanceOf(Error);
    expect(error.kind).toBe('storage-state-invalid');
    expect(error.details).toStrictEqual({ target: 'member', reason });
    expect(error.cause).toBeUndefined();
    expect(Object.hasOwn(error, 'cause')).toBe(false);
  });

  it.each(MESSAGES)('has usage exit status 2 for %s', (reason) => {
    expect(new StorageStateInvalidError('member', reason)).toHaveProperty('exitCode', 2);
  });

  it('substitutes the failing target name', () => {
    expect(new StorageStateInvalidError('admin', 'missing').message).toBe('Saved browser state for target "admin" was not found.');
  });

  it('exposes exactly the six reason literals', () => {
    expectTypeOf<StorageStateInvalidReason>().toEqualTypeOf<'missing' | 'unreadable' | 'invalid-json' | 'invalid-shape' | 'unsupported-content' | 'apply-failed'>();
  });
});
