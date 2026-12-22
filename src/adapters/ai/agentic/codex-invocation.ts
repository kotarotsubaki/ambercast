/** Builds Codex CLI's isolated MCP-backed agentic invocation. */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { typedJsonSchema } from '#core/ai/typed-json-schema.js';
import type { AgenticToolName } from '#core/errors/agentic-target-rejection.js';

import { attachChildProcess, type InvocationResource } from './agentic-executor.js';
import { FinalOutcome, parseFinalOutcome } from './final-outcome.js';

/** These overrides withhold Codex's built-in command tools so saved-state content cannot reach the AI through them, because state files hold credentials; MCP tools users add to their own Codex configuration are outside this guarantee. */
export const CODEX_NO_LOCAL_FILE_READ_ARGS = [
  '-c', 'features.shell_tool=false',
  '-c', 'features.unified_exec=false',
] as const;

/**
 * The Ambercast MCP tools that Codex may see and call without a prompt. Enabling
 * and approving both read this one list so the two cannot drift apart. It scopes
 * only the `ambercast` MCP server entry, never Codex's built-in tools or any
 * other server.
 */
const CODEX_APPROVED_TOOLS = [
  'ambercast_perform',
  'ambercast_evaluate_assert',
  'ambercast_snapshot',
] as const satisfies readonly AgenticToolName[];

/**
 * Creates Codex's isolated schema/output artifacts and MCP configuration.
 *
 * The schema/output artifact pair isolates structured provider I/O and shares
 * one disposable lifecycle. The invocation ignores ambient user configuration
 * and limits the provider to the required Ambercast MCP tools, preventing
 * local configuration or unrelated tools from changing replay authority. The
 * token reaches the child only through its environment, never configuration
 * text or argv, and the output still satisfies the strict `{ outcome }`
 * schema before reporting success or failure.
 *
 * Nobody can answer an approval prompt in this non-interactive invocation, and
 * under Codex's default approval mode a tool that carries no annotations needs
 * one, which the Ambercast tools do not. Each tool on one fixed allowlist is
 * therefore approved individually, and registering another server tool leaves
 * that allowlist unchanged. A server-wide default approval is rejected for the
 * same reason: it would approve a later tool without anyone deciding so. The
 * tools are not annotated read-only, because the perform tool changes the page.
 * Approval removes only Codex's prompt: the child stays in its read-only
 * sandbox, the MCP server still validates tool arguments, and the browser
 * controller still enforces action constraints.
 */
export async function buildCodexInvocation(
  url: string,
  token: string,
): Promise<InvocationResource> {
  const directory = await mkdtemp(join(tmpdir(), 'ambercast-codex-'));
  const schemaPath = join(directory, 'response.schema.json');
  const outputPath = join(directory, 'response.json');

  try {
    await writeFile(schemaPath, JSON.stringify(typedJsonSchema(FinalOutcome)));

    return {
      command: 'codex',
      args: [
        'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ignore-user-config', '--strict-config',
        ...CODEX_NO_LOCAL_FILE_READ_ARGS,
        '-c', `mcp_servers.ambercast.url=${url}`,
        '-c', 'mcp_servers.ambercast.bearer_token_env_var=AMBERCAST_MCP_BEARER_TOKEN',
        '-c', 'mcp_servers.ambercast.required=true',
        '-c', `mcp_servers.ambercast.enabled_tools=${JSON.stringify(CODEX_APPROVED_TOOLS)}`,
        ...CODEX_APPROVED_TOOLS.flatMap((tool) => ['-c', `mcp_servers.ambercast.tools.${tool}.approval_mode="approve"`]),
        '--output-schema', schemaPath, '-o', outputPath, '-',
      ],
      env: { AMBERCAST_MCP_BEARER_TOKEN: token },
      cleanup: async () => rm(directory, { recursive: true, force: true }),
      readFinalOutcome: async (runResult) => {
        try {
          return parseFinalOutcome(await readFile(outputPath, 'utf8'));
        } catch (error) {
          attachChildProcess(error, runResult);
          throw error;
        }
      },
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
