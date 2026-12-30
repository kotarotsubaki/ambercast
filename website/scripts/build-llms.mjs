/**
 * Postbuild entry point for the llms artifact family.
 *
 * It writes the English, Japanese, and Simplified Chinese index and full-corpus artifacts, plus
 * the English planned index, after Astro produces `dist/`. Filesystem discovery and writes stay
 * here rather than in `lib/llms.mjs`, keeping the renderers pure and independently testable.
 *
 * Locale records follow `orderedPages`, which keeps the published indexes aligned with reader
 * navigation. Full-corpus bodies are assembled through `buildLlmsBody` so the renderer receives
 * Markdown and retains the information from each locale's how-it-works figure. Records are
 * assembled before any artifacts are written so a source or conversion failure happens before
 * any llms artifact of this run is written.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { orderedPages } from '../src/sidebar.mjs';
import { siteDescriptions } from '../src/data/site-descriptions.mjs';
import { parseFrontmatter } from './lib/frontmatter.mjs';
import { LLMS_OUTPUT_PATHS, buildLlmsBody, buildPageUrl, renderLlmsFullTxt, renderLlmsPlannedTxt, renderLlmsTxt } from './lib/llms.mjs';

const websiteRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const locales = ['en', 'ja', 'zh-cn'];

if (new Set(orderedPages.map(({ slug }) => slug)).size !== orderedPages.length) {
  throw new Error('orderedPages contains duplicate slugs');
}

function sourcePath(locale, slug) {
  const directory = join(websiteRoot, 'src', 'content', 'docs', locale === 'en' ? '' : locale);
  for (const extension of ['.md', '.mdx']) {
    const candidate = join(directory, `${slug}${extension}`);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Missing source for ${locale}/${slug}`);
}

function recordsFor(locale) {
  // Reuse the locale's figure data across page records to avoid repeated reads.
  // Pass it for every page so body assembly owns the decision to expand the figure.
  const howItWorksJson = JSON.parse(
    readFileSync(join(websiteRoot, 'src', 'data', 'how-it-works', `${locale}.json`), 'utf8')
  );
  return orderedPages.map((page) => {
    const sourceName = sourcePath(locale, page.slug);
    const source = readFileSync(sourceName, 'utf8');
    const parsed = parseFrontmatter(source);
    const body = buildLlmsBody({
      slug: page.slug,
      sourceName,
      body: parsed.body,
      figureJson: howItWorksJson,
    });
    return { ...page, ...parsed, body, url: buildPageUrl(locale, page.slug) };
  });
}

const records = Object.fromEntries(locales.map((locale) => [locale, recordsFor(locale)]));
const dist = join(websiteRoot, 'dist');
const write = (relativePath, content) => writeFileSync(join(dist, relativePath), content);

function outputPath(name) {
  const path = LLMS_OUTPUT_PATHS.find((candidate) => candidate === name);
  if (!path) throw new Error(`Missing llms output path: ${name}`);
  return path;
}

write(outputPath('llms.txt'), renderLlmsTxt(records.en, siteDescriptions.en));
write(outputPath('llms-full.txt'), renderLlmsFullTxt(records.en));
write(outputPath('llms-planned.txt'), renderLlmsPlannedTxt(records.en));
for (const locale of ['ja', 'zh-cn']) {
  write(outputPath(`${locale}/llms.txt`), renderLlmsTxt(records[locale], siteDescriptions[locale]));
  write(outputPath(`${locale}/llms-full.txt`), renderLlmsFullTxt(records[locale]));
}
