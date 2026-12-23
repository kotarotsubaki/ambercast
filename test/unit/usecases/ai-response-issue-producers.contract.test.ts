import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import { describe, expect, test } from 'vitest';

// The reverse guard proves vocabulary membership only when the vocabulary is
// independent and the construction sites use the issue types it constrains.
function repoPath(relativePath: string): string {
  return fileURLToPath(new URL(`../../../${relativePath}`, import.meta.url));
}

function readSource(relativePath: string): string {
  return readFileSync(repoPath(relativePath), 'utf8');
}

function parseSource(source: string, fileName: string): ts.SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2023, true);
}

function matchesTypeText(node: ts.TypeNode | undefined, expected: string): boolean {
  return node?.getText().replace(/\s/g, '') === expected.replace(/\s/g, '');
}

function isReverseGuardType(typeNode: ts.TypeNode, producerUnion: string): boolean {
  if (!ts.isTypeReferenceNode(typeNode) || typeNode.typeName.getText() !== 'Record') return false;
  const args = typeNode.typeArguments;
  if (args === undefined || args.length !== 2) return false;
  const excludeArg = args[0];
  const neverArg = args[1];
  if (excludeArg === undefined || neverArg === undefined) return false;
  if (neverArg.kind !== ts.SyntaxKind.NeverKeyword) return false;
  if (!ts.isTypeReferenceNode(excludeArg) || excludeArg.typeName.getText() !== 'Exclude') return false;
  const excludeArgs = excludeArg.typeArguments;
  if (excludeArgs === undefined || excludeArgs.length !== 2) return false;
  const excludeFirst = excludeArgs[0];
  const excludeSecond = excludeArgs[1];
  if (excludeFirst === undefined || excludeSecond === undefined) return false;
  return matchesTypeText(excludeFirst, producerUnion) && matchesTypeText(excludeSecond, 'AiResponseIssueCode');
}

function hasEmptyObjectInitializer(declaration: ts.VariableDeclaration): boolean {
  return (
    declaration.initializer !== undefined
    && ts.isObjectLiteralExpression(declaration.initializer)
    && declaration.initializer.properties.length === 0
  );
}

function findReverseGuardNode(sourceFile: ts.SourceFile, producerUnion: string): ts.VariableStatement | undefined {
  let found: ts.VariableStatement | undefined;
  const visit = (node: ts.Node): void => {
    if (found !== undefined) return;
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (
          declaration.type !== undefined
          && isReverseGuardType(declaration.type, producerUnion)
          && hasEmptyObjectInitializer(declaration)
        ) {
          found = node;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}


function findNodes<T extends ts.Node>(
  root: ts.Node,
  matches: (node: ts.Node) => node is T,
): T[] {
  const nodes: T[] = [];
  function visit(node: ts.Node): void {
    if (matches(node)) nodes.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return nodes;
}

const producers = [
  {
    file: 'element-intent-policy',
    union: 'ElementIntentIssueCode',
    issues: [['ElementIntentIssue', 'ElementIntentIssueCode']],
    arrays: [],
  },
  {
    file: 'secret-naming',
    union: 'SecretNamingIssueCode',
    issues: [
      ['SecretNotProjectedIssue', "Extract<SecretNamingIssueCode, 'secret-allowed-name-not-projected'>"],
      ['SecretTargetConflictIssue', "Extract<SecretNamingIssueCode, 'secret-conflicting-target-names'>"],
    ],
    arrays: [
      ['invalidIssues', 'SecretNotProjectedIssue'],
      ['targetIssues', 'SecretTargetConflictIssue'],
    ],
  },
  {
    file: 'generate',
    union: 'TextEqualsSelfQuoteIssueCode',
    issues: [['TextEqualsSelfQuoteIssue', 'TextEqualsSelfQuoteIssueCode']],
    arrays: [],
  },
] as const;

function replaceNode(node: ts.Node, replacement: string): string {
  const source = node.getSourceFile().text;
  const mutated = source.slice(0, node.getStart()) + replacement + source.slice(node.getEnd());
  expect(mutated).not.toBe(source);
  return mutated;
}

function isStringLiteralType(node: ts.TypeNode): boolean {
  return ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal);
}

type Rule = {
  name: string;
  node: ts.Node | undefined;
  accepts: boolean;
  replacements: string[];
};

describe.each(producers)('$file ($union)', ({ file, union, issues, arrays }) => {
  const path = `src/usecases/${file}.ts`;
  const parse = (source: string) => parseSource(source, path);
  const constructorName = 'ElementIntentAttributionError';

  function rules(source: ts.SourceFile) {
    const aliases = findNodes(source, ts.isTypeAliasDeclaration);
    const unionType = aliases.find((alias) => alias.name.text === union)?.type;
    const entries: Rule[] = [{
      name: 'producer union',
      node: unionType,
      accepts: unionType !== undefined && (ts.isUnionTypeNode(unionType)
        ? unionType.types.every(isStringLiteralType)
        : isStringLiteralType(unionType)),
      replacements: [`Extract<AiResponseIssueCode, ${unionType?.getText()}>`],
    }];

    for (const [name, expected] of issues) {
      const owners = [...aliases, ...findNodes(source, ts.isInterfaceDeclaration)]
        .filter((owner) => owner.name.text === name);
      const members = owners.flatMap((owner) => ts.isInterfaceDeclaration(owner)
        ? [...owner.members]
        : ts.isTypeLiteralNode(owner.type) ? [...owner.type.members] : []);
      const codes = members.filter(ts.isPropertySignature).filter((member) => member.name.getText() === 'code');
      const node = codes[0]?.type;
      entries.push({
        name: `${name}.code`,
        node,
        accepts: codes.length === 1 && matchesTypeText(node, expected),
        replacements: ['AiResponseIssueCode', ...(expected.startsWith('Extract<') ? [union] : [])],
      });
    }

    function binding(root: ts.Node | undefined, name: string, expected: string, replacements: string[]): void {
      const declarations = (root ? findNodes(root, ts.isVariableDeclaration) : [])
        .filter((declaration) => declaration.name.getText() === name);
      const node = declarations[0]?.type;
      entries.push({
        name,
        node,
        accepts: declarations.length === 1 && matchesTypeText(node, expected),
        replacements,
      });
    }

    for (const [name, issue] of arrays) {
      const other = arrays.find(([otherName]) => name !== otherName)![1];
      binding(source, name, `${issue}[]`, [
        'AiResponseIssueCode[]',
        `${other}[]`,
        '{ code: SecretNamingIssueCode; path: AiResponseIssuePath; stepId: StepId }[]',
      ]);
    }

    if (file === 'generate') {
      const functions = findNodes(source, ts.isFunctionDeclaration)
        .filter((declaration) => declaration.name?.text === 'rejectTextEqualsSelfQuote');
      const scope = functions[0];
      binding(scope, 'issue', 'TextEqualsSelfQuoteIssue', [
        'AiResponseIssueCode',
        'ElementIntentIssue',
        '{ code: AiResponseIssueCode; path: string[]; message: string }',
      ]);
      const calls = (scope ? findNodes(scope, ts.isNewExpression) : [])
        .filter((call) => call.expression.getText() === constructorName);
      const node = calls[0]?.arguments?.[0];
      entries.push({
        name: 'constructor argument',
        node,
        accepts: functions.length === 1 && calls.length === 1 && node !== undefined
          && ts.isArrayLiteralExpression(node) && node.elements.length === 1
          && ts.isIdentifier(node.elements[0]!) && node.elements[0]!.text === 'issue',
        replacements: ["[{ code: 'text-equals-self-quote', path: [], message: 'Self quote' }]"],
      });
    }
    return entries;
  }

  test('declares an independent reverse subset guard', () => {
    expect(findReverseGuardNode(parse(readSource(path)), union)).toBeDefined();
  });

  test('binds every construction site and issue code to the producer vocabulary', () => {
    expect(rules(parse(readSource(path))).filter((rule) => !rule.accepts).map((rule) => rule.name)).toEqual([]);
  });

  if (file === 'secret-naming') {
    test('accepts an equivalent multiline code annotation', () => {
      const source = parse(readSource(path));
      const rule = rules(source).find((entry) => entry.name === 'SecretNotProjectedIssue.code');
      expect(rule?.node).toBeDefined();
      const reformatted = parse(replaceNode(rule!.node!, `Extract <
        SecretNamingIssueCode,
        'secret-allowed-name-not-projected'
      >`));
      expect(rules(reformatted).filter((entry) => !entry.accepts).map((entry) => entry.name)).toEqual([]);
    });
  }

  test('removing the guard leaves every binding and vocabulary check unaffected', () => {
    const source = parse(readSource(path));
    const guard = findReverseGuardNode(source, union);
    expect(guard).toBeDefined();
    const mutated = parse(replaceNode(guard!, ''));
    expect(findReverseGuardNode(mutated, union)).toBeUndefined();
    expect(rules(mutated).map((rule) => rule.accepts)).toEqual(rules(source).map((rule) => rule.accepts));
  });

  test('rejects each mutated binding or vocabulary rule independently', () => {
    const source = parse(readSource(path));

    expect(rules(source).every((rule) => rule.accepts)).toBe(true);
    expect(findReverseGuardNode(source, union)).toBeDefined();
    for (const rule of rules(source)) {
      for (const replacement of rule.replacements) {
        expect(rule.node).toBeDefined();
        const mutated = parse(replaceNode(rule.node!, replacement));
        expect(rules(mutated).filter((entry) => !entry.accepts).map((entry) => entry.name), replacement)
          .toEqual([rule.name]);
        expect(findReverseGuardNode(mutated, union)).toBeDefined();
      }
    }
  });
});
