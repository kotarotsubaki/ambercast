import { access, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { LOCAL_FILE_READ_DISABLED, splitLocalFileReadOverrides } from '../../../../support/provider-no-file-read.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildCodexInvocation } from '#adapters/ai/agentic/codex-invocation.js';

const fsMocks = vi.hoisted(() => ({
  mkdtemp: vi.fn(),
  rm: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  mkdtemp: fsMocks.mkdtemp,
  rm: fsMocks.rm,
  writeFile: fsMocks.writeFile,
}));

beforeEach(async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  fsMocks.mkdtemp.mockImplementation(actual.mkdtemp);
  fsMocks.rm.mockImplementation(actual.rm);
  fsMocks.writeFile.mockImplementation(actual.writeFile);
});

afterEach(() => vi.clearAllMocks());

function paths(args: readonly string[]): { readonly schemaPath: string; readonly outputPath: string } {
  const schemaPath = args[args.indexOf('--output-schema') + 1];
  const outputPath = args[args.indexOf('-o') + 1];
  if (schemaPath === undefined || outputPath === undefined) throw new Error('Expected Codex artifact paths.');
  return { schemaPath, outputPath };
}

describe('buildCodexInvocation', () => {
  describe('per-tool MCP approval (#761)', () => {
    // Independent of production code on purpose: a derived expectation would follow a regression.
    const EXPECTED_TOOLS = ['ambercast_perform', 'ambercast_evaluate_assert', 'ambercast_snapshot'];

    function overrides(args: readonly string[]): string[] {
      return args.flatMap((arg, index) => (args[index - 1] === '-c' ? [arg] : []));
    }

    async function build(): Promise<{ args: readonly string[]; overrides: string[]; cleanup: () => Promise<void> }> {
      const invocation = await buildCodexInvocation('http://127.0.0.1:4312/mcp', 'test-token');
      return { args: invocation.args, overrides: overrides(invocation.args), cleanup: invocation.cleanup };
    }

    function enabledTools(list: readonly string[]): string[] {
      const entries = list.filter((value) => value.startsWith('mcp_servers.ambercast.enabled_tools='));
      expect(entries).toHaveLength(1);
      return JSON.parse((entries[0] as string).slice('mcp_servers.ambercast.enabled_tools='.length)) as string[];
    }

    function approvedTools(list: readonly string[]): string[] {
      return list.flatMap((value) => {
        const match = /^mcp_servers\.ambercast\.tools\.([^.]+)\.approval_mode="approve"$/.exec(value);
        return match === null ? [] : [match[1] as string];
      });
    }

    it('approves exactly the enabled tools, one override each, with no duplicates', async () => {
      const built = await build();
      try {
        const enabled = enabledTools(built.overrides);
        const approved = approvedTools(built.overrides);
        expect(enabled).toHaveLength(3);
        expect(new Set(enabled).size).toBe(3);
        expect(approved).toHaveLength(3);
        expect(new Set(approved).size).toBe(3);
        expect([...enabled].sort()).toEqual([...EXPECTED_TOOLS].sort());
        expect([...approved].sort()).toEqual([...enabled].sort());
      } finally { await built.cleanup(); }
    });

    it('touches no other server, tool, or approval setting', async () => {
      const built = await build();
      try {
        const approvalRelated = built.overrides.filter((value) => /approval|annotation|read_only|readonly/i.test(value));
        expect(approvalRelated.sort()).toEqual(EXPECTED_TOOLS.map(
          (name) => `mcp_servers.ambercast.tools.${name}.approval_mode="approve"`,
        ).sort());
        expect(built.overrides.filter((value) => !LOCAL_FILE_READ_DISABLED.includes(value)).every((value) => value.startsWith('mcp_servers.ambercast.'))).toBe(true);
        expect(built.overrides.some((value) => /^mcp_servers\.ambercast\.(default_tools_)?approval_mode=/.test(value))).toBe(false);
        expect(built.overrides.some((value) => value.includes('ambercast_perform') && /read_?only/i.test(value))).toBe(false);
      } finally { await built.cleanup(); }
    });

    it('keeps the local-file-read overrides alongside the per-tool approvals', async () => {
      const built = await build();
      try {
        for (const value of LOCAL_FILE_READ_DISABLED) {
          expect(built.args.filter((arg) => arg === value)).toHaveLength(1);
          expect(built.args[built.args.indexOf(value) - 1]).toBe('-c');
        }
        for (const name of EXPECTED_TOOLS) {
          const value = `mcp_servers.ambercast.tools.${name}.approval_mode="approve"`;
          expect(built.args.filter((arg) => arg === value)).toHaveLength(1);
          expect(built.overrides.filter((override) => override === value)).toHaveLength(1);
        }
      } finally { await built.cleanup(); }
    });

    it('keeps the sandbox and isolation flags and never puts the token in argv', async () => {
      const built = await build();
      try {
        expect(built.args.slice(0, 7)).toEqual([
          'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ignore-user-config', '--strict-config', '-c',
        ]);
        expect(built.args.filter((arg) => arg === '--sandbox')).toHaveLength(1);
        expect(built.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
        expect(built.args.join(' ')).not.toContain('test-token');
      } finally { await built.cleanup(); }
    });
  });

  it('TEST-B15 retains exit-zero stderr privately when the final-output file is unreadable', async () => {
    const invocation = await buildCodexInvocation('http://127.0.0.1:4312/mcp', 'test-token');
    try {
      let rejection: unknown;
      try { await invocation.readFinalOutcome({ outcome: 'exited', stdout: '', stderr: 'PRIVATE_CHILD_STDERR', exitCode: 0 }); }
      catch (error) { rejection = error; }
      expect(rejection).toBeInstanceOf(Error);
      const privateDiagnostics = Object.values(Object.getOwnPropertyDescriptors(rejection))
        .filter(({ enumerable }) => enumerable === false).map(({ value }) => value);
      expect(JSON.stringify(privateDiagnostics)).toContain('PRIVATE_CHILD_STDERR');
      expect(JSON.stringify(privateDiagnostics)).toContain('0');
      expect(JSON.stringify(rejection)).not.toContain('PRIVATE_CHILD_STDERR');
    } finally { await invocation.cleanup(); }
  });
  it('uses the isolated MCP configuration, puts its token in env, and reads the output file', async () => {
    const token = 'test-token';
    const invocation = await buildCodexInvocation('http://127.0.0.1:4312/mcp', token);
    const { schemaPath, outputPath } = paths(invocation.args);

    try {
      expect(invocation.command).toBe('codex');
      const split = splitLocalFileReadOverrides(invocation.args);
      expect(split.counts).toEqual(LOCAL_FILE_READ_DISABLED.map(() => 1));
      expect(split.precededByC).toBe(true);
      const originalArgs = split.rest;
      expect(originalArgs).toEqual([
        'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ignore-user-config', '--strict-config',
        '-c', 'mcp_servers.ambercast.url=http://127.0.0.1:4312/mcp',
        '-c', 'mcp_servers.ambercast.bearer_token_env_var=AMBERCAST_MCP_BEARER_TOKEN',
        '-c', 'mcp_servers.ambercast.required=true',
        '-c', 'mcp_servers.ambercast.enabled_tools=["ambercast_perform","ambercast_evaluate_assert","ambercast_snapshot"]',
        '-c', 'mcp_servers.ambercast.tools.ambercast_perform.approval_mode="approve"',
        '-c', 'mcp_servers.ambercast.tools.ambercast_evaluate_assert.approval_mode="approve"',
        '-c', 'mcp_servers.ambercast.tools.ambercast_snapshot.approval_mode="approve"',
        '--output-schema', schemaPath, '-o', outputPath, '-',
      ]);
      expect(invocation.args.join(' ')).not.toContain(token);
      expect(invocation.env).toEqual({ AMBERCAST_MCP_BEARER_TOKEN: token });
      expect(JSON.parse(await readFile(schemaPath, 'utf8'))).toMatchObject({
        type: 'object', required: ['outcome'], additionalProperties: false,
      });
      await writeFile(outputPath, '{"outcome":"failure"}');
      await expect(invocation.readFinalOutcome({
        outcome: 'exited', stdout: '', stderr: '', exitCode: 0,
      })).resolves.toEqual({ outcome: 'failure' });
    } finally {
      await invocation.cleanup();
    }

    await expect(access(schemaPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(outputPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(dirname(schemaPath))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects output that violates the strict final-outcome schema', async () => {
    const invocation = await buildCodexInvocation('http://127.0.0.1:4312/mcp', 'test-token');
    const { outputPath } = paths(invocation.args);

    try {
      await writeFile(outputPath, '{"outcome":"success","extra":true}');
      await expect(invocation.readFinalOutcome({
        outcome: 'exited', stdout: '', stderr: '', exitCode: 0,
      })).rejects.toThrow();
    } finally {
      await invocation.cleanup();
    }
  });

  it('removes a partially created directory and preserves the setup error', async () => {
    const error = new Error('cannot write response schema');
    fsMocks.mkdtemp.mockResolvedValue('/tmp/ambercast-codex-partial');
    fsMocks.writeFile.mockRejectedValueOnce(error);
    fsMocks.rm.mockResolvedValue(undefined);

    await expect(buildCodexInvocation('http://127.0.0.1:4312/mcp', 'test-token')).rejects.toBe(error);
    expect(fsMocks.rm).toHaveBeenCalledWith('/tmp/ambercast-codex-partial', { recursive: true, force: true });
  });
});
