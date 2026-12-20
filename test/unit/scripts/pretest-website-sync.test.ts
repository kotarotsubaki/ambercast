import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../', import.meta.url);

describe('website sync preparation', () => {
  it('runs build and website sync before the test suite (TEST-SYN-1)', async () => {
    const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
    const websiteManifest = JSON.parse(await readFile(new URL('website/package.json', root), 'utf8'));

    expect.soft(manifest.scripts.pretest).toBe('npm run build && npm --prefix website run sync');
    expect.soft(websiteManifest.scripts.sync).toBe('node scripts/sync-spec.mjs && node scripts/sync-generated.mjs');
    expect.soft(manifest.scripts.test).toBe('vitest run');
  });

  it('keeps the sync import closure limited to local scripts and Node built-ins (TEST-SYN-2)', async () => {
    const pending = [
      new URL('website/scripts/sync-spec.mjs', root),
      new URL('website/scripts/sync-generated.mjs', root),
    ];
    const visited = new Set<string>();

    // Parsing keeps comments and string contents from being mistaken for executable imports.
    while (pending.length) {
      const file = pending.pop()!;
      if (visited.has(file.href)) continue;
      visited.add(file.href);
      const text = await readFile(file, 'utf8');
      const source = ts.createSourceFile(fileURLToPath(file), text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const inspect = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          const specifier = node.moduleSpecifier;
          if (specifier && ts.isStringLiteral(specifier)) {
            if (specifier.text.startsWith('./') || specifier.text.startsWith('../')) {
              pending.push(new URL(specifier.text, file));
            } else {
              expect(specifier.text, file.href).toMatch(/^node:/);
            }
          }
        }
        if (ts.isCallExpression(node)) {
          expect(node.expression.kind, file.href).not.toBe(ts.SyntaxKind.ImportKeyword);
          expect(ts.isIdentifier(node.expression) && node.expression.text === 'require', file.href).toBe(false);
        }
        ts.forEachChild(node, inspect);
      };
      inspect(source);
    }

    expect([...visited].sort()).toEqual([
      'website/scripts/sync-spec.mjs',
      'website/scripts/sync-generated.mjs',
      'website/scripts/lib/spec-transform.mjs',
      'website/scripts/lib/wikilinks.mjs',
    ].map(file => new URL(file, root).href).sort());
  });

  it('keeps TEST-12 a reader with an actionable stale-page message (TEST-SYN-6)', async () => {
    const file = new URL('test/unit/docs/v4-contract.test.ts', root);
    const text = await readFile(file, 'utf8');
    const source = ts.createSourceFile(fileURLToPath(file), text, ts.ScriptTarget.Latest, true);
    const imports = source.statements.filter(ts.isImportDeclaration).filter(node =>
      ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.endsWith('/sync-spec.mjs'));

    expect.soft(imports).toHaveLength(1);
    const clause = imports[0]?.importClause;
    expect.soft(clause?.name).toBeUndefined();
    const bindings = clause?.namedBindings;
    expect.soft(bindings && ts.isNamedImports(bindings)
      ? bindings.elements.map(binding => ({ imported: binding.propertyName?.text ?? binding.name.text, local: binding.name.text }))
      : []).toEqual([{ imported: 'renderSpecPages', local: 'renderSpecPages' }]);
    expect.soft(text).not.toContain('syncSpec');
    const message = 'The synced spec page website/src/content/docs/spec/changelog.md is missing or stale. Run `npm --prefix website run sync` (`npm test` runs it through `pretest`).';
    expect.soft(text.split(message)).toHaveLength(2);
  });
});
