import { AmbercastError } from './types.js';

/** Reasons a saved browser state cannot safely initialize a session. */
export type StorageStateInvalidReason =
  | 'missing'
  | 'unreadable'
  | 'invalid-json'
  | 'invalid-shape'
  | 'unsupported-content'
  | 'apply-failed';


/** Fixed diagnostic templates; construction substitutes the safe target name. */
export const STORAGE_STATE_INVALID_MESSAGES = {
  missing: 'Saved browser state for target "{target}" was not found.',
  unreadable: 'Saved browser state for target "{target}" could not be read.',
  'invalid-json': 'Saved browser state for target "{target}" is not valid JSON.',
  'invalid-shape': 'Saved browser state for target "{target}" has an invalid format.',
  'unsupported-content': 'Saved browser state for target "{target}" contains unsupported data.',
  'apply-failed': 'Saved browser state for target "{target}" could not be applied to the browser.',
} as const satisfies Readonly<Record<StorageStateInvalidReason, string>>;

/**
 * Reports a saved-state failure without retaining file contents or its path.
 *
 * The error uses only the target name and a closed reason
 * to construct its message. Read, parse, validation, and browser exceptions
 * must be discarded, including their causes, because they can contain state.
 * The shared classification maps this to a usage error with exit status 2.
 */
export class StorageStateInvalidError extends AmbercastError {
  readonly kind = 'storage-state-invalid' as const;
  declare readonly details: { readonly target: string; readonly reason: StorageStateInvalidReason };

  /**
   * Creates a safe diagnostic for the target whose state was rejected.
   *
   * @param target - Configured target name, never a file path.
   * @param reason - Classification used to select a fixed message and hint.
   */
  constructor(target: string, reason: StorageStateInvalidReason) {
    const message = STORAGE_STATE_INVALID_MESSAGES[reason].replace('{target}', () => target);
    super(message, { target, reason });
  }
}
