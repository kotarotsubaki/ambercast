import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect } from 'vitest';
import { startAgenticMcpServer } from '#adapters/ai/agentic/mcp-server.js';
import type { AgenticReferencePath } from '#core/errors/agentic-reference-rejection.js';
import type { InstructionCoverageAiActionController } from '#ports/ai.js';
import { connectClient } from './mcp-client.js';

type McpServer = Awaited<ReturnType<typeof startAgenticMcpServer>>;

export function toolText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = (result.content as readonly unknown[])[0];
  expect(content).toMatchObject({ type: 'text' });
  return (content as { readonly text: string }).text;
}

export const referenceHints = {
  'url-unreplaced': 'This address contains double braces that are not replaced, so nothing was opened. To open a captured value, send navigate again with {{run.NAME}} and a NAME from allowedRunRefs. Use %7B%7B and %7D%7D only if the instruction asks for a literal address that contains double braces.',
  malformed: 'Nothing was done. Send the same kind of call again and write {{run.NAME}} with exactly one NAME from allowedRunRefs and no spaces.',
  'not-captured': 'Nothing was done. No earlier step captured this name. Send the same kind of call again with a NAME from allowedRunRefs that holds the value the instruction asks for. If none does, report failure. Do not substitute an unrelated value.',
  ambiguous: 'Nothing was done. This text matches a captured name but is not replaced. To use the captured value, write {{run.NAME}}. Only if the page or the instruction requires this literal text, send the same call again unchanged.',
} as const;

export const referenceText = {
  'url-unreplaced': '/docs/{{privateName}}',
  malformed: '{{run.privateName }}',
  'not-captured': '{{run.missingPrivateName}}',
  ambiguous: '{{privateName}}',
} as const;
export const referenceCases = ([
  ['action', 'url'], ['action', 'value'], ['check', 'text'], ['check', 'pattern'],
] as const).flatMap((path) => {
  const reasons = path[1] === 'url' ? ['url-unreplaced', 'malformed', 'not-captured'] as const
    : ['malformed', 'not-captured', 'ambiguous'] as const;
  return reasons.map((reason) => ({ path, reason }));
});

export function referenceCall(path: AgenticReferencePath, value: string) {
  switch (path[1]) {
    case 'url': return { name: 'ambercast_perform', arguments: { action: { type: 'navigate', url: value } } } as const;
    case 'value': return { name: 'ambercast_perform', arguments: { action: { type: 'fill', element: { strategy: 'accessibility', role: 'textbox', name: 'Search' }, value } } } as const;
    case 'text': return { name: 'ambercast_evaluate_assert', arguments: { check: { type: 'assert', check: 'text-visible', text: value } } } as const;
    case 'pattern': return { name: 'ambercast_evaluate_assert', arguments: { check: { type: 'assert', check: 'url-matches', pattern: value } } } as const;
  }
}

export async function withReferenceServer(
  controller: InstructionCoverageAiActionController,
  exercise: (client: Client, server: McpServer) => Promise<void>,
) {
  const server = await startAgenticMcpServer(controller);
  try {
    const client = await connectClient(server.url, server.token);
    try {
      await exercise(client, server);
    } finally {
      await client.close();
    }
  } finally {
    await server.close();
  }
}
