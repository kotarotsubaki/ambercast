import { readFileSync } from 'node:fs';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { REPORT_SCHEMA_VERSION, ReportEnvelope, ReportError } from '#report/schema.js';
import { finalizeReportEnvelope } from '#usecases/report-finalization.js';
import { loginGroundingChange, loginReplacement, noAcceptedRepair, unavailableAppliedRepair } from '../support/repair-proposal-fixtures.js';
import type { GenerateCommandInput, GenerateCommandOutput } from '#runtime/generate-command.js';
import type { CheckCommandInput } from '#runtime/check-command.js';
import type { HealCommandInput } from '#runtime/heal-command.js';
import type { InitCommandOutput } from '#runtime/init-command.js';
import { createInitConfirmationReader } from '#adapters/system/init-confirmation-reader.js';
import { ConfigInvalidError } from '#core/errors/config-invalid-error.js';
import type { ViewPlan } from '#runtime/view-command.js';
import type { StorageAdapter } from '#ports/storage.js';

const runGenerateCommand = vi.hoisted(() => vi.fn());
const runRunCommand = vi.hoisted(() => vi.fn());
const runCheckCommand = vi.hoisted(() => vi.fn());
const runHealCommand = vi.hoisted(() => vi.fn());
const runInitCommand = vi.hoisted(() => vi.fn());
const prepareViewCommand = vi.hoisted(() => vi.fn());
const startLocalReportServer = vi.hoisted(() => vi.fn());
const runMcpCommand = vi.hoisted(() => vi.fn());
vi.mock('#runtime/generate-command.js', () => ({ runGenerateCommand }));
vi.mock('#runtime/run-command.js', () => ({ runRunCommand }));
vi.mock('#runtime/check-command.js', () => ({ runCheckCommand }));
vi.mock('#runtime/heal-command.js', () => ({ runHealCommand }));
vi.mock('#runtime/init-command.js', () => ({ runInitCommand }));
vi.mock('#runtime/view-command.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('#runtime/view-command.js')>(),
  prepareViewCommand,
}));
vi.mock('#adapters/http/local-report-server.js', () => ({ startLocalReportServer }));
vi.mock('#runtime/mcp-command.js', () => ({ runMcpCommand }));

import { ERROR_DETAILS_KEY_ORDER, main, renderHumanReport, REPORT_PERSISTENCE_FAILED_WARNING } from '../../src/cli/main.js';
import { GroundingUnresolvedError } from '#core/errors/grounding-unresolved-error.js';
import { reportError } from '#report/error-mapping.js';
import { groundingHints } from '../support/grounding-hints.js';
import { assertDiagnosable } from '../support/report-assertions.js';
import { ERROR_DETAILS_KEY_ORDER as SHARED_ERROR_DETAILS_KEY_ORDER } from '../../src/core/report-format/error-details.js';
import { CAUSE_NAMES } from './report/cause-name-fixtures.js';
import { STORAGE_STATE_DIAGNOSTICS, STORAGE_STATE_WARNING_TEXT } from '../support/storage-state-report-contract.js';

describe('issue 754 saved-state human report', () => {
  it('pins the shared detail order independently of rendering', () => {
    expect(ERROR_DETAILS_KEY_ORDER.STORAGE_STATE_INVALID).toEqual(['target', 'reason']);
  });
  it.each(STORAGE_STATE_DIAGNOSTICS)('renders $reason with fixed hint and target before reason', ({ reason, message, hint }) => {
    const errors = [{ scope: 'case', caseId: 'case-a', kind: 'usage', code: 'STORAGE_STATE_INVALID',
      message, hint, details: { reason, target: 'member' } }];
    expect(renderHumanReport({ ...RUN_ENVELOPE, errors } as never, false)).toBe(
      `error STORAGE_STATE_INVALID [case-a]: ${message}\n  hint: ${hint}\n  details: target=member; reason=${reason}\n`);
  });
  it.each(['failed', 'error'])('renders the fixed warning for a %s run', status => {
    const results = [{ id: 'case-a', file: 'case.test.md', status, planFile: 'case.ambercast.plan.json',
      steps: [], sessions: {}, durationMs: 1, aiCalls: 0, explanation: 'Case stopped.',
      warnings: [{ kind: 'storage-state-unverified', target: 'member' }] }];
    expect(renderHumanReport({ ...RUN_ENVELOPE, results } as never, false)).toBe(
      `${status} case.test.md\n  warning: ${STORAGE_STATE_WARNING_TEXT}\n`);
  });
  it('renders replacement tokens literally in the warning', () => {
    const target = "member$&$$$`$'";
    const results = [{ file: 'case.test.md', status: 'failed',
      warnings: [{ kind: 'storage-state-unverified', target }] }];
    expect(renderHumanReport({ ...RUN_ENVELOPE, results } as never, false)).toBe(
      'failed case.test.md\n  warning: ' + STORAGE_STATE_WARNING_TEXT.replace('member', () => target) + '\n');
  });

  it.each(['generate', 'heal'])('does not display the run-only warning on %s', command => {
    const base = command === 'heal' ? HEAL_ENVELOPE : ENVELOPE;
    const status = command === 'heal' ? 'completed' : 'generated';
    const results = [{ id: 'case-a', file: 'case.test.md', status,
      warnings: [{ kind: 'storage-state-unverified', target: 'member' }] }];
    expect(renderHumanReport({ ...base, results } as never, false)).toBe(`${status} case.test.md\n`);
  });
});

describe('human replay readiness guidance', () => {
  const unresolved = { status: 'not-ready', reason: 'steps-unresolved', steps: [{ id: 'submit', reason: 'no-entry' }] } as const;
  function renderRun(status: 'passed' | 'failed' | 'error', replayReadiness: unknown, file = 'login.test.md') {
    return renderHumanReport({ ...RUN_ENVELOPE, results: [{
      id: file, file, planFile: 'login.ambercast.plan.json', status,
      durationMs: 0, steps: [], sessions: {}, explanation: 'Replay finished.', replayReadiness,
    }] } as never, false);
  }
  function renderCheck(replayReadiness: unknown, file = 'login.test.md', status = 'fresh') {
    return renderHumanReport({ ...CHECK_ENVELOPE, results: [{
      id: file, file, planFile: 'login.ambercast.plan.json', status, reason: 'Checked.', replayReadiness,
    }] } as never, false);
  }

  it.each(['grounding-missing', 'grounding-invalid', 'grounding-stale', 'grounding-unreadable', 'steps-unresolved'] as const)(
    'TEST-READY-4 prints exactly one rerun line for a passed run with %s', (reason) => {
      const readiness = reason === 'steps-unresolved' ? unresolved : { status: 'not-ready', reason };
      expect(renderRun('passed', readiness)).toBe('passed login.test.md\n  replay: not ready (run "ambercast run --resolve --update-cache login.test.md")\n');
    },
  );
  it.each([
    { status: 'not-ready', reason: 'grounding-missing' }, unresolved,
  ])('TEST-READY-4 explains disallowed write-back once for $reason', readiness => {
    expect(renderRun('passed', { ...readiness, unsavedReason: 'write-back-not-allowed' })).toBe(
      'passed login.test.md\n  replay: not ready (the grounding was not saved; rerun with --update-cache)\n',
    );
  });
  it.each(['failed', 'error'] as const)('TEST-READY-4 omits guidance for a %s run', status => {
    for (const readiness of [unresolved, { ...unresolved, unsavedReason: 'write-back-not-allowed' }]) {
      expect(renderRun(status, readiness)).toBe(`${status} login.test.md\n`);
    }
  });
  it('TEST-READY-4 omits guidance for a passed ready run and legacy results', () => {
    expect(renderRun('passed', { status: 'ready' })).toBe('passed login.test.md\n');
    expect(renderRun('passed', undefined)).toBe('passed login.test.md\n');
  });
  it.each([
    [['submit'], '1 step', 'submit'],
    [['second', 'first', 'last'], '3 steps', 'second, first, last'],
  ] as const)('TEST-READY-4 prints the exact check count and ordered IDs for %j', (ids, count, joined) => {
    expect(renderCheck({ ...unresolved, steps: ids.map(id => ({ id, reason: 'no-entry' })) })).toBe(
      `fresh login.test.md: Checked.\n  replay: not ready (${count} without usable grounding: ${joined}; run "ambercast run --resolve --update-cache login.test.md")\n`,
    );
  });
  it('TEST-READY-4 omits check guidance for ready, legacy and missing-grounding rows', () => {
    expect(renderCheck({ status: 'ready' })).toBe('fresh login.test.md: Checked.\n');
    expect(renderCheck(undefined)).toBe('fresh login.test.md: Checked.\n');
    expect(renderCheck(undefined, 'login.test.md', 'missing-grounding')).toBe('missing-grounding login.test.md: Checked.\n');
  });
  it('TEST-READY-4 escapes control characters in filenames and unresolved IDs without adding lines', () => {
    const file = 'unsafe\n\r\t\u001bname.test.md';
    const escapedFile = 'unsafe\\n\\r\\t\\u001bname.test.md';
    expect.soft(renderRun('passed', unresolved, file)).toBe(
      `passed ${escapedFile}\n  replay: not ready (run "ambercast run --resolve --update-cache ${escapedFile}")\n`,
    );
    expect(renderCheck({ ...unresolved, steps: [{ id: 'one\n\u001b', reason: 'no-entry' }, { id: 'two\r\t', reason: 'entry-mismatch' }] }, file)).toBe(
      `fresh ${escapedFile}: Checked.\n  replay: not ready (2 steps without usable grounding: one\\n\\u001b, two\\r\\t; run "ambercast run --resolve --update-cache ${escapedFile}")\n`,
    );
  });
});

describe('human assertion observation warnings', () => {
  const message = 'this assertion already held before the preceding actions ran, so it may not verify their effect';
  function render(ids: readonly string[], replayReadiness?: unknown) {
    return renderHumanReport({ ...RUN_ENVELOPE, results: [{
      id: 'login', file: 'login.test.md', planFile: 'login.ambercast.plan.json', status: 'passed',
      durationMs: 0, steps: [], sessions: {}, explanation: 'Replay finished.',
      warnings: ids.map(stepId => ({ kind: 'assert-held-before-actions', stepId })),
      ...(replayReadiness === undefined ? {} : { replayReadiness }),
    }] } as never, false);
  }

  it('TEST-WARN-8 prints each warning below its case in supplied plan order', () => {
    expect(render(['second', 'first'])).toBe(`passed login.test.md\n  warning: second: ${message}\n  warning: first: ${message}\n`);
    expect(render([])).toBe('passed login.test.md\n');
  });

  it('TEST-WARN-8 escapes control characters in assertion IDs without adding terminal lines', () => {
    expect(render(['assert\n\r\t\u001b\u007f\u0085'])).toBe(`passed login.test.md\n  warning: assert\\n\\r\\t\\u001b\\u007f\\u0085: ${message}\n`);
  });

  it('TEST-WARN-8 places ordered warnings before replay guidance on passed not-ready cases', () => {
    expect(render(['second', 'first'], { status: 'not-ready', reason: 'grounding-missing' })).toBe(
      `passed login.test.md\n  warning: second: ${message}\n  warning: first: ${message}\n  replay: not ready (run "ambercast run --resolve --update-cache login.test.md")\n`,
    );
  });
});

// SPEC-9: the captured v3 fixture still lists target selection for replay commands.
const expectedUsage = readFileSync(new URL('../fixtures/cli-usage.txt', import.meta.url), 'utf8')
  .replace('  --grep <pattern>  --target <name>  --headed', '  --grep <pattern>  --headed')
  .replace('Check options:\n  --target <name>  --allow-empty', 'Check options:\n  --allow-empty')
  .replace('  --dry-run  --yes, -y  --target <name>  --ai', '  --dry-run  --yes, -y  --ai');

class MemoryWritable extends Writable {
  chunks: string[] = [];

  override _write(chunk: Buffer | string, _encoding: string, callback: (error?: Error | null) => void): void {
    this.chunks.push(chunk.toString());
    callback();
  }

  get text(): string {
    return this.chunks.join('');
  }
}

const ENVELOPE = {
  schemaVersion: REPORT_SCHEMA_VERSION,
  command: 'generate' as const,
  startedAt: '2026-08-08T00:00:00Z',
  durationMs: 0,
  summary: { total: 1, passed: 1, failed: 0, errored: 0, skipped: 0 },
  errors: [],
  results: [{ id: 'login', file: 'login.test.md', status: 'listed' as const, dryRun: false as const }],
};

const RUN_ENVELOPE = {
  schemaVersion: REPORT_SCHEMA_VERSION,
  command: 'run' as const,
  startedAt: '2026-08-09T00:00:00Z',
  durationMs: 0,
  summary: { total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 },
  errors: [],
  results: [],
  reportPersistence: 'persisted' as const,
};

const CHECK_ENVELOPE = {
  schemaVersion: REPORT_SCHEMA_VERSION,
  command: 'check' as const,
  startedAt: '2026-08-17T00:00:00Z',
  durationMs: 0,
  summary: { total: 2, passed: 1, failed: 1, errored: 0, skipped: 0 },
  errors: [],
  results: [
    {
      id: 'fresh.test.md',
      file: 'fresh.test.md',
      planFile: 'fresh.ambercast.plan.json',
      status: 'fresh' as const,
      reason: 'The plan matches the current prompt and target.',
    },
    {
      id: 'stale.test.md',
      file: 'stale.test.md',
      planFile: 'stale.ambercast.plan.json',
      status: 'stale' as const,
      reason: 'The plan is stale for the current prompt or target.',
    },
  ],
};

const HEAL_ENVELOPE = {
  schemaVersion: REPORT_SCHEMA_VERSION,
  command: 'heal' as const,
  startedAt: '2026-08-25T00:00:00Z',
  durationMs: 0,
  summary: { total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 },
  errors: [],
  results: [],
};

const rawEnvelopeForFinalizedBoundary: Extract<ReportEnvelope, { command: 'generate' }> = ENVELOPE;
// @ts-expect-error An actual CLI command-output literal cannot cross the renderer boundary with a raw envelope.
const rawCommandOutput: GenerateCommandOutput = { exitCode: 0, envelope: rawEnvelopeForFinalizedBoundary };
type RendererParam = Parameters<typeof renderHumanReport>[0];
// @ts-expect-error The renderer's actual derived parameter type excludes raw envelopes.
const rawRendererArgument: RendererParam = rawEnvelopeForFinalizedBoundary;
void rawCommandOutput;
void rawRendererArgument;

let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;
let initialExitCode: typeof process.exitCode;

beforeEach(() => {
  initialExitCode = process.exitCode;
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = initialExitCode;
  cwdSpy?.mockRestore();
  cwdSpy = undefined;
  runGenerateCommand.mockReset();
  runRunCommand.mockReset();
  runCheckCommand.mockReset();
  runHealCommand.mockReset();
  runInitCommand.mockReset();
  prepareViewCommand.mockReset();
  startLocalReportServer.mockReset();
});

async function run(argv: readonly string[]) {
  const stdout = new MemoryWritable();
  const stderr = new MemoryWritable();

  await main(argv, stdout, stderr);

  return { stdout: stdout.text, stderr: stderr.text, exitCode: process.exitCode };
}

function createInitStorage(): StorageAdapter {
  const files = new Map<string, string>();
  const snapshot = (text: string) => ({ text, bytes: new TextEncoder().encode(text) });
  return {
    listDirectories: async () => [],
    realPath: async () => undefined,
    async readText(path) {
      const text = files.get(path);
      if (text === undefined) throw new Error(`missing ${path}`);
      return text;
    },
    async readTextSnapshot(path) {
      const text = files.get(path);
      if (text === undefined) throw new Error(`missing ${path}`);
      return snapshot(text);
    },
    async readTextSnapshotIfExists(path) {
      const text = files.get(path);
      return text === undefined ? null : snapshot(text);
    },
    async exists(path) { return files.has(path); },
    async updateTextExclusive(path, updater) {
      const next = await updater(files.get(path) ?? null);
      if (next !== null) files.set(path, next);
    },
    async writeText(path, content) { files.set(path, content); },
    async readBinary(path) {
      const text = files.get(path);
      if (text === undefined) throw new Error(`missing ${path}`);
      return new TextEncoder().encode(text);
    },
    async writeBinary(path, content) { files.set(path, new TextDecoder().decode(content)); },
    async listFiles() { return []; },
    async ensureDir() {},
  };
}

describe('main()', () => {
  describe('MCP shutdown exit boundary (TEST-A8)', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('exits once only after both empty-write callbacks complete for code 3', async () => {
      const callbacks: Array<() => void> = [];
      const stdout = new MemoryWritable();
      const stderr = new MemoryWritable();
      const write = (stream: MemoryWritable) => vi.spyOn(stream, 'write').mockImplementation(((_chunk: unknown, callback: () => void) => {
        callbacks.push(callback);
        return true;
      }) as typeof stream.write);
      write(stdout);
      write(stderr);
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      runMcpCommand.mockResolvedValueOnce(3);

      const running = main(['mcp'], stdout, stderr);
      await vi.waitFor(() => expect(callbacks).toHaveLength(2));
      expect(stdout.write).toHaveBeenCalledWith('', expect.any(Function));
      expect(stderr.write).toHaveBeenCalledWith('', expect.any(Function));
      callbacks[0]!();
      await Promise.resolve();
      expect(exit).not.toHaveBeenCalled();
      callbacks[1]!();
      await running;
      expect(exit).toHaveBeenCalledExactlyOnceWith(3);
    });

    it('exits after 1,000 ms when stdout never completes its empty write', async () => {
      vi.useFakeTimers();
      const stdout = new MemoryWritable();
      const stderr = new MemoryWritable();
      vi.spyOn(stdout, 'write').mockImplementation(((_chunk: unknown, _callback: () => void) => true) as typeof stdout.write);
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      runMcpCommand.mockResolvedValueOnce(3);
      const running = main(['mcp'], stdout, stderr);
      await vi.advanceTimersByTimeAsync(999);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await running;
      expect(exit).toHaveBeenCalledExactlyOnceWith(3);
    });

    it.each(['throw', 'callback-error'] as const)('exits when an empty write reports %s', async (failure) => {
      const stdout = new MemoryWritable();
      const stderr = new MemoryWritable();
      const failed = vi.spyOn(stdout, 'write');
      if (failure === 'throw') failed.mockImplementation((() => { throw new Error('closed'); }) as typeof stdout.write);
      else failed.mockImplementation(((_chunk: unknown, callback: (error?: Error) => void) => {
        callback(new Error('closed'));
        return false;
      }) as typeof stdout.write);
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      runMcpCommand.mockResolvedValueOnce(3);
      await main(['mcp'], stdout, stderr);
      expect(exit).toHaveBeenCalledExactlyOnceWith(3);
    });

    it.each([0, 2])('sets exitCode %i without explicit exit', async (code) => {
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      runMcpCommand.mockResolvedValueOnce(code);
      await main(['mcp'], new MemoryWritable(), new MemoryWritable());
      expect(exit).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(code);
    });
  });

  it('passes injected streams to the mcp command', async () => {
    const stdout = new MemoryWritable();
    const stderr = new MemoryWritable();
    runMcpCommand.mockResolvedValueOnce(0);

    await main(['mcp'], stdout, stderr);

    expect(runMcpCommand).toHaveBeenCalledWith(expect.objectContaining({ stdout, stderr, stdin: process.stdin }));
  });
  it('renders skipped rows as non-healthy without fabricating execution or inspection evidence', async () => {
    runCheckCommand.mockResolvedValue({
      exitCode: 3,
      envelope: {
        schemaVersion: REPORT_SCHEMA_VERSION, command: 'check', startedAt: '2026-08-17T00:00:00Z', durationMs: 0,
        summary: { total: 1, passed: 0, failed: 0, errored: 0, skipped: 1 },
        errors: [{ scope: 'run', kind: 'environment', code: 'INTERRUPTED', message: 'The command was interrupted before all discovered cases reached a terminal state.' }],
        results: [{ id: 'pending.test.md', file: 'pending.test.md', status: 'skipped' }],
      },
    } as never);

    const result = await run(['check', '--no-color']);

    expect(result.stdout).toContain('skipped pending.test.md');
    expect(result.stdout).not.toContain('fresh');
    expect(result.stdout).not.toContain('duration');
    expect(result.stdout).not.toContain('inspection');
    expect(result.exitCode).toBe(3);
  });

  it('renders the fixed orphan-grounding reason without exposing its artifact path', async () => {
    const artifactPath = '/workspace/tests/private/deleted.ambercast.grounding.json';
    runCheckCommand.mockResolvedValue({
      exitCode: 4,
      envelope: {
        schemaVersion: REPORT_SCHEMA_VERSION, command: 'check', startedAt: '2026-08-17T00:00:00Z', durationMs: 0,
        summary: { total: 1, passed: 0, failed: 1, errored: 0, skipped: 0 }, errors: [],
        results: [{ id: 'deleted.test.md', file: 'deleted.test.md', planFile: 'deleted.ambercast.plan.json', groundingFile: artifactPath, status: 'orphaned-grounding', reason: 'No corresponding test file exists for this grounding artifact.' }],
      },
    } as never);

    const result = await run(['check', '--no-color']);

    expect(result.stdout).toContain('No corresponding test file exists for this grounding artifact.');
    expect(result.stdout).not.toContain(artifactPath);
  });

  it('prints usage and exits 0 when no command is supplied', async () => {
    const result = await run([]);

    expect(result.stdout).toMatch(/usage/i);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
  });

  it('short-circuits top-level version and help before command lookup', async () => {
    const version = await run(['--version']);
    expect(version.stdout).toMatch(/^ambercast v\d+\.\d+\.\d+/);
    expect(version.exitCode).toBe(0);

    const help = await run(['--help']);
    expect(help.stdout).toMatch(/generate/);
    expect(help.exitCode).toBe(0);
    expect(runGenerateCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown command', ['unknown']],
    ['unknown flag even with JSON requested', ['generate', '--json', '--unknown']],
    ['missing target value', ['generate', '--target']],
    ['missing AI provider value', ['generate', '--ai']],
    ['missing config value', ['generate', '--config']],
    ['unsupported provider', ['generate', '--ai', 'other']],
  ] as const)('writes plain usage to stderr and exits 2 for %s', async (_description, argv) => {
    const result = await run(argv);

    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/usage|unknown|missing/i);
    expect(result.stderr.trim().startsWith('{')).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(runGenerateCommand).not.toHaveBeenCalled();
  });

  it('prints the escaped Stage 3 secret-set rejection hint directly after its heal row', () => {
    const rendered = renderHumanReport({
      ...HEAL_ENVELOPE,
      summary: { total: 1, passed: 0, failed: 1, errored: 0, skipped: 0 },
      results: [{
        id: 'unsafe\\nname.test.md', file: 'unsafe\nname.test.md', planFile: 'unsafe.ambercast.plan.json',
        status: 'completed', repairOutcome: 'unresolved', application: 'no-artifact-change', stopReason: 'settled',
        repairProposal: noAcceptedRepair,
        stage3Rejection: { reason: 'secret-set-changed', added: ['NEW'], removed: ['OLD'] },
        steps: [], explanation: 'unchanged', durationMs: 0,
      }],
    } as never, false);

    expect(rendered).toBe(
      'completed unsafe\\nname.test.md\n'
      + '  repair: unresolved, application: no-artifact-change, stopped: settled\n'
      + '  proposal: no change was accepted\n'
      + '  hint: 秘匿値の構成が変わった。ambercast generate --force unsafe\\nname.test.md で再生成し同意を取り直す\n',
    );
  });

  it('passes parsed list flags and literal paths to runtime then renders its human report', async () => {
    runGenerateCommand.mockResolvedValue({ exitCode: 0, envelope: ENVELOPE });

    const result = await run(['generate', 'login.test.md', '--list', '--no-color', '--config', 'ambercast.config.json']);

    expect(runGenerateCommand).toHaveBeenCalledWith(expect.objectContaining({
      files: ['login.test.md'], list: true, dryRun: false, force: false,
      configPathOverride: 'ambercast.config.json',
    }));
    expect(result.stdout).toContain('login.test.md');
    expect(result.stdout).not.toMatch(/\u001B\[/);
    expect(result.exitCode).toBe(0);
  });

  it.each([
    ['target', ['generate', '--target', 'web'], { target: 'web' }],
    ['Claude provider', ['generate', '--ai', 'claude'], { aiProviderOverride: 'claude' }],
    ['Codex provider', ['generate', '--ai', 'codex'], { aiProviderOverride: 'codex' }],
    ['force', ['generate', '--force'], { force: true }],
    ['allow-empty', ['generate', '--allow-empty'], { allowEmpty: true }],
  ] as const)('parses the documented generate %s flag', async (_description, argv, expectedInput) => {
    runGenerateCommand.mockResolvedValue({ exitCode: 0, envelope: ENVELOPE });

    await run(argv);

    expect(runGenerateCommand).toHaveBeenCalledWith(expect.objectContaining(expectedInput));
  });

  it('treats values after -- as literal paths, including option-shaped names', async () => {
    runGenerateCommand.mockResolvedValue({ exitCode: 0, envelope: ENVELOPE });

    await run(['generate', '--', '--not-an-option.test.md']);

    expect(runGenerateCommand).toHaveBeenCalledWith(expect.objectContaining({ files: ['--not-an-option.test.md'] }));
  });

  it('short-circuits command-local generate help before calling runtime', async () => {
    const result = await run(['generate', '--help']);

    expect(result.stdout).toMatch(/generate|usage/i);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
    expect(runGenerateCommand).not.toHaveBeenCalled();
  });

  it('passes the current working directory to runtime configuration selection', async () => {
    runGenerateCommand.mockResolvedValue({ exitCode: 0, envelope: ENVELOPE });
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/workspace/project');

    await run(['generate']);

    expect(runGenerateCommand).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/workspace/project' }));
  });

  it('forwards SIGINT through the runtime signal and removes both process listeners after completion', async () => {
    let receivedSignal: AbortSignal | undefined;
    const initialSigintListeners = process.listenerCount('SIGINT');
    const initialSigtermListeners = process.listenerCount('SIGTERM');
    runGenerateCommand.mockImplementation(async (commandInput: GenerateCommandInput) => {
      receivedSignal = commandInput.signal;
      process.emit('SIGINT');
      return { exitCode: 0, envelope: ENVELOPE };
    });

    await run(['generate']);

    expect(receivedSignal?.aborted).toBe(true);
    expect(process.listenerCount('SIGINT')).toBe(initialSigintListeners);
    expect(process.listenerCount('SIGTERM')).toBe(initialSigtermListeners);
  });

  it.each([
    { label: 'bare', argv: ['generate', '--strict'] },
    { label: 'json', argv: ['generate', '--strict', '--json'] },
    { label: 'dry-run', argv: ['generate', '--dry-run', '--strict'] },
  ])('TEST-8 rejects removed generate option before runtime composition ($label)', async ({ argv }) => {
    const result = await run(argv);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Unknown generate option: --strict.');
    expect(result.stderr).toContain(expectedUsage);
    expect(runGenerateCommand).not.toHaveBeenCalled();
  });

  it('writes exactly one valid JSON envelope for a parsed dry-run invocation', async () => {
    const envelope = {
      ...ENVELOPE,
      results: [{
        ...ENVELOPE.results[0],
        status: 'would-generate' as const,
        dryRun: true,
        planFile: 'login.ambercast.plan.json',
        ambiguities: [],
        secrets: [],
      }],
    };
    runGenerateCommand.mockResolvedValue({ exitCode: 1, envelope });

    const result = await run(['generate', '--dry-run', '--json']);

    expect(runGenerateCommand).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }));
    expect(runGenerateCommand.mock.calls[0]![0]).not.toHaveProperty('strict');
    expect(ReportEnvelope.safeParse(JSON.parse(result.stdout)).success).toBe(true);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(1);
  });

  it('keeps an unexpected runtime rejection inside the documented exit-code contract', async () => {
    runGenerateCommand.mockRejectedValue(new Error('unexpected test rejection'));

    const result = await run(['generate']);

    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('The generate command crashed unexpectedly (Error). Set AMBERCAST_DEBUG=1 to print the message and stack; they may contain sensitive data.\n');
    expect(result.exitCode).toBe(3);
  });

  it.each([
    ['an unlisted Error subclass', new (class CustomFailure extends Error {})('custom'), 'Error'],
    ['a non-Error value', { name: 'not trusted' }, 'Error'],
    ['a plain object with an allowlisted name', { name: 'TypeError' }, 'Error'],
  ] as const)('projects %s in the fixed crash line', async (_description, rejection, name) => {
    runGenerateCommand.mockRejectedValue(rejection);

    const result = await run(['generate']);

    expect(result.stderr).toBe(`The generate command crashed unexpectedly (${name}). Set AMBERCAST_DEBUG=1 to print the message and stack; they may contain sensitive data.\n`);
    expect(result.exitCode).toBe(3);
  });

  it.each(CAUSE_NAMES)('projects the allowlisted %s Error name in the fixed crash line', async (name) => {
    runGenerateCommand.mockRejectedValue(Object.assign(new Error('aborted'), { name }));

    const result = await run(['generate']);

    expect(result.stderr).toBe(`The generate command crashed unexpectedly (${name}). Set AMBERCAST_DEBUG=1 to print the message and stack; they may contain sensitive data.\n`);
  });

  it.each([undefined, '', '0', 'false'] as const)('suppresses crash message and stack when AMBERCAST_DEBUG is %j', async (debug) => {
    if (debug === undefined) delete process.env.AMBERCAST_DEBUG;
    else process.env.AMBERCAST_DEBUG = debug;
    runGenerateCommand.mockRejectedValue(new Error('sensitive message'));

    const result = await run(['generate']);

    expect(result.stderr).not.toContain('sensitive message');
    expect(result.stderr).not.toContain('cause message:');
    delete process.env.AMBERCAST_DEBUG;
  });

  it.each(['FALSE', 'no', '1'] as const)('prints crash message and stack when AMBERCAST_DEBUG is active for %s', async (debug) => {
    process.env.AMBERCAST_DEBUG = debug;
    runGenerateCommand.mockRejectedValue(new Error('sensitive message'));

    const result = await run(['generate']);

    expect(result.stderr).toContain('cause message: sensitive message');
    expect(result.stderr).toContain('Error: sensitive message');
    delete process.env.AMBERCAST_DEBUG;
  });

  it('escapes terminal controls in active-debug crash diagnostics while preserving stack newlines', async () => {
    process.env.AMBERCAST_DEBUG = '1';
    const error = new Error('unsafe\u001b[31m message');
    error.stack = 'first\u001b[31m line\nsecond\u009b31m line';
    runGenerateCommand.mockRejectedValue(error);

    const result = await run(['generate']);

    expect(result.stderr).toContain('cause message: unsafe\\u001b[31m message\n');
    expect(result.stderr).toContain('cause stack:\nfirst\\u001b[31m line\nsecond\\u009b31m line\n');
    expect(result.stderr).not.toContain('\u001b');
    expect(result.stderr).not.toContain('\u009b');
    delete process.env.AMBERCAST_DEBUG;
  });

  it('does not crash again when a caught value throws from diagnostic getters', async () => {
    const hostile = new Proxy({}, {
      get() { throw new Error('getter failure'); },
    });
    runGenerateCommand.mockRejectedValue(hostile);

    const result = await run(['generate']);

    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain('crashed unexpectedly (Error)');
  });

  it('omits hostile crash message and stack values independently when debug is active', async () => {
    process.env.AMBERCAST_DEBUG = '1';
    const hostile = new Proxy({}, { get() { throw new Error('getter failure'); } });
    runGenerateCommand.mockRejectedValue(hostile);

    const result = await run(['generate']);

    expect(result.exitCode).toBe(3);
    expect(result.stderr).toBe('The generate command crashed unexpectedly (Error). Set AMBERCAST_DEBUG=1 to print the message and stack; they may contain sensitive data.\n');
    delete process.env.AMBERCAST_DEBUG;
  });

  it('passes every documented run argument to runtime and renders JSON output', async () => {
    runRunCommand.mockResolvedValue({ exitCode: 0, envelope: RUN_ENVELOPE });

    const result = await run([
      'run',
      'login.test.md',
      'checkout.test.md',
      '--grep',
      'login|checkout',
      '--headed',
      '--json',
      '--resolve',
      '--update-cache',
      '--stale',
      'regenerate',
      '--ai',
      'claude',
    ]);

    expect(runRunCommand).toHaveBeenCalledWith(expect.objectContaining({
      files: ['login.test.md', 'checkout.test.md'],
      grep: expect.any(RegExp),
      headed: true,
      resolve: true,
      updateCache: true,
      stale: 'regenerate',
      aiProviderOverride: 'claude',
    }));
    const commandInput = runRunCommand.mock.calls[0]?.[0] as { grep?: RegExp };
    expect(commandInput.grep).toEqual(/login|checkout/);
    expect(JSON.parse(result.stdout)).toEqual(RUN_ENVELOPE);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
  });

  it('accepts Codex as a run provider override', async () => {
    runRunCommand.mockResolvedValue({ exitCode: 0, envelope: RUN_ENVELOPE });

    await run(['run', '--ai', 'codex']);

    expect(runRunCommand).toHaveBeenCalledWith(expect.objectContaining({ aiProviderOverride: 'codex' }));
  });

  it.each([
    ['JSON', ['run', '--json']],
    ['human-rendered', ['run', '--no-color']],
  ] as const)('writes the fixed persistence warning for a failed %s run', async (_mode, argv) => {
    runRunCommand.mockResolvedValue({
      exitCode: 3,
      envelope: { ...RUN_ENVELOPE, reportPersistence: 'failed' as const },
    });

    const result = await run(argv);

    expect(result.stderr).toBe(`${REPORT_PERSISTENCE_FAILED_WARNING}\n`);
    expect(result.stderr).not.toContain('/workspace');
    expect(result.stderr).not.toContain('disk full');
  });

  it.each(['persisted', 'not-attempted'] as const)('omits the persistence warning for a %s run', async (reportPersistence) => {
    runRunCommand.mockResolvedValue({
      exitCode: 0,
      envelope: { ...RUN_ENVELOPE, reportPersistence },
    });

    const result = await run(['run', '--json']);

    expect(result.stderr).not.toContain(REPORT_PERSISTENCE_FAILED_WARNING);
  });

  it('accepts fail as an explicit run stale policy', async () => {
    runRunCommand.mockResolvedValue({ exitCode: 0, envelope: RUN_ENVELOPE });

    await run(['run', '--stale', 'fail']);

    expect(runRunCommand).toHaveBeenCalledWith(expect.objectContaining({ stale: 'fail', updateCache: false }));
  });

  it('renders --update-cache in the actual usage text', async () => {
    const result = await run(['--help']);

    expect(result.stdout).toContain('--update-cache');
  });

  it.each(['generate', 'check'] as const)('rejects --update-cache for %s before runtime composition', async (command) => {
    const result = await run([command, '--update-cache']);

    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(`Unknown ${command} option: --update-cache.`);
    expect(result.exitCode).toBe(2);
    if (command === 'generate') {
      expect(runGenerateCommand).not.toHaveBeenCalled();
    } else {
      expect(runCheckCommand).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['allow-empty', ['run', '--allow-empty'], { allowEmpty: true, list: false }],
    ['list', ['run', '--list'], { allowEmpty: false, list: true }],
    ['allow-empty and list', ['run', '--allow-empty', '--list'], { allowEmpty: true, list: true }],
  ] as const)('parses the run %s flag combination', async (_description, argv, expectedInput) => {
    runRunCommand.mockResolvedValue({ exitCode: 0, envelope: RUN_ENVELOPE });

    await run(argv);

    expect(runRunCommand).toHaveBeenCalledWith(expect.objectContaining(expectedInput));
  });

  it('disables ANSI styling for human run output with --no-color', async () => {
    runRunCommand.mockResolvedValue({
      exitCode: 1,
      envelope: { ...RUN_ENVELOPE, results: [{ file: 'login.test.md', status: 'failed' }] },
    });

    const result = await run(['run', '--no-color']);

    expect(runRunCommand).toHaveBeenCalledOnce();
    expect(result.stdout).toContain('failed login.test.md');
    expect(result.stdout).not.toMatch(/\u001B\[/);
  });

  it('treats values after -- as literal paths, including option-shaped names', async () => {
    runRunCommand.mockResolvedValue({ exitCode: 0, envelope: RUN_ENVELOPE });

    await run(['run', '--', '--not-an-option.test.md']);

    expect(runRunCommand).toHaveBeenCalledWith(expect.objectContaining({ files: ['--not-an-option.test.md'] }));
  });

  it.each([
    ['unknown run flag even with JSON requested', ['run', '--json', '--unknown']],
    ['removed cache-only run flag', ['run', '--cache-only']],
    ['missing grep value', ['run', '--grep']],
    ['missing target value', ['run', '--target']],
    ['missing stale value', ['run', '--stale']],
    ['missing AI provider value', ['run', '--ai']],
    ['unsupported provider', ['run', '--ai', 'other']],
  ] as const)('writes plain usage to stderr and exits 2 for %s', async (_description, argv) => {
    const result = await run(argv);

    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/usage|unknown|missing|must be/i);
    expect(result.stderr.trim().startsWith('{')).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(runRunCommand).not.toHaveBeenCalled();
  });

  it('parses --resolve as an explicit opt-in and defaults it to false', async () => {
    runRunCommand.mockResolvedValue({ exitCode: 0, envelope: RUN_ENVELOPE });

    await run(['run']);
    await run(['run', '--resolve']);

    expect(runRunCommand.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ resolve: false }));
    expect(runRunCommand.mock.calls[1]?.[0]).toEqual(expect.objectContaining({ resolve: true }));
  });

  it('rejects a malformed run grep pattern before command composition', async () => {
    const result = await run(['run', '--json', '--grep', '[']);

    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/grep.*valid regular expression/i);
    expect(result.stderr.trim().startsWith('{')).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(runRunCommand).not.toHaveBeenCalled();
  });

  it('rejects an unsupported run stale policy as a parse-usage error', async () => {
    const result = await run(['run', '--stale', 'other']);

    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/stale.*fail.*regenerate/i);
    expect(result.stderr.trim().startsWith('{')).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(runRunCommand).not.toHaveBeenCalled();
  });

  it('short-circuits command-local run help before calling runtime', async () => {
    const result = await run(['run', '--help']);

    expect(result.stdout).toMatch(/run \[files\.\.\.\].*replay deterministic plans/i);
    const runOptions = result.stdout.slice(result.stdout.indexOf('Run options:'), result.stdout.indexOf('Check options:'));
    expect(runOptions).toContain('--stale <fail>');
    expect(runOptions).toContain('--no-color');
    expect(runOptions).not.toContain('--stale <fail|regenerate>');
    expect(runOptions).toContain('--ai <claude|codex>');
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
    expect(runRunCommand).not.toHaveBeenCalled();
  });

  it('documents --allow-empty and --list in run usage text', async () => {
    const result = await run(['run', '--help']);
    const runOptions = result.stdout.slice(result.stdout.indexOf('Run options:'));

    expect(runOptions).toContain('--allow-empty');
    expect(runOptions).toContain('--list');
  });

  it('passes check positionals and every supported flag to runtime', async () => {
    runCheckCommand.mockResolvedValue({ exitCode: 4, envelope: CHECK_ENVELOPE });

    await run([
      'check',
      'login.test.md',
      'checkout.test.md',
      '--allow-empty',
      '--list',
      '--json',
      '--config',
      'ambercast.config.json',
      '--no-color',
    ]);

    expect(runCheckCommand).toHaveBeenCalledWith(expect.objectContaining({
      files: ['login.test.md', 'checkout.test.md'],
      allowEmpty: true,
      list: true,
      configPathOverride: 'ambercast.config.json',
    }));
  });

  it('treats option-shaped check paths after -- as literal positionals', async () => {
    runCheckCommand.mockResolvedValue({ exitCode: 0, envelope: CHECK_ENVELOPE });

    await run(['check', '--', '--literal.test.md']);

    expect(runCheckCommand).toHaveBeenCalledWith(expect.objectContaining({ files: ['--literal.test.md'] }));
  });

  it('rejects an unknown check flag before runtime composition', async () => {
    const result = await run(['check', '--unknown']);

    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Unknown check option: --unknown.');
    expect(result.exitCode).toBe(2);
    expect(runCheckCommand).not.toHaveBeenCalled();
  });

  it.each([
    '--strict',
    '--force',
    '--dry-run',
    '--ai',
    '--grep',
    '--headed',
    '--cache-only',
    '--stale',
    '--update-cache',
  ] as const)('rejects the generate/run-only %s flag before runtime composition', async (flag) => {
    const result = await run(['check', flag]);

    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(`Unknown check option: ${flag}.`);
    expect(result.exitCode).toBe(2);
    expect(runCheckCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['config', ['check', '--config']],
  ] as const)('rejects a check %s flag missing its value before runtime composition', async (_name, argv) => {
    const result = await run(argv);

    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(`Missing value for --${_name}.`);
    expect(result.exitCode).toBe(2);
    expect(runCheckCommand).not.toHaveBeenCalled();
  });

  it('short-circuits check help before runtime composition', async () => {
    const result = await run(['check', '--help']);

    expect(result.stdout).toMatch(/check \[files\.\.\.\].*check plan freshness/i);
    expect(result.stdout).toContain('Check options:');
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
    expect(runCheckCommand).not.toHaveBeenCalled();
  });

  it('dispatches check to runtime and renders exactly one JSON check envelope', async () => {
    runCheckCommand.mockResolvedValue({ exitCode: 4, envelope: CHECK_ENVELOPE });

    const result = await run(['check', '--json']);

    expect(runCheckCommand).toHaveBeenCalledOnce();
    expect(ReportEnvelope.parse(JSON.parse(result.stdout))).toEqual(CHECK_ENVELOPE);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(4);
  });

  it('renders fresh green and non-fresh non-green check rows with their reasons', async () => {
    runCheckCommand.mockResolvedValue({ exitCode: 4, envelope: CHECK_ENVELOPE });

    const result = await run(['check']);

    expect(result.stdout).toContain('\u001B[32mfresh\u001B[0m fresh.test.md: The plan matches the current prompt and target.');
    expect(result.stdout).toContain('\u001B[31mstale\u001B[0m stale.test.md: The plan is stale for the current prompt or target.');
    expect(result.exitCode).toBe(4);
  });

  it('renders the uncommitted grounding waiver as a healthy green check row', async () => {
    runCheckCommand.mockResolvedValue({
      exitCode: 0,
      envelope: {
        ...CHECK_ENVELOPE,
        summary: { total: 1, passed: 1, failed: 0, errored: 0, skipped: 0 },
        results: [{
          id: 'fresh.test.md', file: 'fresh.test.md', planFile: 'fresh.ambercast.plan.json',
          status: 'fresh-without-grounding',
          reason: "The plan is fresh; a grounding cache is not required by this project's repository policy.",
        }],
      },
    } as never);

    const result = await run(['check']);

    expect(result.stdout).toContain('\u001B[32mfresh-without-grounding\u001B[0m fresh.test.md');
    expect(result.exitCode).toBe(0);
  });

  it('passes a check runtime exit code through unchanged', async () => {
    runCheckCommand.mockResolvedValue({ exitCode: 3, envelope: { ...CHECK_ENVELOPE, errors: [{
      scope: 'case', kind: 'environment', code: 'FS_IO_ERROR', caseId: 'broken.test.md', message: 'read failed',
    }] } });

    const result = await run(['check', '--no-color']);

    expect(runCheckCommand).toHaveBeenCalledWith(expect.objectContaining({
      allowEmpty: false,
      list: false,
    } satisfies Partial<CheckCommandInput>));
    expect(result.stdout).not.toContain('\u001B[');
    expect(result.exitCode).toBe(3);
  });

  it.each([
    ['dry-run', ['heal', '--dry-run'], { dryRun: true }],
    ['Claude provider', ['heal', '--ai', 'claude'], { aiProviderOverride: 'claude' }],
    ['Codex provider', ['heal', '--ai', 'codex'], { aiProviderOverride: 'codex' }],
    ['allow-empty', ['heal', '--allow-empty'], { allowEmpty: true }],
    ['list', ['heal', '--list'], { list: true }],
  ] as const)('parses the documented heal %s flag', async (_description, argv, expectedInput) => {
    runHealCommand.mockResolvedValue({ exitCode: 0, envelope: HEAL_ENVELOPE });

    await run(argv);

    expect(runHealCommand).toHaveBeenCalledWith(expect.objectContaining(expectedInput));
  });

  it('treats --yes and -y as interchangeable through the real heal parser', async () => {
    runHealCommand.mockResolvedValue({ exitCode: 0, envelope: HEAL_ENVELOPE });

    await run(['heal', '--yes']);
    const longForm = runHealCommand.mock.calls[0]?.[0] as HealCommandInput;
    runHealCommand.mockClear();

    await run(['heal', '-y']);
    const shortForm = runHealCommand.mock.calls[0]?.[0] as HealCommandInput;

    expect(longForm).toMatchObject({ yes: true });
    expect(shortForm).toMatchObject({ yes: true });
    const { signal: _longSignal, stderr: _longStderr, ...longComparable } = longForm;
    const { signal: _shortSignal, stderr: _shortStderr, ...shortComparable } = shortForm;
    expect(shortComparable).toEqual(longComparable);
  });

  it('passes literal heal paths and option-shaped paths after -- to runtime', async () => {
    runHealCommand.mockResolvedValue({ exitCode: 0, envelope: HEAL_ENVELOPE });

    await run(['heal', 'login.test.md', 'checkout.test.md']);
    expect(runHealCommand).toHaveBeenLastCalledWith(expect.objectContaining({
      files: ['login.test.md', 'checkout.test.md'],
    }));

    await run(['heal', '--', '--not-an-option.test.md']);
    expect(runHealCommand).toHaveBeenLastCalledWith(expect.objectContaining({
      files: ['--not-an-option.test.md'],
    }));
  });

  it.each([
    ['unknown heal flag even with JSON requested', ['heal', '--json', '--unknown']],
    ['missing target value', ['heal', '--target']],
    ['missing AI provider value', ['heal', '--ai']],
    ['unsupported provider', ['heal', '--ai', 'other']],
  ] as const)('writes plain usage to stderr and exits 2 for %s', async (_description, argv) => {
    const result = await run(argv);

    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/usage|unknown|missing|must be/i);
    expect(result.stderr.trim().startsWith('{')).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(runHealCommand).not.toHaveBeenCalled();
  });

  it('short-circuits command-local heal help before calling runtime', async () => {
    const result = await run(['heal', '--help']);

    expect(result.stdout).toMatch(/heal \[files\.\.\.\].*repair deterministic plans/i);
    expect(result.stdout).toContain('--yes, -y');
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
    expect(runHealCommand).not.toHaveBeenCalled();
  });

  it('renders command-local init help from the fixture-backed usage contract', async () => {
    const output: InitCommandOutput = { outcome: 'declined', states: [], message: null, exitCode: 0 };
    runInitCommand.mockResolvedValue(output);

    const help = await run(['init', '--help']);
    expect(help.stdout).toBe(expectedUsage);
    expect(help.stderr).toBe('');
    expect(help.exitCode).toBe(0);
    expect(runInitCommand).not.toHaveBeenCalled();
  });

  it('prioritizes init help over later unsupported flags without calling runtime', async () => {
    const help = await run(['init', '--help', '--json']);

    expect(help.stdout).toBe(expectedUsage);
    expect(help.stderr).toBe('');
    expect(help.exitCode).toBe(0);
    expect(runInitCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['--json', ['init', '--json']],
    ['--config', ['init', '--config', 'x']],
    ['a positional argument', ['init', 'extra']],
    ['a positional argument after --', ['init', '--', 'x']],
    ['combined --dir syntax', ['init', '--dir=x']],
  ] as const)('rejects the unsupported init %s option with exit 2', async (_description, argv) => {
    const result = await run(argv);

    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Unknown init option');
    expect(result.exitCode).toBe(2);
  });

  it('treats a bare -- as the separator and rejects the first following positional', async () => {
    runInitCommand.mockResolvedValue({ outcome: 'declined', states: [], message: null, exitCode: 0 });

    await expect(run(['init', '--'])).resolves.toMatchObject({ exitCode: 0 });
    expect(runInitCommand).toHaveBeenCalledOnce();

    const rejected = await run(['init', '--', '--json']);
    expect(rejected.stderr).toBe(`Unknown init option: --json.\n${expectedUsage}`);
    expect(rejected.exitCode).toBe(2);
  });

  it('uses the last --dir value and consumes an option-shaped --dir value literally', async () => {
    const output: InitCommandOutput = { outcome: 'declined', states: [], message: null, exitCode: 0 };
    runInitCommand.mockResolvedValue(output);

    await run(['init', '--dir', 'a', '--dir', 'b', '-y']);
    expect(runInitCommand).toHaveBeenLastCalledWith(expect.objectContaining({ dir: 'b', yes: true }));

    await run(['init', '--dir', '-y']);
    expect(runInitCommand).toHaveBeenLastCalledWith(expect.objectContaining({ dir: '-y', yes: false }));
  });

  it.each([
    ['rejected', { outcome: 'rejected', states: [], message: '--dir missing is not a directory.', exitCode: 2 }, '', '--dir missing is not a directory.\n', 2],
    ['declined', { outcome: 'declined', states: [], message: null, exitCode: 0 }, 'Nothing written.\n', '', 0],
    ['nothing-to-do', {
      outcome: 'nothing-to-do',
      states: [
        { path: 'ambercast.config.json', state: 'skipped' },
        { path: 'tests/ambercast/find-page.test.md', state: 'skipped' },
        { path: '.gitignore', state: 'skipped' },
        { path: 'AGENTS.md', state: 'skipped' },
      ], message: null, exitCode: 0,
    }, '  skipped       ambercast.config.json\n  skipped       tests/ambercast/find-page.test.md\n  skipped       .gitignore\n  skipped       AGENTS.md\nNothing to do.\n', '', 0],
    ['interrupted before apply', { outcome: 'interrupted', phase: 'pre-apply', states: [], message: 'init was interrupted before writing anything.', exitCode: 3 }, '', 'init was interrupted before writing anything.\n', 3],
    ['interrupted while applying', {
      outcome: 'interrupted', phase: 'applying',
      states: [
        { path: 'ambercast.config.json', state: 'written' },
        { path: 'tests/ambercast/find-page.test.md', state: 'not-attempted' },
        { path: '.gitignore', state: 'not-attempted' },
        { path: 'AGENTS.md', state: 'not-attempted' },
      ], message: 'init was interrupted; see the file list above.', exitCode: 3,
    }, '  written       ambercast.config.json\n  not-attempted tests/ambercast/find-page.test.md\n  not-attempted .gitignore\n  not-attempted AGENTS.md\n', 'init was interrupted; see the file list above.\n', 3],
    ['failed before apply', { outcome: 'failed', phase: 'pre-apply', states: [], message: 'init could not read AGENTS.md: denied', exitCode: 3 }, '', 'init could not read AGENTS.md: denied\n', 3],
    ['failed while applying with an escaped path', {
      outcome: 'failed', phase: 'applying',
      states: [
        { path: 'ambercast.config.json', state: 'written' },
        { path: 'unsafe\nAGENTS.md', state: 'failed' },
        { path: '.gitignore', state: 'not-attempted' },
        { path: 'AGENTS.md', state: 'not-attempted' },
      ], message: 'init failed while writing unsafe\\nAGENTS.md: denied', exitCode: 3,
    }, '  written       ambercast.config.json\n  failed        unsafe\\nAGENTS.md\n  not-attempted .gitignore\n  not-attempted AGENTS.md\n', 'init failed while writing unsafe\\nAGENTS.md: denied\n', 3],
    ['written', {
      outcome: 'written',
      states: [
        { path: 'ambercast.config.json', state: 'written' },
        { path: 'tests/ambercast/find-page.test.md', state: 'written' },
        { path: '.gitignore', state: 'written' },
        { path: 'AGENTS.md', state: 'written' },
      ], message: null, exitCode: 0,
    }, '  written       ambercast.config.json\n  written       tests/ambercast/find-page.test.md\n  written       .gitignore\n  written       AGENTS.md\n\nNext: start your app at http://localhost:3000, then run\n  npx ambercast generate tests/ambercast/find-page.test.md\nUsing Claude Code? Add `@AGENTS.md` to CLAUDE.md so it reads the ambercast section.\n', '', 0],
  ] as const)('renders the init %s outcome as its complete stdout and stderr golden', async (_name, output, stdout, stderr, exitCode) => {
    runInitCommand.mockResolvedValue(output);

    const result = await run(['init', '--yes']);

    expect(result.stdout).toBe(stdout);
    expect(result.stderr).toBe(stderr);
    expect(result.exitCode).toBe(exitCode);
  });

  it('renders exactly one JSON heal envelope', async () => {
    runHealCommand.mockResolvedValue({ exitCode: 1, envelope: HEAL_ENVELOPE });

    const result = await run(['heal', '--json']);

    expect(runHealCommand).toHaveBeenCalledOnce();
    expect(ReportEnvelope.parse(JSON.parse(result.stdout))).toEqual(HEAL_ENVELOPE);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(1);
  });

  it('disables ANSI styling for human heal output with --no-color', async () => {
    runHealCommand.mockResolvedValue({
      exitCode: 1,
      envelope: {
        ...HEAL_ENVELOPE,
        summary: { total: 1, passed: 0, failed: 1, errored: 0, skipped: 0 },
        results: [{
          id: 'login.test.md', file: 'login.test.md', planFile: 'login.ambercast.plan.json',
          status: 'completed', repairOutcome: 'unresolved', application: 'no-artifact-change', stopReason: 'settled', steps: [], explanation: 'The repair did not resolve the case.',
          repairProposal: noAcceptedRepair,
          durationMs: 0,
        }],
      },
    });

    const result = await run(['heal', '--no-color']);

    expect(runHealCommand).toHaveBeenCalledOnce();
    expect(result.stdout).toContain('completed login.test.md');
    expect(result.stdout).not.toMatch(/\u001B\[/);
  });

  it.each([
    ['applied', 'healed', '32'],
    ['preview-only', 'healed', '32'],
    ['no-artifact-change', 'no-changes-needed', '32'],
    ['no-artifact-change', 'unresolved', '31'],
    ['applied', 'partially-healed', '31'],
    ['declined', 'healed', '31'],
    ['not-applied-interrupted', 'healed', '31'],
    ['apply-failed', 'healed', '31'],
    ['partially-applied', 'healed', '31'],
    ['not-eligible', 'unresolved', '31'],
  ] as const)('colors a completed heal row with application %s using ANSI %s', (application, repairOutcome, color) => {
    const rendered = renderHumanReport({
      ...HEAL_ENVELOPE,
      summary: { total: 1, passed: 0, failed: 1, errored: 0, skipped: 0 },
      results: [{
        id: 'login.test.md', file: 'login.test.md', planFile: 'login.ambercast.plan.json',
        status: 'completed', repairOutcome, application, stopReason: 'settled',
        steps: [], explanation: 'The repair attempt completed.', durationMs: 0,
      }],
    } as never, true);

    expect(rendered).toContain(`\u001B[${color}mcompleted\u001B[0m login.test.md`);
  });

  it.each([
    ['generate', runGenerateCommand, ENVELOPE, 'generate login.test.md: ai call 1/2\n'],
    ['run', runRunCommand, RUN_ENVELOPE, 'run login.test.md [step-1]: ai call 1/1\n'],
    ['heal', runHealCommand, HEAL_ENVELOPE, 'heal login.test.md [step-1]: ai call 1/1\n'],
    ['check', runCheckCommand, CHECK_ENVELOPE, ''],
  ] as const)('threads the identical stderr reference into %s while keeping JSON stdout isolated', async (command, runtimeCommand, envelope, progress) => {
    const stdout = new MemoryWritable();
    const stderr = new MemoryWritable();
    runtimeCommand.mockImplementation(async (commandInput: { readonly stderr: NodeJS.WritableStream }) => {
      if (progress !== '') commandInput.stderr.write(progress);
      return { exitCode: 0, envelope };
    });

    await main([command, '--json'], stdout, stderr);

    expect(runtimeCommand).toHaveBeenCalledOnce();
    expect(runtimeCommand.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ stderr }));
    expect(runtimeCommand.mock.calls[0]?.[0]?.stderr).toBe(stderr);
    expect(stdout.text).toBe(`${JSON.stringify(envelope)}\n`);
    expect(stderr.text).toBe(progress);
  });

  it('TEST-621-6 presents the same mapped hint in human output and JSON', async () => {
    const error = reportError(new GroundingUnresolvedError('Binding stopped.', {
      suggestedFix: 'check-page-state', stepId: 'submit', reason: 'proposal-rejected',
      proposalOutcome: 'found', rejection: 'not-unique', proposalMatchCount: 0,
    } as ConstructorParameters<typeof GroundingUnresolvedError>[1]), { scope: 'case', caseId: 'login' });
    const envelope = {
      ...RUN_ENVELOPE, errors: [error],
      summary: { total: 1, passed: 0, failed: 0, errored: 1, skipped: 0 },
      results: [{ id: 'login', file: 'login.test.md', planFile: 'login.ambercast.plan.json', status: 'error',
        durationMs: 1, aiCalls: 1, steps: [], sessions: {}, explanation: 'Binding stopped.' }],
    };
    runRunCommand.mockResolvedValue({ exitCode: 4, envelope } as Parameters<typeof runRunCommand.mockResolvedValue>[0]);
    const human = await run(['run', '--resolve']);
    const json = await run(['run', '--resolve', '--json']);
    const report = JSON.parse(json.stdout);
    assertDiagnosable(report);
    expect.soft(human.stdout).toContain('  hint: ' + groundingHints.zero + '\n');
    expect.soft(human.stdout).toContain('  details: stepId=submit; reason=proposal-rejected; proposalOutcome=found; proposalMatchCount=0; rejection=not-unique; suggestedFix=check-page-state\n');
    expect(report.errors[0].hint).toBe(groundingHints.zero);
    expect(report.errors[0].details.suggestedFix).toBe('check-page-state');
    expect(json.exitCode).toBe(4);
  });

  describe('renderHumanReport', () => {
    it.each([
      [{ verification: 'element-not-found', rejection: 'not-unique', proposalMatchCount: 0, proposalName: '', proposalRole: 'button', proposalOutcome: 'found', reason: 'proposal-rejected', stepId: 'submit' },
        'stepId=submit; reason=proposal-rejected; proposalOutcome=found; proposalRole=button; proposalName=; proposalMatchCount=0; rejection=not-unique; verification=element-not-found'],
      [{ verification: 'ambiguous-match', proposalName: '', reason: 'candidate-changed', stepId: 'submit' },
        'stepId=submit; reason=candidate-changed; proposalName=; verification=ambiguous-match'],
    ])('TEST-DIAG-4 renders grounding diagnostics in shared order and skips absent fields: %j', (details, expected) => {
      const rendered = renderHumanReport({ ...RUN_ENVELOPE, errors: [{
        scope: 'case', kind: 'usage', code: 'GROUNDING_UNRESOLVED', caseId: 'login',
        message: 'The target cannot be bound.', hint: 'Check the target.', details,
      }] } as never, false);
      expect(rendered).toBe(`error GROUNDING_UNRESOLVED [login]: The target cannot be bound.\n  hint: Check the target.\n  details: ${expected}\n`);
    });
    it('TEST-7 preserves the human error-details output captured before shared projection', () => {
      const errors = [
        { code: 'EXECUTOR_UNSUPPORTED', kind: 'usage', details: { surface: 'browser', missing: ['click'], reason: 'unsupported-action', executor: 'playwright', target: 'local' } },
        { code: 'BROWSER_LAUNCH_FAILED', kind: 'environment', details: { engine: 'chromium', reason: 'executable-missing' }, hint: 'Install Chromium, then retry.' },
        { code: 'PROMPT_PATH_INVALID', kind: 'usage', details: { reason: 'no-name', path: 'unsafe\u001bname.test.md' } },
        { code: 'AI_RESPONSE_INVALID', kind: 'environment', details: { attempts: [{ attempt: 1, code: 'AI_RESPONSE_INVALID' }], issues: [{ code: 'invalid-json', path: ['dynamic\u007f\u0080'] }, { code: 'missing-field', path: ['steps', 0] }] } },
        { code: 'AGENTIC_STEP_FAILED', kind: 'environment', details: { targetRejections: 1, failedAssertions: 2, passedAssertions: 1, assertions: 3, actions: 1, stepId: 'recorded-ai', lastFailedAssertion: { check: 'text-visible', expected: 'Text "X" is visible.' } } },
        { code: 'SECRET_LITERAL_REJECTED', kind: 'usage', details: { attempts: [], path: 'generatorMeta.key', detector: 'credential-prefix-sk' } },
        { code: 'SECRET_ENV_VAR_COLLISION', kind: 'usage', details: { refs: ['{{secrets.API_TOKEN}}', '{{secrets.api_token}}'], envVar: 'AMBERCAST_SECRET_API_TOKEN' } },
        { code: 'SECRET_CONSENT_REQUIRED', kind: 'usage', details: { secrets: [{ name: 'API_TOKEN', stepId: 'step-a', envVar: 'AMBERCAST_SECRET_API_TOKEN', reason: 'required' }], reason: 'consent-required' } },
        { code: 'SECRET_SYNTAX_REJECTED', kind: 'usage', details: { occurrences: [{ kind: 'reference', line: 2, column: 8 }] } },
        { code: 'AI_EXECUTOR_UNAVAILABLE', kind: 'environment', details: { attempts: [] } },
        { code: 'UNEXPECTED_CRASH', kind: 'environment', details: { cause: { name: 'AbortError' } } },
        { code: 'FS_IO_ERROR', kind: 'environment', details: { partiallyWritten: ['plan', 'grounding'] } },
        { code: 'GROUNDING_UNRESOLVED', kind: 'usage', details: { reason: 'missing-target', stepId: 'step-a' } },
        { code: 'CASE_ABORTED', kind: 'environment', details: { stepId: 'step-2', reason: 'run-value-missing' } },
        { code: 'PROMPT_AMBIGUOUS', kind: 'usage', details: { ambiguities: 2 } },
        { code: 'STORAGE_STATE_INVALID', kind: 'usage', details: { reason: 'missing', target: 'member' } },
      ].map((error) => ({ scope: 'case', caseId: 'example', message: 'representative error', ...error }));
      const golden = readFileSync(new URL('../fixtures/cli/error-details.golden.txt', import.meta.url), 'utf8');

      expect(errors.map((error) => error.code)).toEqual(Object.keys(ERROR_DETAILS_KEY_ORDER));
      expect(renderHumanReport({ ...RUN_ENVELOPE, errors } as never, false)).toBe(golden);
    });

    it('TEST-B13 renders AGENTIC_STEP_FAILED fields in schema order, including nested assertion detail', () => {
      expect(ERROR_DETAILS_KEY_ORDER.AGENTIC_STEP_FAILED).toEqual([
        'stepId', 'actions', 'assertions', 'passedAssertions', 'failedAssertions', 'targetRejections', 'lastFailedAssertion',
      ]);
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{
          scope: 'case', kind: 'environment', code: 'AGENTIC_STEP_FAILED', caseId: 'login',
          message: 'The AI-directed interaction did not complete successfully.',
          details: {
            targetRejections: 1, failedAssertions: 2, passedAssertions: 1, assertions: 3,
            actions: 1, stepId: 'recorded-ai',
            lastFailedAssertion: { check: 'text-visible', expected: 'Text "X" is visible.' },
          },
        }],
      } as never, false);
      expect(rendered).toBe('error AGENTIC_STEP_FAILED [login]: The AI-directed interaction did not complete successfully.\n'
        + '  details: stepId=recorded-ai; actions=1; assertions=3; passedAssertions=1; failedAssertions=2; targetRejections=1; '
        + 'lastFailedAssertion={"check":"text-visible","expected":"Text \\"X\\" is visible."}\n');
    });
    it('renders the run-scope error line without optional hint or details', () => {
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{ scope: 'run', kind: 'environment', code: 'AI_EXECUTOR_UNAVAILABLE', message: 'executor unavailable' }],
      } as never, false);

      expect(rendered).toBe('error AI_EXECUTOR_UNAVAILABLE: executor unavailable\n');
    });

    it('renders a run-scope error with hint and ordered details without ANSI when color is disabled', () => {
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{
          scope: 'run', kind: 'environment', code: 'AI_RESPONSE_INVALID', message: 'invalid response', hint: 'retry',
          details: { issues: [{ code: 'invalid-json', path: [] }], attempts: [{ attempt: 1, code: 'AI_RESPONSE_INVALID' }] },
        }],
      } as never, false);

      expect(rendered).toBe('error AI_RESPONSE_INVALID: invalid response\n  hint: retry\n  details: issues=invalid-json @ []; attempts=[{"attempt":1,"code":"AI_RESPONSE_INVALID"}]\n');
    });

    it.each([
      ['SECRET_LITERAL_REJECTED', 'usage', { detector: 'credential-prefix-sk', path: 'generatorMeta.key', attempts: [] }, 'detector=credential-prefix-sk; path=generatorMeta.key; attempts=[]'],
      ['SECRET_ENV_VAR_COLLISION', 'usage', { envVar: 'AMBERCAST_SECRET_API_TOKEN', refs: ['{{secrets.API_TOKEN}}', '{{secrets.api_token}}'] }, 'envVar=AMBERCAST_SECRET_API_TOKEN; refs=["{{secrets.API_TOKEN}}","{{secrets.api_token}}"]'],
      ['SECRET_CONSENT_REQUIRED', 'usage', { reason: 'consent-required', secrets: [{ name: 'API_TOKEN', stepId: 'step-a', envVar: 'AMBERCAST_SECRET_API_TOKEN', reason: 'required' }] }, 'reason=consent-required; secrets=[{"name":"API_TOKEN","stepId":"step-a","envVar":"AMBERCAST_SECRET_API_TOKEN","reason":"required"}]'],
      ['SECRET_SYNTAX_REJECTED', 'usage', { occurrences: [{ kind: 'reference', line: 2, column: 8 }] }, 'occurrences=[{"kind":"reference","line":2,"column":8}]'],
      ['AI_EXECUTOR_UNAVAILABLE', 'environment', { attempts: [] }, 'attempts=[]'],
      ['UNEXPECTED_CRASH', 'environment', { cause: { name: 'AbortError' } }, 'cause={"name":"AbortError"}'],
      ['FS_IO_ERROR', 'environment', { partiallyWritten: ['plan', 'grounding'] }, 'partiallyWritten=["plan","grounding"]'],
      ['PROMPT_PATH_INVALID', 'usage', { path: 'other/foo.md', reason: 'outside-test-dir' }, 'path=other/foo.md; reason=outside-test-dir'],
      ['PROMPT_PATH_INVALID', 'usage', { path: 'other/foo.md', reason: 'not-test-md' }, 'path=other/foo.md; reason=not-test-md'],
      ['PROMPT_PATH_INVALID', 'usage', { path: 'unsafe\u001bname.test.md', reason: 'no-name' }, 'path=unsafe\\u001bname.test.md; reason=no-name'],
    ] as const)('renders ordered details for %s', (code, kind, details, expected) => {
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{ scope: 'run', kind, code, message: 'message', details }],
      } as never, false);

      expect(rendered).toBe(`error ${code}: message\n  details: ${expected}\n`);
    });

    it('omits the details line entirely when formatting yields no content', () => {
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{ scope: 'run', kind: 'environment', code: 'AI_EXECUTOR_UNAVAILABLE', message: 'message', details: {} }],
      } as never, false);

      expect(rendered).toBe('error AI_EXECUTOR_UNAVAILABLE: message\n');
    });

    it.each([
      'constructor',
      'toString',
      'valueOf',
      'hasOwnProperty',
      '__proto__',
    ])('ignores inherited registry key %s when rendering details', (code) => {
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{ scope: 'run', kind: 'environment', code, message: 'message', details: { unexpected: 'value' } }],
      } as never, false);

      expect(rendered).toBe(`error ${code}: message\n`);
    });

    it('registers every ReportError code that declares a details branch', () => {
      const detailsCodes = new Set<string>();
      const walkSchema = (node: unknown): void => {
        if (node === null || typeof node !== 'object' || Array.isArray(node)) {
          throw new Error(`Unrecognized JSON Schema shape: ${JSON.stringify(node)}`);
        }

        const schema = node as Record<string, unknown>;
        if (Object.hasOwn(schema, 'allOf') || Object.hasOwn(schema, '$ref')) {
          throw new Error(`Unsupported JSON Schema composition: ${JSON.stringify(schema)}`);
        }

        const alternatives = schema.anyOf ?? schema.oneOf;
        if (alternatives !== undefined) {
          if (Object.hasOwn(schema, 'anyOf') && Object.hasOwn(schema, 'oneOf')) {
            throw new Error(`Unrecognized JSON Schema shape: ${JSON.stringify(schema)}`);
          }
          if (!Array.isArray(alternatives)) {
            throw new Error(`Unrecognized JSON Schema shape: ${JSON.stringify(schema)}`);
          }
          alternatives.forEach(walkSchema);
          return;
        }

        const properties = schema.properties;
        if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
          throw new Error(`Unrecognized JSON Schema shape: ${JSON.stringify(schema)}`);
        }

        const fields = properties as Record<string, unknown>;
        const code = fields.code;
        if (
          code === null || typeof code !== 'object' || Array.isArray(code)
          || typeof (code as Record<string, unknown>).const !== 'string'
          || !Object.hasOwn(fields, 'scope')
          || !Object.hasOwn(fields, 'kind')
          || !Object.hasOwn(fields, 'message')
        ) {
          throw new Error(`Unrecognized JSON Schema shape: ${JSON.stringify(schema)}`);
        }

        if (Object.hasOwn(fields, 'details')) {
          detailsCodes.add((code as { const: string }).const);
        }
      };

      walkSchema(z.toJSONSchema(ReportError));

      expect(detailsCodes).toEqual(new Set(Object.keys(SHARED_ERROR_DETAILS_KEY_ORDER)));
    });

    it('renders a case-scope error with an escaped case ID and hint only', () => {
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{ scope: 'case', kind: 'usage', code: 'SECRET_LITERAL_REJECTED', caseId: 'case\u001b\nnext', message: 'message', hint: 'hint' }],
      } as never, false);

      expect(rendered).toBe('error SECRET_LITERAL_REJECTED [case\\u001b\\nnext]: message\n  hint: hint\n');
    });

    it('renders a case-scope error with details but no hint', () => {
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{
          scope: 'case', kind: 'environment', code: 'FS_IO_ERROR', caseId: 'write-plan', message: 'write failed',
          details: { partiallyWritten: ['plan'] },
        }],
      } as never, false);

      expect(rendered).toBe('error FS_IO_ERROR [write-plan]: write failed\n  details: partiallyWritten=["plan"]\n');
    });

    it('renders a browser-launch error with its fixed hint and ordered details', () => {
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{
          scope: 'case', kind: 'environment', code: 'BROWSER_LAUNCH_FAILED', caseId: 'launch', message: 'browser failed',
          hint: 'Install Chromium by running `npx playwright install chromium`, then retry.',
          details: { engine: 'chromium', reason: 'executable-missing' },
        }],
      } as never, false);

      expect(rendered).toBe('error BROWSER_LAUNCH_FAILED [launch]: browser failed\n  hint: Install Chromium by running `npx playwright install chromium`, then retry.\n  details: reason=executable-missing; engine=chromium\n');
    });

    it('renders a browser-launch error with its fixed hint and no details', () => {
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{
          scope: 'run', kind: 'environment', code: 'BROWSER_LAUNCH_FAILED', message: 'browser failed',
          hint: 'Install Chromium by running `npx playwright install chromium`, then retry.',
        }],
      } as never, false);

      expect(rendered).toBe('error BROWSER_LAUNCH_FAILED: browser failed\n  hint: Install Chromium by running `npx playwright install chromium`, then retry.\n');
    });

    it('renders an empty issue collection as an exact details field', () => {
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{
          scope: 'run', kind: 'environment', code: 'AI_RESPONSE_INVALID', message: 'message',
          details: { issues: [], attempts: [] },
        }],
      } as never, false);

      expect(rendered).toBe('error AI_RESPONSE_INVALID: message\n  details: issues=; attempts=[]\n');
    });

    it('escapes DEL and C1 characters that reach details through JSON serialization', () => {
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{
          scope: 'run', kind: 'environment', code: 'AI_RESPONSE_INVALID', message: 'message',
          details: { issues: [{ code: 'schema-mismatch', path: ['dynamic\u007f\u0080'] }], attempts: [] },
        }],
      } as never, false);

      expect(rendered).toContain('\\u007f\\u0080');
    });

    it('escapes DEL and C1 characters in non-issues object details', () => {
      const rendered = renderHumanReport({
        ...RUN_ENVELOPE,
        errors: [{
          scope: 'case', kind: 'usage', code: 'SECRET_CONSENT_REQUIRED', caseId: 'case-a', message: 'message',
          details: {
            reason: 'consent-required',
            secrets: [{ name: 'API_TOKEN', stepId: 'step-a', envVar: 'unsafe\u007f\u0080', reason: 'required' }],
          },
        }],
      } as never, false);

      expect(rendered).toBe('error SECRET_CONSENT_REQUIRED [case-a]: message\n  details: reason=consent-required; secrets=[{"name":"API_TOKEN","stepId":"step-a","envVar":"unsafe\\u007f\\u0080","reason":"required"}]\n');
    });

    it('renders normal filesystem and error text as exact report lines', () => {
      const rendered = renderHumanReport({
        ...CHECK_ENVELOPE,
        results: [{
          ...CHECK_ENVELOPE.results[0],
          file: 'normal.test.md',
          reason: 'The plan is current.',
        }],
        errors: [{ message: 'No control characters appear here.' }],
      } as never, false);

      expect(rendered).toBe('fresh normal.test.md: The plan is current.\nerror No control characters appear here.\n');
    });

    it.each([
      ['backspace', '\u0008', '\\b'],
      ['tab', '\u0009', '\\t'],
      ['newline', '\u000a', '\\n'],
      ['form feed', '\u000c', '\\f'],
      ['carriage return', '\u000d', '\\r'],
    ])('renders %s in a file as its named escape', (_name, character, escaped) => {
      const rendered = renderHumanReport({
        ...ENVELOPE,
        results: [{ ...ENVELOPE.results[0], file: `prefix${character}suffix.test.md` }],
      } as never, false);

      expect(rendered).toBe(`listed prefix${escaped}suffix.test.md\n`);
    });

    it.each([
      ['the lower C0 boundary', '\u0000', '\\u0000'],
      ['the upper C0 boundary', '\u001f', '\\u001f'],
      ['space immediately above C0', ' ', ' '],
      ['DEL', '\u007f', '\\u007f'],
      ['the lower C1 boundary', '\u0080', '\\u0080'],
      ['the upper C1 boundary', '\u009f', '\\u009f'],
      ['the character immediately above C1', '\u00a0', '\u00a0'],
    ])('renders %s with the exact expected file text', (_name, character, expected) => {
      const rendered = renderHumanReport({
        ...ENVELOPE,
        results: [{ ...ENVELOPE.results[0], file: `prefix${character}suffix.test.md` }],
      } as never, false);

      expect(rendered).toBe(`listed prefix${expected}suffix.test.md\n`);
    });

    it('escapes ESC embedded in a file value', () => {
      const rendered = renderHumanReport({
        ...ENVELOPE,
        results: [{ ...ENVELOPE.results[0], file: 'unsafe\u001bname.test.md' }],
      } as never, false);

      expect(rendered).toBe('listed unsafe\\u001bname.test.md\n');
    });

    it('escapes a CRLF combination in a reason without splitting the output line', () => {
      const rendered = renderHumanReport({
        ...CHECK_ENVELOPE,
        results: [{
          ...CHECK_ENVELOPE.results[1],
          file: 'stale.test.md',
          reason: 'First line\r\nsecond line',
        }],
      } as never, false);

      expect(rendered).toBe('stale stale.test.md: First line\\r\\nsecond line\n');
    });

    it('escapes a C1 control character in an error message', () => {
      const rendered = renderHumanReport({
        ...ENVELOPE,
        errors: [{ message: 'Unexpected\u0085failure' }],
      } as never, false);

      expect(rendered).toBe('listed login.test.md\nerror Unexpected\\u0085failure\n');
    });

    it('escapes a control character in the id fallback when file is absent', () => {
      const rendered = renderHumanReport({
        ...ENVELOPE,
        results: [{ ...ENVELOPE.results[0], id: 'fallback\u001bname.test.md', file: undefined }],
      } as never, false);

      expect(rendered).toBe('listed fallback\\u001bname.test.md\n');
    });

    it('preserves a literal backslash in a file value', () => {
      const rendered = renderHumanReport({
        ...ENVELOPE,
        results: [{ ...ENVELOPE.results[0], file: 'folder\\name.test.md' }],
      } as never, false);

      expect(rendered).toBe('listed folder\\name.test.md\n');
    });

    it('writes control-character-bearing envelopes unchanged with --json', async () => {
      const expectedJson = JSON.stringify({
        ...ENVELOPE,
        results: [{ ...ENVELOPE.results[0], file: 'unsafe\u001bname.test.md' }],
      });
      const envelope = {
        ...ENVELOPE,
        results: [{ ...ENVELOPE.results[0], file: 'unsafe\u001bname.test.md' }],
      };
      runGenerateCommand.mockResolvedValue({ exitCode: 0, envelope });

      const result = await run(['generate', '--json']);

      expect(result.stdout).toBe(`${expectedJson}\n`);
    });
  });
});

describe('TEST-380-A/C/E8 heal report display', () => {
  const omittedReasons = [
    ['applied', 'healed', 'applied', 'proposal-unavailable', 'the change summary is unavailable'],
    ['preview-only', 'healed', 'planned', 'proposal-unavailable', 'the change summary is unavailable'],
    ['partially-applied', 'partially-healed', 'partially-applied', 'partial-apply-failed', 'the remaining planned changes were not applied'],
    ['apply-failed', 'healed', 'none', 'apply-failed', 'the changes could not be written'],
    ['declined', 'healed', 'none', 'declined', 'the changes were declined'],
    ['not-applied-interrupted', 'healed', 'none', 'interrupted', 'interrupted before applying'],
    ['no-artifact-change', 'no-changes-needed', 'none', 'no-accepted-change', 'no change was accepted'],
    ['not-eligible', 'unresolved', 'none', 'no-accepted-change', 'no change was accepted'],
  ] as const;
  const base = { id: 'login', file: 'tests/login.test.md', planFile: 'tests/login.ambercast.plan.json', status: 'completed',
    durationMs: 0, steps: [], sessions: {}, stopReason: 'settled', explanation: 'explanation-sentinel' };
  function render(row: object) {
    return renderHumanReport({ ...HEAL_ENVELOPE, results: [{ ...base, ...row }] } as never, false);
  }

  it.each(omittedReasons)('renders the completed %s/%s row exactly', (application, repairOutcome, projected, explanationCode, sentence) => {
    const stopped = repairOutcome === 'healed' ? '' : ', stopped: settled';
    expect(render({ application, repairOutcome, repairProposal: { application: projected, explanationCode, changes: [] } }))
      .toBe('completed tests/login.test.md\n' + '  repair: ' + repairOutcome + ', application: ' + application + stopped + '\n  proposal: ' + sentence + '\n');
  });

  it.each([
    ['applied', 'applied', 'applied', 'changes-available', ''],
    ['preview-only', 'planned', 'planned', 'changes-available', ''],
    ['partially-applied', 'partially-applied', 'partially applied', 'partial-apply-failed', '  proposal: the remaining planned changes were not applied\n'],
  ] as const)('includes available changes in %s output', (application, projected, display, explanationCode, trailing) => {
    const actual = render({ application, repairOutcome: 'healed', repairProposal: { application: projected, explanationCode, changes: [loginGroundingChange] } });
    const lines = actual.split('\n');
    expect.soft(lines[2]).toBe('  proposal: ' + display + ': 1 change');
    expect.soft(lines[3]).toBe('    - grounding-update (grounding): entry-value-changed, target-mapping-changed');
    expect(lines.slice(4).join('\n')).toBe(trailing);
  });

  it.each([
    ['environment', { screenshot: 'tests/.runs/shot\n\u001b.png' }, ': the step could not be carried out', '  screenshot: tests/.runs/shot\\n\\u001b.png\n'],
    ['assertion', { screenshotOmitted: 'secret-detected' }, ': an assertion did not hold', '  screenshot: omitted (it could not be confirmed free of secrets)\n'],
    [undefined, {}, '', ''],
  ] as const)('projects only the first nonpassing step with diagnostic kind %s', (kind, evidence, reason, screenshot) => {
    const sentinel = 'snapshot-literal-secret-sentinel';
    const actual = render({
      application: 'not-eligible', repairOutcome: 'unresolved', stopReason: 'deadline', repairProposal: noAcceptedRepair,
      steps: [
        { id: 'prior', type: 'action', status: 'passed', screenshot: 'unexpected-prior.png' },
        { id: 'click\nlogin', type: 'action', status: 'error', kind, expected: sentinel, actual: sentinel,
          observed: { accessibilitySnapshot: sentinel }, ...evidence },
        { id: 'later-failure', type: 'assert', status: 'failed', screenshot: 'unexpected-later.png' },
      ],
      repairTrace: [{ explanation: sentinel, locator: sentinel }],
    });
    expect(actual).toBe('completed tests/login.test.md\n  repair: unresolved, application: not-eligible, stopped: deadline\n'
      + '  step: click\\nlogin (action error)' + reason + '\n' + screenshot + '  proposal: no change was accepted\n');
    expect(actual).not.toContain(sentinel);
    expect(actual).not.toContain('\u001b');
  });

  it('omits a drive-qualified screenshot after finalization in both CLI formats', async () => {
    const envelope = ReportEnvelope.parse({
      ...HEAL_ENVELOPE,
      results: [{
        ...base, application: 'not-eligible', repairOutcome: 'unresolved', repairProposal: noAcceptedRepair,
        steps: [{ id: 'verify', type: 'assert', status: 'failed', target: 'web', screenshot: '/repo/C:/screens/login.png' }],
      }],
    });
    runHealCommand.mockResolvedValue({ exitCode: 1, envelope: finalizeReportEnvelope(envelope, '/repo') });

    const human = await run(['heal', '--no-color']);
    const json = await run(['heal', '--json']);

    expect(human.stdout).toContain('  step: verify (assert failed)\n');
    expect(human.stdout).not.toContain('screenshot:');
    expect(JSON.parse(json.stdout).results[0].steps[0]).not.toHaveProperty('screenshot');
  });

  it.each([
    { steps: {} },
    { steps: [null] },
    { steps: [{ status: 'failed', id: 42 }] },
  ])('renders the row with malformed steps $steps and proposal', ({ steps }) => {
    expect(render({ application: 'applied', repairOutcome: 'healed', steps, repairProposal: {} }))
      .toBe('completed tests/login.test.md\n  repair: healed, application: applied\n');
  });

  it('keeps warnings before the repair lines and the secret-set guidance at the end', async () => {
    const envelope = ReportEnvelope.parse({
      ...HEAL_ENVELOPE,
      summary: { total: 2, passed: 1, failed: 1, errored: 0, skipped: 0 },
      results: [
        { ...base, application: 'applied', repairOutcome: 'healed', repairProposal: unavailableAppliedRepair,
          warnings: [{ kind: 'generator-assumption', message: 'Existing warning' }] },
        { ...base, id: 'account', file: 'tests/account.test.md', planFile: 'tests/account.ambercast.plan.json',
          application: 'not-eligible', repairOutcome: 'unresolved', repairProposal: noAcceptedRepair,
          stage3Rejection: { reason: 'secret-set-changed', added: ['password'], removed: [] } },
      ],
    });
    runHealCommand.mockResolvedValue({ exitCode: 1, envelope });
    const { stdout: actual } = await run(['heal', '--no-color']);
    expect(actual).toBe('completed tests/login.test.md\n  warning: Existing warning\n  repair: healed, application: applied\n'
      + '  proposal: the change summary is unavailable\n'
      + 'completed tests/account.test.md\n  repair: unresolved, application: not-eligible, stopped: settled\n'
      + '  proposal: no change was accepted\n'
      + '  hint: 秘匿値の構成が変わった。ambercast generate --force tests/account.test.md で再生成し同意を取り直す\n');
  });

  it.each(['step-replacement', 'plan-regeneration'] as const)(
    'TEST-380-B/D1 shows ordered %s, grounding and retrace changes in both CLI formats', async kind => {
      const planChange = kind === 'step-replacement' ? loginReplacement : {
        kind, targetArtifact: loginReplacement.targetArtifact, reasonCode: 'plan-unusable',
        changeFacets: ['step-added'], before: { availability: 'available', summary: { stepCount: 1 } },
        after: { availability: 'available', summary: { stepCount: 2 } },
      };
      const traceChange = { ...loginGroundingChange, kind: 'trace-update', stepId: 'verify',
        reasonCode: 'trace-mismatch', changeFacets: ['trace-mapping-changed'] };
      const repairProposal = { application: 'planned', changes: [planChange, loginGroundingChange, traceChange], explanationCode: 'changes-available' };
      const envelope = { ...HEAL_ENVELOPE, summary: { total: 1, passed: 1, failed: 0, errored: 0, skipped: 0 },
        results: [{ ...base, aiCalls: 0, application: 'preview-only', repairOutcome: 'healed', repairProposal }] };
      runHealCommand.mockResolvedValue({ envelope, exitCode: 0 });
      const human = await run(['heal', '--dry-run', '--no-color']);
      const json = await run(['heal', '--dry-run', '--json']);
      expect.soft(human.exitCode).toBe(0);
      expect.soft(human.stdout.split('\n').slice(1, 3)).toEqual([
        '  repair: healed, application: preview-only', '  proposal: planned: 3 changes',
      ]);
      expect.soft(human.stdout.match(/^    - [^\n]*/gm)).toEqual([
        kind === 'step-replacement'
          ? '    - step-replacement start (plan): action-argument-changed'
          : '    - plan-regeneration (plan): step-added',
        '    - grounding-update (grounding): entry-value-changed, target-mapping-changed',
        '    - trace-update verify (grounding): trace-mapping-changed',
      ]);
      expect(json.exitCode).toBe(0);
      expect(JSON.parse(json.stdout)).toEqual(envelope);
      expect(ReportEnvelope.parse(JSON.parse(json.stdout))).toEqual(envelope);
    },
  );
});

describe('TEST-6 generator assumption screen projection (SPEC-6)', () => {
  const assumption = (message: string) => ({ kind: 'generator-assumption', message });
  const generated = { id: 'login', file: 'login.test.md', status: 'generated', dryRun: false };
  const healed = { ...generated, status: 'completed', repairOutcome: 'healed', application: 'applied' };
  // Renderer boundary tests deliberately include malformed report data; schema acceptance is tested separately.
  const render = (results: readonly unknown[], command = 'generate', color = false) =>
    renderHumanReport({ ...ENVELOPE, command, results } as never, color);

  it.each(['generate', 'heal', 'run', 'check', 'review'])('prints each assumption immediately after a generated row for command %s', (command) => {
    expect(render([{ ...generated, warnings: [assumption('First'), assumption('Second'), assumption('First')] }], command))
      .toBe('generated login.test.md\n  warning: First\n  warning: Second\n  warning: First\n');
  });

  it('keeps warnings adjacent to their own rows and before trailing errors', () => {
    const envelope = { ...ENVELOPE, results: [
      { ...generated, warnings: [assumption('A'), assumption('A')] },
      { ...generated, file: 'second.test.md', warnings: [assumption('B')] },
      { ...generated, file: 'third.test.md' },
    ], errors: [{ message: 'Trailing diagnostic' }] };
    expect(renderHumanReport(envelope as never, false)).toBe('generated login.test.md\n  warning: A\n  warning: A\ngenerated second.test.md\n  warning: B\ngenerated third.test.md\nerror Trailing diagnostic\n');
  });

  it.each([
    ['ESC', '\u001b', '\\u001b'], ['CR', '\r', '\\r'], ['LF', '\n', '\\n'],
    ['BEL', '\u0007', '\\u0007'], ['NUL', '\u0000', '\\u0000'], ['TAB', '\t', '\\t'],
    ['BS', '\b', '\\b'], ['FF', '\f', '\\f'], ['DEL', '\u007f', '\\u007f'],
    ['C1', '\u0085', '\\u0085'],
  ])('escapes %s in assumption text without emitting its raw control byte', (_name, control, escaped) => {
    const output = render([{ ...generated, warnings: [assumption(`before${control}after`)] }]);
    expect(output).toBe(`generated login.test.md\n  warning: before${escaped}after\n`);
    expect(output.slice('generated login.test.md\n'.length).trimEnd()).not.toContain(control);
  });

  it('preserves padding, literal backslashes, Unicode, empty text and long messages without a display limit', () => {
    const messages = ['  padded  ', 'folder\\name', '日本語 😀', '', 'x'.repeat(100_000)];
    expect(render([{ ...generated, warnings: messages.map(assumption) }]))
      .toBe(`generated login.test.md\n${messages.map((message) => `  warning: ${message}\n`).join('')}`);
  });

  const hiddenWarnings = [
    { kind: 'action-unconfirmed', stepId: 'click' },
    { kind: 'secret-name-reused-across-targets', name: 'PASSWORD', stepIds: ['click'] },
    { kind: 'secret-target-changed', name: 'PASSWORD', stepId: 'click', previousTarget: {}, target: {} },
    { kind: 'allowed-names-truncated', kept: 1, dropped: 2 },
    { kind: 'unknown', message: 'Hidden unknown' },
  ];
  it('renders only assumptions when action, secret and unknown warnings are interleaved', () => {
    expect(render([{ ...generated, warnings: [hiddenWarnings[0], assumption('Visible A'), ...hiddenWarnings.slice(1), assumption('Visible B')] }]))
      .toBe('generated login.test.md\n  warning: Visible A\n  warning: Visible B\n');
  });

  it.each([
    ['string', 'warnings'], ['object', assumption('Not an array')], ['null', null], ['undefined', undefined],
  ])('preserves the exact row and does not throw for %s warnings', (_name, warnings) => {
    expect(render([{ ...generated, warnings }])).toBe('generated login.test.md\n');
  });

  it.each([
    ['null', null], ['string', 'x'], ['number', 1], ['array', []],
    ['wrong kind', { kind: 'other', message: 'Hidden' }],
    ['numeric message', { kind: 'generator-assumption', message: 1 }],
    ['null message', { kind: 'generator-assumption', message: null }],
    ['undefined message', { kind: 'generator-assumption', message: undefined }],
    ['boolean message', { kind: 'generator-assumption', message: false }],
    ['object message', { kind: 'generator-assumption', message: {} }],
    ['missing message', { kind: 'generator-assumption' }],
  ])('skips a %s item while still rendering a valid neighboring assumption', (_name, invalid) => {
    expect(render([{ ...generated, warnings: [invalid, assumption('Valid')] }]))
      .toBe('generated login.test.md\n  warning: Valid\n');
  });

  it('does not dereference null or primitive elements in a mixed warning array', () => {
    expect(render([{ ...generated, warnings: [null, 'x', 1, assumption('Valid')] }]))
      .toBe('generated login.test.md\n  warning: Valid\n');
  });

  it('escapes every C0, DEL and C1 byte in a colored warning without allowing injected ANSI', () => {
    const codes = [...Array.from({ length: 32 }, (_, index) => index), ...Array.from({ length: 33 }, (_, index) => 127 + index)];
    const named: Record<number, string> = { 8: '\\b', 9: '\\t', 10: '\\n', 12: '\\f', 13: '\\r' };
    const message = codes.map((code) => String.fromCharCode(code)).join('') + '[31mInjected';
    const escaped = codes.map((code) => named[code] ?? `\\u${code.toString(16).padStart(4, '0')}`).join('') + '[31mInjected';
    expect(render([{ ...generated, warnings: [assumption(message)] }], 'generate', true))
      .toBe(`\u001b[32mgenerated\u001b[0m login.test.md\n  \u001b[33mwarning\u001b[0m: ${escaped}\n`);
  });

  it.each([false, true])('colors only the warning label with color=%s', (color) => {
    const output = render([{ ...generated, warnings: [assumption('Plain message')] }], 'generate', color);
    expect(output).toBe(color
      ? '\u001b[32mgenerated\u001b[0m login.test.md\n  \u001b[33mwarning\u001b[0m: Plain message\n'
      : 'generated login.test.md\n  warning: Plain message\n');
    if (!color) expect(output).not.toContain('\u001b');
    expect(output.split(': ')[1]).toBe('Plain message\n');
  });

  it.each(['applied', 'preview-only', 'declined', 'apply-failed', 'partially-applied'])('prints assumptions on a healed row with application %s', (application) => {
    expect(render([{ ...healed, application, warnings: [assumption('Heal A'), assumption('Heal A')] }], 'heal'))
      .toBe('completed login.test.md\n  warning: Heal A\n  warning: Heal A\n' + '  repair: healed, application: ' + application + '\n');
  });

  it('prints heal assumptions before the result-local secret-set rejection hint', () => {
    expect(render([{ ...healed, warnings: [assumption('Heal A')], stage3Rejection: { reason: 'secret-set-changed' } }], 'heal'))
      .toBe('completed login.test.md\n  warning: Heal A\n  repair: healed, application: applied\n  hint: 秘匿値の構成が変わった。ambercast generate --force login.test.md で再生成し同意を取り直す\n');
  });

  it.each([
    { label: 'missing', warnings: undefined }, { label: 'empty array', warnings: [] },
    { label: 'other kinds', warnings: hiddenWarnings },
    { label: 'malformed items', warnings: [null, 'x', 1, [], { kind: 'generator-assumption', message: null }] },
  ])('preserves the previous exact output when no displayable assumption exists ($label)', ({ warnings }) => {
    expect(render([{ ...generated, ...(warnings === undefined ? {} : { warnings }) }])).toBe('generated login.test.md\n');
    expect(render([{ ...healed, ...(warnings === undefined ? {} : { warnings }) }], 'heal')).toBe('completed login.test.md\n  repair: healed, application: applied\n');
  });

  it.each([
    ['generate', runGenerateCommand, generated], ['heal', runHealCommand, healed],
  ] as const)('keeps original warnings and control text unchanged in %s JSON output', async (command, runtime, row) => {
    const warnings = [assumption('Raw\u001b\r\n\u0007 text'), ...hiddenWarnings, assumption('Duplicate'), assumption('Duplicate')];
    const envelope = { ...ENVELOPE, command, results: [{ ...row, warnings }] };
    const before = JSON.stringify(envelope);
    runtime.mockResolvedValue({ exitCode: 0, envelope });
    const output = await run([command, '--json', '--no-color']);
    expect(runtime).toHaveBeenCalledOnce();
    expect(output.exitCode).toBe(0);
    expect(output.stderr).toBe('');
    expect(output.stdout).toBe(`${before}\n`);
    expect(JSON.parse(output.stdout).results[0].warnings).toEqual(warnings);
    expect(JSON.stringify(envelope)).toBe(before);
  });

  it('leaves the original warning objects unchanged when rendering human output', () => {
    const warnings = [assumption('Raw\u001b\n text'), assumption('Same'), assumption('Same')];
    const envelope = { ...ENVELOPE, results: [{ ...generated, warnings }] };
    const before = JSON.stringify(envelope);
    expect(renderHumanReport(envelope as never, false)).toBe('generated login.test.md\n  warning: Raw\\u001b\\n text\n  warning: Same\n  warning: Same\n');
    expect(JSON.stringify(envelope)).toBe(before);
  });
});

describe('manifest-driven CLI parser contracts', () => {
  it.each([
    ['top-level help', ['--help']],
    ['top-level help adjacent to --version', ['--help', '--version']],
    ['generate command-local help', ['generate', '--help']],
    ['run command-local help', ['run', '--help']],
    ['check command-local help', ['check', '--help']],
    ['heal command-local help', ['heal', '--help']],
    ['view command-local help', ['view', '--help']],
  ] as const)('writes the captured usage bytes for %s', async (_description, argv) => {
    const result = await run(argv);

    expect(result.stdout).toBe(expectedUsage);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
  });

  it.each([
    ['generate', ['generate', '--headed'], '--headed'],
    ['generate', ['generate', '--cache-only'], '--cache-only'],
    ['run', ['run', '--force'], '--force'],
    ['run', ['run', '--strict'], '--strict'],
    ['check', ['check', '--yes'], '--yes'],
    ['heal', ['heal', '--config', 'ambercast.config.json'], '--config'],
    ['heal', ['heal', '--headed'], '--headed'],
    ['view', ['view', '--json'], '--json'],
  ] as const)('rejects the foreign %s option %s through that command\'s own manifest lookup', async (command, argv, flag) => {
    const result = await run(argv);

    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(`Unknown ${command} option: ${flag}.\n${expectedUsage}`);
    expect(result.exitCode).toBe(2);
  });

  it.each([
    ['generate', runGenerateCommand, ENVELOPE],
    ['run', runRunCommand, RUN_ENVELOPE],
    ['check', runCheckCommand, CHECK_ENVELOPE],
  ] as const)('preserves -y outside heal as a literal positional path for %s', async (command, runtimeCommand, envelope) => {
    runtimeCommand.mockResolvedValue({ exitCode: 0, envelope });

    await run([command, '-y']);

    expect(runtimeCommand).toHaveBeenCalledWith(expect.objectContaining({ files: ['-y'] }));
  });

  it.each([
    ['generate --ai', ['generate', '--ai', 'other'], 'The --ai value must be claude or codex.'],
    ['run --ai', ['run', '--ai', 'other'], 'The --ai value must be claude or codex.'],
    ['heal --ai', ['heal', '--ai', 'other'], 'The --ai value must be claude or codex.'],
    ['run --stale', ['run', '--stale', 'other'], 'The --stale value must be fail or regenerate.'],
  ] as const)('keeps the manifest-derived enum rejection text exact for %s', async (_description, argv, message) => {
    const result = await run(argv);

    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(`${message}\n${expectedUsage}`);
    expect(result.exitCode).toBe(2);
  });
});

describe('manifest-driven CLI parser compatibility boundaries', () => {
  it.each([
    ['generate', ['generate', '--target', '--json'], '--target'],
    ['run', ['run', '--grep', '--json'], '--grep'],
    ['view', ['view', '--port', '--host', 'localhost'], '--port'],
  ] as const)('does not consume a following known flag as the missing %s value', async (command, argv, flag) => {
    const result = await run(argv);

    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(`Missing value for ${flag}.\n${expectedUsage}`);
    expect(result.exitCode).toBe(2);
  });

  // SPEC-9: target selection is exclusive to generate; these fail as unknown options.
  it.each(['run', 'check', 'heal'] as const)('rejects removed %s --target before runtime composition', async (command) => {
    const result = await run([command, '--target', 'web']);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(`Unknown ${command} option: --target.\n${expectedUsage}`);
    expect(result.exitCode).toBe(2);
    expect(runRunCommand).not.toHaveBeenCalled();
    expect(runCheckCommand).not.toHaveBeenCalled();
    expect(runHealCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['a positional argument', ['view', 'extra'], 'view takes no arguments.'],
    ['an absent port value', ['view', '--port'], 'Missing value for --port.'],
  ] as const)('rejects view with %s before dispatch', async (_description, argv, message) => {
    const result = await run(argv);

    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(`${message}\n${expectedUsage}`);
    expect(result.exitCode).toBe(2);
    expect(prepareViewCommand).not.toHaveBeenCalled();
  });

  it.each(['0', '65536', '80abc', '80.5', '-1'])('rejects invalid view port %s before dispatch', async (port) => {
    const result = await run(['view', '--port', port]);

    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(`The --port value must be an integer from 1 to 65535.\n${expectedUsage}`);
    expect(result.exitCode).toBe(2);
    expect(prepareViewCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['generate consumes -y as a --target value', ['generate', '--target', '-y'], runGenerateCommand, ENVELOPE, { target: '-y' }],
    ['check keeps an unregistered single-hyphen token as a positional path', ['check', '-x'], runCheckCommand, CHECK_ENVELOPE, { files: ['-x'] }],
    ['generate keeps the final duplicate --target value', ['generate', '--target', 'a', '--target', 'b'], runGenerateCommand, ENVELOPE, { target: 'b' }],
    ['generate keeps --help after the separator as a literal positional path', ['generate', '--', '--help'], runGenerateCommand, ENVELOPE, { files: ['--help'] }],
  ] as const)('preserves %s', async (_description, argv, runtimeCommand, envelope, expectedInput) => {
    runtimeCommand.mockResolvedValue({ exitCode: 0, envelope });

    const result = await run(argv);

    expect(runtimeCommand).toHaveBeenCalledWith(expect.objectContaining(expectedInput));
    expect(result.exitCode).toBe(0);
  });

  it.each([
    ['generate', ['generate', '--target=web'], '--target=web'],
  ] as const)('rejects unsupported combined value syntax for %s', async (command, argv, flag) => {
    const result = await run(argv);

    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(`Unknown ${command} option: ${flag}.\n${expectedUsage}`);
    expect(result.exitCode).toBe(2);
  });
});

describe('init end-to-end transcript', () => {
  async function runActualInit(
    argv: readonly string[],
    interactive: boolean,
    answer?: string,
  ): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: typeof process.exitCode }> {
    vi.resetModules();
    vi.doUnmock('#runtime/init-command.js');
    const { main: actualMain } = await import('../../src/cli/main.js');
    const stdin = new PassThrough();
    const stdout = new MemoryWritable();
    const stderr = new MemoryWritable();
    const running = actualMain(argv, stdout, stderr, {
      storage: createInitStorage(),
      isCI: false,
      isInteractive: () => interactive,
      isDirectory: async () => true,
      readConfirmationAnswer: createInitConfirmationReader({ stdin, stderr }),
    });

    if (answer !== undefined) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      stdin.end(answer);
    }
    await running;

    return { stdout: stdout.text, stderr: stderr.text, exitCode: process.exitCode };
  }

  const plan = () => (
    `ambercast init will write to ${process.cwd()}:\n`
    + '  create  ambercast.config.json\n'
    + '  create  tests/ambercast/find-page.test.md\n'
    + '  create  .gitignore\n'
    + '  create  AGENTS.md\n'
  );
  const written = '  written       ambercast.config.json\n'
    + '  written       tests/ambercast/find-page.test.md\n'
    + '  written       .gitignore\n'
    + '  written       AGENTS.md\n\n'
    + 'Next: start your app at http://localhost:3000, then run\n'
    + '  npx ambercast generate tests/ambercast/find-page.test.md\n'
    + 'Using Claude Code? Add `@AGENTS.md` to CLAUDE.md so it reads the ambercast section.\n';

  it('uses the real main, runtime, usecase, core, and injected confirmation streams', async () => {
    const result = await runActualInit(['init'], true, 'yes\n');

    expect(result.stderr).toBe(`${plan()}Write these files? [y/N] `);
    expect(result.stdout).toBe(written);
    expect(result.exitCode).toBe(0);
  });

  it('keeps the real reader transcript for decline and EOF', async () => {
    const declined = await runActualInit(['init'], true, 'n\n');
    expect(declined.stderr).toBe(`${plan()}Write these files? [y/N] `);
    expect(declined.stdout).toBe('Nothing written.\n');
    expect(declined.exitCode).toBe(0);

    const eof = await runActualInit(['init'], true, '');
    expect(eof.stderr).toBe(`${plan()}Write these files? [y/N] \n`);
    expect(eof.stdout).toBe('Nothing written.\n');
    expect(eof.exitCode).toBe(0);
  });

  it('keeps --yes and non-interactive rejection on the real runtime path', async () => {
    const authorized = await runActualInit(['init', '--yes'], true);
    expect(authorized.stderr).toBe(plan());
    expect(authorized.stdout).toBe(written);
    expect(authorized.exitCode).toBe(0);

    const rejected = await runActualInit(['init'], false);
    expect(rejected.stderr).toBe('init requires --yes when confirmation cannot be shown.\n');
    expect(rejected.stdout).toBe('');
    expect(rejected.exitCode).toBe(2);
  });
});

describe('view command transcript', () => {
  const plan = (warn: boolean): ViewPlan => ({
    bindHost: warn ? '192.0.2.10' : '127.0.0.1',
    candidates: [4600],
    strict: false,
    warn,
    reader: {
      list: async () => [],
      get: async () => ({ kind: 'not-found' }),
      bytes: async () => ({ kind: 'not-found' }),
      screenshot: async () => ({ kind: 'not-found' }),
    },
  });

  it('reports a preparation policy error through the view-specific error path', async () => {
    prepareViewCommand.mockRejectedValue(new ConfigInvalidError('view requires --allow-headless when no interactive terminal is attached.'));

    const result = await run(['view']);

    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('view requires --allow-headless when no interactive terminal is attached.\n');
    expect(result.exitCode).toBe(2);
    expect(startLocalReportServer).not.toHaveBeenCalled();
  });

  it('passes a valid explicit port to preparation and starts the server', async () => {
    const viewPlan = plan(false);
    prepareViewCommand.mockResolvedValue(viewPlan);
    startLocalReportServer.mockResolvedValue({ url: 'http://127.0.0.1:4700/', closed: Promise.resolve() });

    const result = await run(['view', '--port', '4700', '--allow-headless']);

    expect(prepareViewCommand).toHaveBeenCalledWith(expect.objectContaining({ port: 4700, allowHeadless: true }));
    expect(startLocalReportServer).toHaveBeenCalledWith(viewPlan, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('Listening on http://127.0.0.1:4700/\n');
    expect(result.exitCode).toBe(0);
  });

  it('writes the exact loopback startup line without an envelope', async () => {
    prepareViewCommand.mockResolvedValue(plan(false));
    startLocalReportServer.mockResolvedValue({ url: 'http://127.0.0.1:4600/', closed: Promise.resolve() });

    const result = await run(['view', '--allow-headless']);

    expect(result.stderr).toBe('Listening on http://127.0.0.1:4600/\n');
    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(0);
  });

  it('writes the exact IPv6 loopback startup line', async () => {
    prepareViewCommand.mockResolvedValue({ ...plan(false), bindHost: '::1' });
    startLocalReportServer.mockResolvedValue({ url: 'http://[::1]:4600/', closed: Promise.resolve() });

    const result = await run(['view', '--host', '::1', '--allow-headless']);

    expect(result.stderr).toBe('Listening on http://[::1]:4600/\n');
    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(0);
  });

  it('writes the non-loopback warning after the startup line', async () => {
    prepareViewCommand.mockResolvedValue(plan(true));
    startLocalReportServer.mockResolvedValue({ url: 'http://192.0.2.10:4600/', closed: Promise.resolve() });

    const result = await run(['view', '--host', '192.0.2.10', '--allow-headless']);

    expect(result.stderr).toBe('Listening on http://192.0.2.10:4600/\nWarning: reachable without authentication at http://192.0.2.10:4600/\n');
    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(0);
  });
});
