/**
 * Pins the distributable skill to the approved public contract. The test keeps
 * its small parsers local because they validate a fixed Markdown artifact,
 * rather than introducing production parsing behavior or a YAML dependency.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CLI_MANIFEST, renderUsage } from '../../../src/core/cli/manifest.js';

const ROOT = new URL('../../../', import.meta.url);
const skillPath = new URL('../../../skills/ambercast/SKILL.md', import.meta.url);
const skillText = readFileSync(skillPath, 'utf8');

function hasExactlyOneMarkdownSource(basePath: string): boolean {
  // A route with both source formats is ambiguous even when either file exists.
  return Number(existsSync(`${basePath}.md`)) + Number(existsSync(`${basePath}.mdx`)) === 1;
}

const DESCRIPTION = 'Write and run ambercast prompt-only E2E tests for a web app. Author <name>.test.md prompts, drive generate / run / check / heal through the ambercast CLI, read the --json report and process exit code, and choose the next safe action. Use when the user asks for an E2E or browser test, mentions ambercast or a .test.md file, or wants an end-to-end check of a web app change.';
const COMPATIBILITY = 'Requires the ambercast CLI (npx --no-install ambercast), Node.js 22.14 or newer, a Chromium binary installed with playwright-core, and an authenticated claude or codex CLI for the AI calls.';
const HEADINGS = [
  '## When to use this skill',
  '## Project facts come from the project',
  '## Writing a prompt',
  '## The loop',
  '## Reading results',
  '## What to commit',
  '## Never do this',
  '## Learn more',
];
const URLS = [
  'https://kotarotsubaki.github.io/ambercast/tutorials/quick-start/',
  'https://kotarotsubaki.github.io/ambercast/how-to/write-effective-prompts/',
  'https://kotarotsubaki.github.io/ambercast/reference/cli/overview/',
  'https://kotarotsubaki.github.io/ambercast/reference/exit-codes/',
  'https://kotarotsubaki.github.io/ambercast/reference/file-layout/',
  'https://kotarotsubaki.github.io/ambercast/how-to/manage-secrets/',
  'https://kotarotsubaki.github.io/ambercast/tutorials/github-actions/',
  'https://kotarotsubaki.github.io/ambercast/reference/configuration/',
];
const REQUIRED_SECTION_TEXT = [
  ['Node.js', '22.14', 'npx --no-install playwright-core install chromium', 'claude', 'codex', 'http://localhost:3000', 'ambercast.config.json'],
  ['ambercast.config.json', 'testDir', 'tests/ambercast', 'runsDir', 'baseUrl', 'defaultTarget', '--target', 'npx --no-install ambercast generate --list --json', 'AMBERCAST_SECRET_'],
  ['.test.md', '{{secrets.', 'secrets.allow', 'SECRET_CONSENT_REQUIRED', 'AMBERCAST_SECRET_', 'action-unconfirmed', 'straight double quotes', '### Good example', '### Bad example'],
  ['npx --no-install ambercast generate', 'npx --no-install ambercast run --json', 'npx --no-install ambercast check', 'npx --no-install ambercast heal --dry-run', '--resolve', '--update-cache', 'grounding.localWriteBack', '--yes'],
  ['2 > 3 > 4 > 1 > 5 > 0', 'summary', 'results[]', 'errors[].code', 'testIgnore', 'stderr'],
  ['.ambercast.plan.json', '.ambercast.grounding.json', 'grounding.repositoryPolicy', 'runsDir', 'tests/ambercast/.runs'],
  ['ci.heal', '--resolve', '--force', '--yes', 'secret'],
  URLS,
];

/**
 * Preserves frontmatter declaration order because object equality cannot prove
 * that a publisher kept an externally specified order. The parser reads only
 * the deliberately narrow plain-scalar grammar needed by this fixed artifact.
 */
function parseFrontmatter(file: string): { pairs: Array<[string, string]>; body: string } {
  const lines = file.split('\n');
  if (lines[0] !== '---') throw new Error('frontmatter must begin with ---');

  const closingIndex = lines.indexOf('---', 1);
  if (closingIndex === -1) throw new Error('frontmatter must end with ---');

  const pairs: Array<[string, string]> = [];
  const keys = new Set<string>();
  for (const line of lines.slice(1, closingIndex)) {
    const delimiter = line.indexOf(': ');
    if (delimiter === -1) throw new Error(`invalid frontmatter line: ${line}`);

    const key = line.slice(0, delimiter).trim();
    const value = line.slice(delimiter + 2).trim();
    if (keys.has(key)) throw new Error(`duplicate frontmatter key: ${key}`);
    keys.add(key);
    pairs.push([key, value]);
  }

  return { pairs, body: lines.slice(closingIndex + 1).join('\n') };
}

/**
 * Uses one fence-aware scan for headings and section bounds so a Markdown
 * example cannot become a fictional document section.
 */
function splitSections(body: string): Array<{ heading: string; lines: string[] }> {
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let inFence = false;

  for (const line of body.split('\n')) {
    if (line.startsWith('```')) inFence = !inFence;
    if (!inFence && line.startsWith('## ')) {
      sections.push({ heading: line, lines: [line] });
    } else {
      sections.at(-1)?.lines.push(line);
    }
  }

  return sections;
}

/**
 * Rejects prefix matches such as `--json2`, while still accepting punctuation
 * after a real flag such as `--yes,`.
 */
function extractFlagTokens(text: string): string[] {
  return text.match(/(?<![\w-])--[a-z][a-z-]*(?![\w-])/g) ?? [];
}

function extractCode(body: string): string[] {
  const code: string[] = [];
  let openingFence: string | undefined;
  for (const line of body.split('\n')) {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    const marker = match?.[1];
    const suffix = match ? line.slice(match[0].length) : '';

    if (openingFence) {
      // Fence-like lines inside an example are code until a valid closer appears.
      if (marker?.startsWith(openingFence) && /^[ \t]*\r?$/.test(suffix)) openingFence = undefined;
      else code.push(line);
    } else if (marker && (marker[0] === '~' || !suffix.includes('`'))) {
      openingFence = marker;
    } else {
      for (const span of line.matchAll(/`([^`]+)`/g)) code.push(span[1]!);
    }
  }
  return code;
}

function inspectNpxInvocations(file: string) {
  const { pairs, body } = parseFrontmatter(file);
  const compatibility = pairs.find(([key]) => key === 'compatibility')?.[1] ?? '';
  const invocations = [compatibility, ...extractCode(body)].flatMap((text) =>
    [...text.matchAll(/(?<![\w-])npx(?![\w-])/g)].map(({ index }) => ({ text, index })),
  );
  return {
    count: invocations.length,
    violations: invocations.filter(({ text, index }) => !text.startsWith(' --no-install ', index + 'npx'.length))
      .map(({ text }) => text),
  };
}

function unguardedAmbercastInvocations(file: string): string[] {
  const { body } = parseFrontmatter(file);
  // Check the prefix at each invocation because a line can contain several commands.
  return extractCode(body).flatMap((text) =>
    [...text.matchAll(/(?<![\w./-])ambercast (?:init|generate|run|check|heal)(?![\w-])/g)]
      .filter(({ index }) => !/(?<![\w./-])(?:npx --no-install|pnpm exec|yarn) $/.test(text.slice(0, index)))
      .map(([command]) => command),
  );
}

interface PackageJson {
  [key: string]: unknown;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  description?: string;
  devDependencies?: Record<string, string>;
  engines?: Record<string, string>;
  files?: string[];
  name?: string;
  scripts?: Record<string, string>;
}

const PACKAGE_TOP_LEVEL_KEYS = ['name', 'version', 'description', 'keywords', 'license', 'type', 'repository', 'homepage', 'bugs', 'bin', 'exports', 'files', 'imports', 'engines', 'scripts', 'devDependencies', 'dependencies'];
const PUBLICATION_METADATA_KEYS = ['name', 'description', 'keywords', 'license', 'type', 'repository', 'homepage', 'bugs', 'bin', 'files', 'imports', 'engines'];
const CONSUMER_INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'];

function loadPackage(): PackageJson {
  return JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as PackageJson;
}

/**
 * Projects the published package's observable shape so dependency-range bumps
 * from Dependabot, maintainer script additions or removals, key order, and
 * formatting do not trip this pin when the public contract has not changed.
 * A real change to that shape should still be detected. `exports` has its own
 * allowlist test, so its value is outside this projection. A deleted
 * metadata key is caught the same way a changed value is: indexing a parsed
 * object with a missing key yields `undefined`, so the key still shows up in
 * `metadata` with a value that differs from the pinned literal rather than
 * disappearing from the comparison.
 *
 * Expects a parsed package.json-shaped object; the calling test checks the
 * shape of `scripts` separately. It leaves the input unchanged and returns
 * the same result for the same input.
 */
function publicationMetadata(pkg: PackageJson) {
  const scripts = pkg.scripts ?? {};
  return {
    topLevelKeys: Object.keys(pkg).sort(),
    metadata: Object.fromEntries(PUBLICATION_METADATA_KEYS.map((key) => [key, pkg[key]])),
    consumerInstallScripts: CONSUMER_INSTALL_SCRIPTS.filter((name) => Object.hasOwn(scripts, name)),
  };
}

describe('official ambercast skill', () => {
  it('SPEC-1 keeps the skill last in verify-pack required files', () => {
    const verifyPack = readFileSync(new URL('../../../scripts/verify-pack.mjs', import.meta.url), 'utf8');
    const literal = verifyPack.match(/const REQUIRED_FILES = \[([\s\S]*?)\];/);

    expect(literal).not.toBeNull();
    const entries = [...literal![1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(entries.at(-1)).toBe('skills/ambercast/SKILL.md');
    expect(existsSync(skillPath)).toBe(true);
  });

  it('SPEC-D requires the three public generated artifacts and excludes internal config defaults', () => {
    const verifyPack = readFileSync(new URL('../../../scripts/verify-pack.mjs', import.meta.url), 'utf8');
    const literal = verifyPack.match(/const REQUIRED_FILES = \[([\s\S]*?)\];/);

    expect(literal).not.toBeNull();
    const entries = [...literal![1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]);
    for (const requiredFile of [
      'dist/schema/report.schema.json',
      'dist/manifest/cli.json',
      'dist/manifest/capabilities.json',
    ]) {
      expect.soft(entries).toContain(requiredFile);
    }
    expect.soft(entries).not.toContain('dist/manifest/config-defaults.json');
    expect.soft(entries.at(-1)).toBe('skills/ambercast/SKILL.md');
  });

  it('SPEC-D executes verify-pack against the built tarball', () => {
    const script = new URL('../../../scripts/verify-pack.mjs', import.meta.url);
    const verifyPackSource = readFileSync(script, 'utf8');
    const literal = verifyPackSource.match(/const REQUIRED_FILES = \[([\s\S]*?)\];/);

    expect(literal).not.toBeNull();
    const requiredFiles = [...literal![1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!);
    const npmCache = mkdtempSync(join(tmpdir(), 'ambercast-verify-pack-'));

    try {
      const environment = { ...process.env, npm_config_cache: npmCache };
      const verification = spawnSync(process.execPath, [fileURLToPath(script)], {
        cwd: fileURLToPath(ROOT),
        encoding: 'utf8',
        env: environment,
      });

      expect(verification.error).toBeUndefined();
      expect(verification.status).toBe(0);
      expect(verification.stdout).toContain(`verify-pack: OK (${requiredFiles.length} required files present and correctly moded)`);

      const npmPack = spawnSync('npm', ['pack', '--dry-run', '--json'], {
        cwd: ROOT.pathname,
        encoding: 'utf8',
        env: environment,
      });

      expect(npmPack.error).toBeUndefined();
      expect(npmPack.status).toBe(0);
      const [manifest] = JSON.parse(npmPack.stdout);
      const packedPaths = new Set(manifest.files.map((entry: { path: string }) => entry.path));
      for (const artifact of [
        'dist/schema/report.schema.json',
        'dist/manifest/cli.json',
        'dist/manifest/capabilities.json',
      ]) {
        expect(packedPaths).toContain(artifact);
      }
    } finally {
      rmSync(npmCache, { recursive: true, force: true });
    }
  });

  it('SPEC-2 pins the approved package publication metadata', () => {
    const pkg = loadPackage();
    expect(typeof pkg.scripts).toBe('object');
    expect(pkg.scripts).not.toBeNull();
    expect(Array.isArray(pkg.scripts)).toBe(false);
    const { topLevelKeys, metadata, consumerInstallScripts } = publicationMetadata(pkg);
    expect(topLevelKeys).toStrictEqual([...PACKAGE_TOP_LEVEL_KEYS].sort());
    expect(metadata).toStrictEqual({
      name: 'ambercast',
      description: 'Prompt-native E2E testing: AI generates a deterministic, lockfile-like execution plan from natural-language test prompts, replayed with zero AI calls. Under active development.',
      keywords: ['e2e', 'testing', 'ai', 'prompt', 'automation', 'deterministic'],
      license: 'MIT',
      type: 'module',
      repository: { type: 'git', url: 'git+https://github.com/kotarotsubaki/ambercast.git' },
      homepage: 'https://github.com/kotarotsubaki/ambercast#readme',
      bugs: { url: 'https://github.com/kotarotsubaki/ambercast/issues' },
      bin: { ambercast: 'bin/ambercast.js' },
      files: ['bin', 'dist', 'skills'],
      imports: {
        '#core/*': './src/core/*',
        '#ports/*': './src/ports/*',
        '#adapters/*': './src/adapters/*',
        '#usecases/*': './src/usecases/*',
        '#report/*': './src/report/*',
        '#config/*': './src/config/*',
        '#runtime/*': './src/runtime/*',
      },
      engines: { node: '>=22.14' },
    });
    expect(consumerInstallScripts).toStrictEqual([]);
  });

  it.each([
    ['the version changes', (clone) => { clone.version = '999.999.999-regression-probe'; }],
    ['a devDependencies value changes', (clone) => { clone.devDependencies!.vitest = '^5.0.3'; }],
    ['a devDependencies key is deleted', (clone) => { delete clone.devDependencies!['dependency-cruiser']; }],
    ['a dependencies value changes', (clone) => { clone.dependencies!.zod = '^0.0.0-probe'; }],
    ['a dependencies key is added', (clone) => { clone.dependencies!['probe-dep'] = '1.0.0'; }],
    ['a scripts value changes', (clone) => { clone.scripts!.test = 'vitest run --probe'; }],
    ['a scripts key is added', (clone) => { clone.scripts!['probe-added'] = 'true'; }],
    ['a scripts key is deleted', (clone) => { delete clone.scripts!.lint; }],
    ['the top-level keys are reordered', (clone) => Object.fromEntries(Object.entries(clone).reverse())],
  ] satisfies Array<[string, (clone: PackageJson) => PackageJson | void]>)('SPEC-2 keeps the publication-metadata pin unchanged when only %s', (_label, mutate) => {
    const pkg = loadPackage();
    const clone = structuredClone(pkg) as PackageJson;
    const mutated = mutate(clone) ?? clone;
    expect(publicationMetadata(mutated)).toStrictEqual(publicationMetadata(pkg));
  });

  it.each([
    ['engines.node changes', (clone) => { clone.engines!.node = '>=99'; }, ['metadata']],
    ['bin gains a key', (clone) => { clone.bin = { ...clone.bin!, probe: 'bin/probe.js' }; }, ['metadata']],
    ['files gains an entry', (clone) => { clone.files = [...clone.files!, 'src']; }, ['metadata']],
    ['name is deleted', (clone) => { delete clone.name; }, ['metadata', 'topLevelKeys']],
    ['a top-level key is added', (clone) => { clone.publishConfig = {}; }, ['topLevelKeys']],
    ['devDependencies is deleted', (clone) => { delete clone.devDependencies; }, ['topLevelKeys']],
    ['scripts gains postinstall', (clone) => { clone.scripts!.postinstall = 'node probe.js'; }, ['consumerInstallScripts']],
    ['scripts gains prepare', (clone) => { clone.scripts!.prepare = 'node probe.js'; }, ['consumerInstallScripts']],
  ] satisfies Array<[string, (clone: PackageJson) => void, Array<'topLevelKeys' | 'metadata' | 'consumerInstallScripts'>]>)('SPEC-2 detects a changed package shape: %s', (_label, mutate, changedFields) => {
    const pkg = loadPackage();
    const clone = structuredClone(pkg) as PackageJson;
    mutate(clone);
    const before = publicationMetadata(pkg);
    const after = publicationMetadata(clone);
    for (const field of (['topLevelKeys', 'metadata', 'consumerInstallScripts'] as const)) {
      if ((changedFields as Array<'topLevelKeys' | 'metadata' | 'consumerInstallScripts'>).includes(field)) expect(after[field]).not.toStrictEqual(before[field]);
      else expect(after[field]).toStrictEqual(before[field]);
    }
  });

  it.each(PUBLICATION_METADATA_KEYS)('SPEC-2 detects a changed publication metadata value: %s', (key) => {
    const pkg = loadPackage();
    const clone = structuredClone(pkg) as PackageJson;
    clone[key] = '__probe__';
    const before = publicationMetadata(pkg);
    const after = publicationMetadata(clone);
    expect(after.metadata).not.toStrictEqual(before.metadata);
    expect(after.topLevelKeys).toStrictEqual(before.topLevelKeys);
    expect(after.consumerInstallScripts).toStrictEqual(before.consumerInstallScripts);
  });

  it('SPEC-3 keeps the skill directory intentionally small', () => {
    expect(readdirSync(new URL('../../../skills/ambercast/', import.meta.url)).sort()).toStrictEqual(['.claude-plugin', 'SKILL.md']);
  });

  it('SPEC-4 does not add an npm agents field', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));

    expect(pkg.agents).toBeUndefined();
  });

  it('SPEC-5 preserves the exact ordered frontmatter contract', () => {
    const { pairs } = parseFrontmatter(skillText);
    const frontmatter = Object.fromEntries(pairs);

    expect(pairs.map(([key]) => key)).toStrictEqual(['name', 'description', 'license', 'compatibility']);
    expect(frontmatter.name).toBe('ambercast');
    expect(frontmatter.name).toBe(basename(dirname(skillPath.pathname)));
    expect(frontmatter.description).toBe(DESCRIPTION);
    expect(frontmatter.license).toBe('MIT');
    expect(frontmatter.compatibility).toBe(COMPATIBILITY);
    for (const [, value] of pairs) {
      expect(value).not.toContain(': ');
      expect(value).not.toContain('#');
    }
  });

  it('SPEC-6 limits the skill to portable text and a bounded body', () => {
    const { body } = parseFrontmatter(skillText);
    const bodyLines = body.split('\n');
    while (bodyLines.at(-1) === '') bodyLines.pop();

    expect(skillText).toMatch(/^[\t\n\x20-\x7E]*$/);
    expect(skillText).not.toContain('\r');
    expect(bodyLines.length).toBeLessThanOrEqual(250);
  });

  it('SPEC-7 excludes paths, credential-shaped values, and the forbidden project name', () => {
    expect(skillText).not.toMatch(/\/Users\/|\/home\/|[A-Za-z]:\\|sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[A-Z0-9]{8,}|astamup/i);
  });

  it('SPEC-8 keeps headings and required content within fence-aware sections', () => {
    const { body } = parseFrontmatter(skillText);
    const sections = splitSections(body);

    expect(sections.map(({ heading }) => heading)).toStrictEqual(HEADINGS);
    for (const [index, requiredText] of REQUIRED_SECTION_TEXT.entries()) {
      const section = sections[index]!.lines.join('\n');
      for (const text of requiredText) expect(section).toContain(text);
    }
    const writing = sections[2]!.lines;
    const subheadingIndexes = new Map<string, number[]>();
    let inFence = false;
    for (const [index, line] of writing.entries()) {
      if (line.startsWith('```')) inFence = !inFence;
      if (!inFence && (line === '### Good example' || line === '### Bad example')) {
        subheadingIndexes.set(line, [...(subheadingIndexes.get(line) ?? []), index]);
      }
    }
    for (const heading of ['### Good example', '### Bad example']) {
      const indexes = subheadingIndexes.get(heading) ?? [];
      expect(indexes).toHaveLength(1);
      const index = indexes[0]!;
      expect(writing[index + 1]).toBe('```markdown');
    }
  });

  it('SPEC-8 ignores apparent H2 headings inside fenced examples', () => {
    const sections = splitSections('## First\n```markdown\n## Example only\n```\n## Second');

    expect(sections.map(({ heading }) => heading)).toStrictEqual(['## First', '## Second']);
  });

  it('issue #373 requires npx --no-install in skill command examples', () => {
    const { count, violations } = inspectNpxInvocations(skillText);
    expect(count).toBeGreaterThanOrEqual(5);
    expect(violations).toStrictEqual([]);
  });

  it('issue #373 detects unguarded npx in each command location and ignores prose', () => {
    const probe = [
      '---', 'compatibility: npx ambercast', '---',
      'Prose mentions npx without invoking it.',
      '```bash', 'npx playwright-core install chromium', '```',
      'Run `npx ambercast check`.',
    ].join('\n');

    expect(inspectNpxInvocations(probe)).toStrictEqual({
      count: 3,
      violations: ['npx ambercast', 'npx playwright-core install chromium', 'npx ambercast check'],
    });
  });

  it.each([
    ['a tilde fence', '~~~bash\nnpx ambercast run\n~~~'],
    ['an indented fence', '   ```bash\nnpx ambercast run\n  ```'],
    ['a shorter fence line', '````bash\n```\nnpx ambercast run\n````'],
    ['a different fence character', '```bash\n~~~\nnpx ambercast run\n```'],
    ['prose after a tilde fence', '~~~bash\nnpx ambercast run\n  ~~~~ \t\nProse mentions npx ambercast check.'],
  ])('issue #373 checks fenced commands with %s', (_label, body) => {
    const probe = `---\n---\n${body}`;
    expect.soft(inspectNpxInvocations(probe)).toStrictEqual({
      count: 1,
      violations: ['npx ambercast run'],
    });
    expect.soft(unguardedAmbercastInvocations(probe)).toStrictEqual(['ambercast run']);
  });

  it('issue #373 requires a launcher for concrete ambercast commands', () => {
    expect(unguardedAmbercastInvocations(skillText)).toStrictEqual([]);
  });

  it.each([
    ['a fence', '```bash\nambercast run\n```', ['ambercast run']],
    ['inline code', 'Run `ambercast run`.', ['ambercast run']],
    ['an npx invocation', '`npx --no-install ambercast check && ambercast run`', ['ambercast run']],
    ['a pnpm invocation', '`pnpm exec ambercast check && ambercast run`', ['ambercast run']],
    ['a Yarn invocation', '`yarn ambercast check && ambercast run`', ['ambercast run']],
    ['legacy npx', '`npx ambercast run`', ['ambercast run']],
    ['prose', 'Run ambercast run.', []],
  ])('issue #373 checks for bare invocations in or after %s', (_label, body, expected) => {
    const probe = `---\ncompatibility: ambercast run\n---\n${body}`;
    expect(unguardedAmbercastInvocations(probe)).toStrictEqual(expected);
  });

  it('SPEC-8 preserves the issue #373 skill byte-for-byte', () => {
    expect(createHash('sha256').update(readFileSync(skillPath)).digest('hex')).toBe('4ec3e731415f7cf98aa3a4f2192da0a177fc533dc3993797e949d1d1cb743b04');
  });

  it('SPEC-9 and SPEC-10 keep skill flags aligned with the CLI usage contract', () => {
    const usage = renderUsage(CLI_MANIFEST);

    expect(usage).toBeDefined();
    const sections = new Map([...usage!.matchAll(/^(Init|Generate|Run|Check|Heal) options:\n([\s\S]*?)(?=\n\n|(?![\s\S]))/gm)]
      .map(([, command, options]) => [command!.toLowerCase(), new Set(extractFlagTokens(options!))]));
    expect(sections.get('run')).toContain('--ai');
    expect(usage!.match(/Run options:\n([^\n]+)\n([^\n]+)/)?.slice(1)).toStrictEqual([
      '  --grep <pattern>  --headed  --resolve  --update-cache  --allow-empty  --list',
      '  --stale <fail>  --ai <claude|codex>  --json  --no-color',
    ]);

    const allAllowed = new Set([...sections.values()].flatMap((flags) => [...flags]));
    // --no-install is npx's own flag, so only the document-wide allowlist includes it.
    allAllowed.add('--no-install');
    const invocations = [...skillText.matchAll(/npx --no-install ambercast (init|generate|run|check|heal)[^\n`]*/g)];
    expect(invocations.length).toBeGreaterThanOrEqual(9);
    for (const [invocation, command] of invocations) {
      for (const flag of extractFlagTokens(invocation.replace('npx --no-install ', 'npx '))) {
        expect(sections.get(command!)!).toContain(flag);
      }
    }
    for (const flag of extractFlagTokens(skillText)) expect(allAllowed).toContain(flag);
    for (const flag of skillText.match(/(?<![\w-])-[a-zA-Z](?![\w-])/g) ?? []) expect(flag).toBe('-y');
    for (const match of parseFrontmatter(skillText).body.matchAll(/\bambercast ([a-z][a-z-]*)\b/g)) {
      expect(['init', 'generate', 'run', 'check', 'heal']).toContain(match[1]);
    }
  });

  it('SPEC-11 keeps documented exit codes within the CLI range', () => {
    const exitCodes = [...skillText.matchAll(/\bexit(?: code)? (\d+)/gi)].map((match) => Number(match[1]));

    for (const exitCode of exitCodes) expect(exitCode).toBeGreaterThanOrEqual(0);
    for (const exitCode of exitCodes) expect(exitCode).toBeLessThanOrEqual(5);
    expect(skillText).toContain('2 > 3 > 4 > 1 > 5 > 0');
  });

  it('SPEC-12 links to the seven unblocked documentation pages', () => {
    const urls = skillText.match(/https:\/\/kotarotsubaki\.github\.io\/ambercast\/[a-z0-9\/-]+\//g) ?? [];

    expect(urls).toStrictEqual(URLS);
    for (const url of urls.slice(0, -1)) {
      const path = new URL(url).pathname.replace(/^\/ambercast\//, '').replace(/\/$/, '');
      expect(hasExactlyOneMarkdownSource(fileURLToPath(new URL(`../../../website/src/content/docs/${path}`, import.meta.url)))).toBe(true);
    }
  });

  // The 8th URL uses the same exclusive source rule as the other public routes.
  it('SPEC-12 links to the blocked configuration reference page', () => {
    const url = URLS.at(-1)!;
    const path = new URL(url).pathname.replace(/^\/ambercast\//, '').replace(/\/$/, '');

    expect(hasExactlyOneMarkdownSource(fileURLToPath(new URL(`../../../website/src/content/docs/${path}`, import.meta.url)))).toBe(true);
  });

  it.each([{ extensions: [] }, { extensions: ['md', 'mdx'] }] as const)('rejects $extensions documentation source extensions', ({ extensions }) => {
    const directory = mkdtempSync(join(tmpdir(), 'ambercast-doc-source-'));
    try {
      const basePath = join(directory, 'quick-start');
      for (const extension of extensions) writeFileSync(`${basePath}.${extension}`, 'content');
      expect(hasExactlyOneMarkdownSource(basePath)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it.each(['md', 'mdx'])('accepts a single .%s documentation source', (extension) => {
    const directory = mkdtempSync(join(tmpdir(), 'ambercast-doc-source-'));
    try {
      const basePath = join(directory, 'quick-start');
      writeFileSync(`${basePath}.${extension}`, 'content');
      expect(hasExactlyOneMarkdownSource(basePath)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('SPEC-13 gives every README one adjacent, four-row official-skill section', () => {
    const readmes = [
      ['README.md', '## Official skill', '## Learn more', '## Status'],
      ['README-ja.md', '## 公式スキル', '## もっと知る', '## ステータスと制限事項'],
      ['README-zh-CN.md', '## 官方技能', '## 了解更多', '## 状态与限制'],
    ] as const;
    const commands = [
      '/plugin marketplace add kotarotsubaki/ambercast',
      '/plugin install ambercast@ambercast',
      '$skill-installer install https://github.com/kotarotsubaki/ambercast/tree/main/skills/ambercast',
      'gh skill install kotarotsubaki/ambercast ambercast --agent <agent>',
      'npx skills add kotarotsubaki/ambercast --skill ambercast -y',
      'mkdir -p .claude/skills && cp -R node_modules/ambercast/skills/ambercast .claude/skills/ambercast',
    ];
    const commandCells: string[][] = [];
    const bashBlocks: string[] = [];

    for (const [file, heading, learnMore, status] of readmes) {
      const text = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
      const headings = text.split('\n').filter((line) => line.startsWith('## '));
      const headingIndex = headings.indexOf(heading);
      const sectionStart = text.indexOf(`${heading}\n`);
      const sectionEnd = text.indexOf(`\n${status}\n`, sectionStart);
      const section = text.slice(sectionStart, sectionEnd);

      expect(headings[headings.indexOf(learnMore) + 1]).toBe(heading);
      expect(headings[headingIndex + 1]).toBe(status);
      expect(section.match(/^\|.*\|$/gm)?.slice(2)).toHaveLength(4);
      for (const command of commands) expect(section.split(command)).toHaveLength(2);
      const tableCommandIndices = commands.slice(0, -1).map((command) => section.indexOf(command));
      for (let index = 1; index < tableCommandIndices.length; index += 1) {
        expect(tableCommandIndices[index]).toBeGreaterThan(tableCommandIndices[index - 1]!);
      }
      expect(section.match(/```bash\n[\s\S]*?\n```/g)).toHaveLength(1);
      expect(section.match(/```bash\n([\s\S]*?)\n```/)![1]!.trim()).toBe(commands.at(-1));
      expect(section.indexOf('```bash')).toBeGreaterThan(section.lastIndexOf('\n|'));
      commandCells.push(commands.map((command) => section.match(new RegExp(`\\\`${command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\\``))?.[0] ?? command));
      bashBlocks.push(section.match(/```bash\n[\s\S]*?\n```/)![0]);
    }

    expect(commandCells[1]).toStrictEqual(commandCells[0]);
    expect(commandCells[2]).toStrictEqual(commandCells[0]);
    expect(bashBlocks[1]).toStrictEqual(bashBlocks[0]);
    expect(bashBlocks[2]).toStrictEqual(bashBlocks[0]);
  });

  it('SPEC-14 records the bundled skill in repository guidance', () => {
    const agents = readFileSync(new URL('../../../AGENTS.md', import.meta.url), 'utf8');
    const status = agents.slice(agents.indexOf('## Status'), agents.indexOf('## Repository layout'));
    const layout = agents.slice(agents.indexOf('## Repository layout'), agents.indexOf('## Core design decisions'));
    const commands = agents.slice(agents.indexOf('## Commands'));

    expect(status.split('\n')[2]).toBe("0.x (the exact version is package.json's). `generate`, `run`, `check`, `heal`, `init`, and `view` are implemented and exercised by the test suite. Chromium only, local execution only; an MCP server is not implemented yet. The official agent skill is bundled at skills/ambercast/SKILL.md.");
    expect(layout).toContain('files: ["bin", "dist", "skills"]');
    expect(layout).toContain('- `src/` — TypeScript sources, compiled by `tsdown` to `dist/` (gitignored, built on demand)\n- `skills/` — the official Agent Skills bundle published with the package; see skills/ambercast/SKILL.md');
    expect(layout).toContain('- `.claude-plugin/marketplace.json` — Claude Code plugin marketplace that points at `skills/ambercast`');
    expect(commands).toContain('skills/ambercast/SKILL.md');
    expect(agents).not.toContain('files: ["bin", "dist"]');
  });

  it('SPEC-18 pins both plugin manifests and their skill root', () => {
    const description = 'Official ambercast skill: write prompt-only E2E tests and run the generate / run / check / heal loop';
    const marketplace = {
      name: 'ambercast',
      owner: { name: 'ambercast contributors', url: 'https://github.com/kotarotsubaki/ambercast' },
      plugins: [{ name: 'ambercast', source: './skills/ambercast', description }],
    };
    const plugin = {
      name: 'ambercast', description, author: { name: 'ambercast contributors' },
      repository: 'https://github.com/kotarotsubaki/ambercast', license: 'MIT',
    };

    expect(readFileSync(new URL('../../../.claude-plugin/marketplace.json', import.meta.url), 'utf8')).toBe(`${JSON.stringify(marketplace, null, 2)}\n`);
    expect(readFileSync(new URL('../../../skills/ambercast/.claude-plugin/plugin.json', import.meta.url), 'utf8')).toBe(`${JSON.stringify(plugin, null, 2)}\n`);
    expect(existsSync(resolve(ROOT.pathname, marketplace.plugins[0]!.source, 'SKILL.md'))).toBe(true);
  });
});
