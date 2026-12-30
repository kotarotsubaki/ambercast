import { loadAll } from 'js-yaml';

/**
 * Validates YAML syntax, then extracts the site's small frontmatter field subset needed by
 * the llms artifacts. The parser follows the parity checker's CRLF-tolerant leading-block
 * convention so both build-time consumers agree about where document content begins.
 *
 * Omitted `status` defaults to `available`. The content schema keeps that field optional, but
 * generated indexes require an explicit publication state for every page; an omitted status means
 * the page is available and published.
 *
 * @param {string} markdown Complete Markdown or MDX source text.
 * @returns {{ title: string, description: string | undefined, status: 'available' | 'planned', body: string }}
 * Parsed metadata and the source after its frontmatter block, without modifying that body.
 * @throws {Error} If the leading frontmatter block or its `title` is missing, or if a supplied
 * `status` is not `available` or `planned`, or the frontmatter YAML is syntactically invalid
 * or contains more than one YAML document.
 */
export function parseFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) throw new Error('Missing leading frontmatter block');

  // Use loadAll because js-yaml 5 load rejects streams with no document (empty, blank, or
  // comment-only blocks), which must still report a missing title. Keep load's single-document constraint.
  let documents;
  try { documents = loadAll(match[1]); }
  catch { throw new Error('Malformed frontmatter YAML'); }
  if (documents.length > 1) throw new Error('Malformed frontmatter YAML');

  const valueFor = (key) => {
    const value = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(match[1])?.[1]?.trim();
    return value === undefined ? undefined : value.replace(/^(['"])(.*)\1$/, '$2');
  };
  const title = valueFor('title');
  const description = valueFor('description');
  const suppliedStatus = valueFor('status');
  const status = suppliedStatus ?? 'available';

  if (!title) throw new Error('Frontmatter title is required');
  if (status !== 'available' && status !== 'planned') throw new Error(`Invalid frontmatter status: ${status}`);

  return { title, description, status, body: markdown.slice(match[0].length) };
}
