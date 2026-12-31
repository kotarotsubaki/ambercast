import { escapeControlChars } from '#core/report-format/control-chars.js';

export { escapeControlChars };

/**
 * Escapes control characters in stack traces while preserving line breaks.
 *
 * Line terminators (\r\n, \r, \n) are preserved as-is; all other control
 * characters are escaped by {@link escapeControlChars}.
 */
export function escapeStackControlChars(value: string): string {
  return value.split(/(\r\n|\r|\n)/u)
    .map((part) => part === '\r\n' || part === '\r' || part === '\n' ? part : escapeControlChars(part))
    .join('');
}
