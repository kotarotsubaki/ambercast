import { afterEach, describe, expect, it } from 'vitest';
import { createDocsFixture, runEntryPoint } from './cli-fixture.ts';

const fixtures: ReturnType<typeof createDocsFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((fixture) => fixture.dispose()));

describe('sync-spec CLI entry point', () => {
  it('generates a transformed root-locale chapter without diagnostics', () => {
    const fixture = createDocsFixture({
      'package.json': '{"version":"0.3.1"}\n',
      'website/.fixture': '',
      'docs/spec/overview.md': '# Overview\n\nThe generated overview is ready. More detail follows.\n',
      'docs/spec/changelog.md': '# Changelog\n\nWrong first paragraph.\n\n## Compatibility policy {#compatibility-policy}\n\nCompatibility starts here. More detail follows.\n',
    });
    fixtures.push(fixture);

    const result = runEntryPoint(new URL('../scripts/sync-spec.mjs', import.meta.url), fixture.website);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    const output = fixture.read('website/src/content/docs/spec/overview.md');
    expect(output).toContain('title: "Overview"');
    expect(output).toContain('description: "The generated overview is ready."');
    expect(output).toContain('The generated overview is ready. More detail follows.');
    expect(fixture.read('website/src/content/docs/spec/changelog.md')).toContain('description: "Compatibility starts here."');
  });

  it('aggregates invalid chapters, exits non-zero, and does not partially replace generated pages', () => {
    const fixture = createDocsFixture({
      'package.json': '{"version":"0.3.1"}\n',
      'docs/spec/overview.md': '# Overview\n\n[[missing-overview]]\n',
      'docs/spec/steps.md': '# One\n\nBody.\n\n# Two\n',
      'website/src/content/docs/spec/overview.md': 'old overview\n',
      'website/src/content/docs/spec/steps.md': 'old steps\n',
    });
    fixtures.push(fixture);
    const before = [fixture.read('website/src/content/docs/spec/overview.md'), fixture.read('website/src/content/docs/spec/steps.md')];

    const result = runEntryPoint(new URL('../scripts/sync-spec.mjs', import.meta.url), fixture.website);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr.trimEnd().split('\n').sort()).toEqual([
      'overview.md: unresolved wikilink "missing-overview"',
      'steps.md: expected exactly one H1',
    ]);
    expect([fixture.read('website/src/content/docs/spec/overview.md'), fixture.read('website/src/content/docs/spec/steps.md')]).toEqual(before);
  });
});

describe('sync-spec rendering', () => {
  it('renders pages without creating their directory and matches main output (TEST-SYN-3)', async () => {
    const { existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { renderSpecPages, main } = await import('../scripts/sync-spec.mjs');
    const fixture = createDocsFixture({
      'package.json': '{"version":"0.3.1"}\n',
      'website/.fixture': '',
      'docs/spec/overview.md': '# Overview\n\nThe generated overview is ready. More detail follows.\n',
      'docs/spec/changelog.md': '# Changelog\n\nWrong first paragraph.\n\n## Compatibility policy {#compatibility-policy}\n\nCompatibility starts here. More detail follows.\n',
    });
    fixtures.push(fixture);

    const { pages, diagnostics } = await renderSpecPages({ websiteRoot: fixture.website });

    expect(diagnostics).toEqual([]);
    expect(pages).toHaveLength(2);
    expect(new Set(pages.map(({ file }) => file))).toEqual(new Set([
      join(fixture.website, 'src/content/docs/spec/overview.md'),
      join(fixture.website, 'src/content/docs/spec/changelog.md'),
    ]));
    expect(existsSync(join(fixture.website, 'src/content/docs/spec'))).toBe(false);
    const output = pages.find(({ file }) => file === join(fixture.website, 'src/content/docs/spec/overview.md'))!.output;
    expect(output).toContain('title: "Overview"');
    expect(output).toContain('description: "The generated overview is ready."');
    expect(output).toContain('The generated overview is ready. More detail follows.');

    await main({ websiteRoot: fixture.website });

    for (const { file, output: rendered } of pages) {
      expect(fixture.read(file.slice(fixture.root.length + 1))).toBe(rendered);
    }
  });

  it('returns deduplicated CLI diagnostics in first-occurrence order without changing exitCode (TEST-SYN-4 a)', async () => {
    const { renderSpecPages } = await import('../scripts/sync-spec.mjs');
    const fixture = createDocsFixture({
      'package.json': '{"version":"0.3.1"}\n',
      'website/.fixture': '',
      'docs/spec/overview.md': '# Overview\n\n[[missing-steps]]\n[[missing-overview]]\n[[missing-steps]]\n',
    });
    fixtures.push(fixture);
    const exitCode = process.exitCode;

    const { pages, diagnostics } = await renderSpecPages({ websiteRoot: fixture.website });

    expect(process.exitCode).toBe(exitCode);
    expect(pages).toEqual([]);
    expect(diagnostics).toEqual([
      'overview.md: unresolved wikilink "missing-steps"',
      'overview.md: unresolved wikilink "missing-overview"',
    ]);
    const result = runEntryPoint(new URL('../scripts/sync-spec.mjs', import.meta.url), fixture.website);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`${diagnostics.join('\n')}\n`);
  });

  it('returns CLI diagnostics without replacing stale pages or changing exitCode (TEST-SYN-4 b)', async () => {
    const { renderSpecPages } = await import('../scripts/sync-spec.mjs');
    const fixture = createDocsFixture({
      'package.json': '{"version":"0.3.1"}\n',
      'docs/spec/overview.md': '# Overview\n\n[[missing-overview]]\n',
      'docs/spec/steps.md': '# One\n\nBody.\n\n# Two\n',
      'website/src/content/docs/spec/overview.md': 'old overview\n',
      'website/src/content/docs/spec/steps.md': 'old steps\n',
    });
    fixtures.push(fixture);
    const before = [fixture.read('website/src/content/docs/spec/overview.md'), fixture.read('website/src/content/docs/spec/steps.md')];
    const exitCode = process.exitCode;

    const { pages, diagnostics } = await renderSpecPages({ websiteRoot: fixture.website });

    expect(process.exitCode).toBe(exitCode);
    expect(pages).toEqual([]);
    expect([fixture.read('website/src/content/docs/spec/overview.md'), fixture.read('website/src/content/docs/spec/steps.md')]).toEqual(before);
    const result = runEntryPoint(new URL('../scripts/sync-spec.mjs', import.meta.url), fixture.website);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`${diagnostics.join('\n')}\n`);
    expect([fixture.read('website/src/content/docs/spec/overview.md'), fixture.read('website/src/content/docs/spec/steps.md')]).toEqual(before);
  });
});
