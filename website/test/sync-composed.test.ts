import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDocsFixture, runEntryPoint } from './cli-fixture.ts';

const fixtures: ReturnType<typeof createDocsFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((fixture) => fixture.dispose()));

const requiredSources = {
  'dist/schema/config.schema.json': '{"schema":"config","unicode":"雪"}\n',
  'dist/schema/plan.schema.json': '{"schema":"plan","current":"v5"}\n',
  'dist/schema/grounding.schema.json': '{"schema":"grounding","current":"v5"}\n',
  'dist/schema/report.schema.json': '{"schema":"report"}\n',
  'dist/manifest/capabilities.json': '{"commands":["generate"]}\n',
  'dist/manifest/cli.json': '{"version":"0.3.1"}\n',
};
const frozenSchemaSource = {
  'website/src/schemas-frozen/grounding.v4.schema.json': '{"schema":"grounding","frozen":"v4"}\n',
  'website/src/schemas-frozen/plan.v2.schema.json': '{"schema":"plan","frozen":"v2"}\n',
  'website/src/schemas-frozen/plan.v3.schema.json': '{"schema":"plan","frozen":"v3"}\n',
  'website/src/schemas-frozen/plan.v4.schema.json': '{"schema":"plan","frozen":"v4"}\n',
  'website/src/schemas-frozen/grounding.v3.schema.json': '{"schema":"grounding","frozen":"v3"}\n',
  'website/src/schemas-frozen/grounding.v2.schema.json': '{"schema":"grounding","frozen":"v2"}\n',
};
const publications = [
  'schemas/grounding.v4.schema.json',
  'schemas/config.schema.json',
  'schemas/plan.v5.schema.json',
  'schemas/grounding.v5.schema.json',
  'schemas/report.v3.schema.json',
  'capabilities.json',
  'manifest/cli.json',
  'schemas/plan.v3.schema.json',
  'schemas/plan.v2.schema.json',
  'schemas/plan.v4.schema.json',
  'schemas/grounding.v3.schema.json',
  'schemas/grounding.v2.schema.json',
];

function snapshot(root: string): Record<string, Buffer> {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = join(entry.parentPath, entry.name);
      return [relative(root, file), readFileSync(file)];
    }));
}

describe('composed website sync', () => {
  it('replaces stale artifacts and leaves every website file identical on repetition (TEST-SYN-5)', () => {
    const fixture = createDocsFixture({
      ...requiredSources,
      ...frozenSchemaSource,
      'package.json': '{"version":"0.3.1"}\n',
      'docs/spec/changelog.md': '# Changelog\n\nWrong first paragraph.\n\n## Compatibility policy {#compatibility-policy}\n\nCompatibility starts here. More detail follows.\n',
      'website/.fixture': '',
      'website/src/content/docs/spec/changelog.md': 'old\n',
      'website/public/schemas/old.json': 'old schema\n',
      'website/public/capabilities.json': 'old capabilities\n',
    });
    fixtures.push(fixture);

    const sync = () => {
      for (const script of ['sync-spec.mjs', 'sync-generated.mjs']) {
        const result = runEntryPoint(new URL(`../scripts/${script}`, import.meta.url), fixture.website);
        expect(result.status, `${script}: ${result.stderr}`).toBe(0);
        expect(result.stderr).toBe('');
      }
    };
    sync();

    const changelog = fixture.read('website/src/content/docs/spec/changelog.md');
    expect(changelog).not.toBe('old\n');
    expect(changelog.startsWith('---\n')).toBe(true);
    expect(changelog).toContain('title: "Changelog"');
    expect(changelog).toContain('description: "Compatibility starts here."');
    expect(changelog).toContain('Compatibility starts here. More detail follows.');
    expect(existsSync(join(fixture.website, 'public/schemas/old.json'))).toBe(false);
    expect(Object.keys(snapshot(join(fixture.website, 'public'))).sort()).toEqual([...publications].sort());
    expect(fixture.read('website/public/capabilities.json')).toBe(fixture.read('dist/manifest/capabilities.json'));
    const first = snapshot(fixture.website);

    sync();

    expect(snapshot(fixture.website)).toEqual(first);
  });
});
