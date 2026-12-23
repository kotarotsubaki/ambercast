import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import * as fsStorage from '#adapters/storage/fs-storage.js';
import { createFsStorage } from '#adapters/storage/fs-storage.js';
import { AI_EXECUTOR_FACTORIES } from '#adapters/ai/registry.js';
import * as browserRegistry from '#adapters/browser/registry.js';
import { createRequestListener } from '#adapters/http/router.js';
import * as configLoader from '#config/load.js';
import * as providerResolution from '#runtime/resolve-ai-provider.js';
import { prepareViewCommand } from '#runtime/view-command.js';
import { main } from '../../../src/cli/main.js';
import { createCallIdAllocator } from '#core/ai/call-id-allocator.js';
import { buildGeneratorTask, promptTemplateFingerprint } from '#core/ai/prompt-envelope.js';
import { typedJsonSchema } from '#core/ai/typed-json-schema.js';
import { validateAiResponse } from '#adapters/ai/shared/response-validator.js';
import * as planInputProvenance from '#core/ai/plan-input-provenance.js';
import { BrowserLaunchFailedError } from '#core/errors/browser-launch-failed-error.js';
import { AiExecutorUnavailableError } from '#core/errors/ai-executor-unavailable-error.js';
import { AgenticTargetRejection } from '#core/errors/agentic-target-rejection.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { BoundElementRejectedError } from '#core/errors/bound-element-rejected-error.js';
import { FsIoError } from '#core/errors/fs-io-error.js';
import { GroundingUnresolvedError } from '#core/errors/grounding-unresolved-error.js';
import { IntegrityViolationError } from '#core/errors/integrity-violation-error.js';
import { MissingPlanError } from '#core/errors/missing-plan-error.js';
import { SecretConsentRequiredError } from '#core/errors/secret-consent-required-error.js';
import { SecretEnvVarCollisionError } from '#core/errors/secret-env-var-collision-error.js';
import { SecretSyntaxRejectedError } from '#core/errors/secret-syntax-rejected-error.js';
import { SecretUnresolvedError } from '#core/errors/secret-unresolved-error.js';
import { StaleIrError } from '#core/errors/stale-ir-error.js';
import { PromptPathInvalidError } from '#core/errors/prompt-path-invalid-error.js';
import { UnexpectedCrashError } from '#core/errors/unexpected-crash-error.js';
import { TargetUnresolvedError } from '#core/errors/target-unresolved-error.js';
import { ERROR_EXIT_CODES } from '#core/errors/exit-codes.js';
import { toCanonicalArtifactText } from '#core/ir/canonical-json.js';
import * as canonicalJson from '#core/ir/canonical-json.js';
import { computeInputsDigest, computeIntentDigest, computePlanDigest, sha256HexOfCanonicalJson } from '#core/ir/digest.js';
import { planProducerBundleFingerprint } from '#core/ai/plan-producer-bundle.js';
import { computeAccessibilityFingerprint } from '#core/ir/fingerprint.js';
import {
  extractDiscardedScalarValues,
  parseAriaSnapshot,
  SNAPSHOT_INVALID,
} from '#core/ir/aria-snapshot.js';
import { normalizeTestMd } from '#core/ir/normalize.js';
import {
  GroundingDocument,
  ElementBindingProposalResponse,
  GROUNDING_SCHEMA_VERSION,
  PLAN_SCHEMA_VERSION,
  type ElementRef,
  type Fingerprint,
  type JsonValueT,
  type PlanDocument,
  type TraceAssert,
  type TraceEntry,
  type TraceRecord,
} from '#core/ir/schema.js';
import { createLayoutResolver } from '#core/layout/resolve.js';
import type { AiAgenticRequest, InstructionCoveredAiAgenticRequest } from '#ports/ai.js';
import type { BrowserSession, GroundedResolution, PerformableAction } from '#ports/browser.js';
import type { StorageAdapter } from '#ports/storage.js';
import type { Clock, RunEvent } from '#ports/system.js';
import { buildRedactedAiProposalContext, buildUnclassifiedRejectionEvent, classifyBrowserLaunchFailure, inspectGroundingCoverageSource, jsonContainsResolvedSecret, PlanNavigationResolutionError, run, serializePersistableGrounding, type RunDeps } from '#usecases/run.js';
import { BatchInterruptionTracker } from '#usecases/batch-interruption.js';
import { validateCommittedInstructionCoverage } from '#usecases/instruction-coverage-policy.js';
import { buildRunReport } from '#usecases/run-report.js';
import { reportError } from '#report/error-mapping.js';
import { OBSERVED_NOTE, RunResult } from '#report/schema.js';
import { GroundingUnresolvedDetails, REPORT_SCHEMA_VERSION, StepResult } from '#report/schema.js';
import { baseUrlSecretPolicy } from '../../doubles/base-url-secret-policy.js';
import { boundTarget } from '../../doubles/bound-target.js';
import { createFixedClock } from '../../doubles/create-fixed-clock.js';
import { createRecordingEventSink } from '../../doubles/create-recording-event-sink.js';
import { expectSecretSinkOriginViolation } from '../../doubles/expect-secret-sink-origin-violation.js';
import { createFakeUiExecutor } from '../../doubles/fake-ui-executor.js';
import {
  awaitElementPresenceCalls,
  elementRefKey,
  scheduleFakeAppearance,
  setFakeCurrentUrl,
  type FakeBrowserSessionOptions,
  type FakeBrowserSessionEntry,
} from '../../doubles/fake-browser-session.js';
import { createFakeSecretsProvider } from '../../doubles/fake-secrets-provider.js';
import { createFakeAiExecutor } from '../../doubles/fake-ai-executor.js';
import { assertDiagnosable, assertNoSecretDisclosure, assertZeroAiCalls, collectStorageArtifacts } from '../../support/report-assertions.js';
import { savedState, STATE_PATH, stateStorage } from '../../support/storage-state-scenario.js';
import { TEST_DIR, RUNS_DIR, TARGETS, RESOLVED_TARGETS, PROMPT, DEFAULT_INSTRUCTION_COVERAGE, FINGERPRINT, EMAIL, PASSWORD, SUBMIT, DEFAULT_OPTIONS, createFakeBrowserSession, createScenario, elementGrounding, intentDigestsFor, liveEntries, writePrompt, createFreshPlan, seedFreshArtifacts, aiStep, expectStopgapOutcome, type TestStep } from '../../support/run-scenario.js';

const groundingModeAccesses = vi.hoisted(() => ({ accesses: [] as string[] }));
const requestConstructionFailure = vi.hoisted(() => ({ enabled: false }));

vi.mock('#core/ai/ai-deadline.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#core/ai/ai-deadline.js')>();
  return {
    ...actual,
    composeAiDeadline(...args: Parameters<typeof actual.composeAiDeadline>) {
      const deadline = actual.composeAiDeadline(...args);
      if (!requestConstructionFailure.enabled) return deadline;
      return new Proxy(deadline, {
        get(target, property, receiver) {
          if (property === 'signal') throw new Error('request construction failed');
          return Reflect.get(target, property, receiver);
        },
      });
    },
  };
});

describe('Issue596 grounding v4', () => {
  const intent = { description: 'Memo editor', roleHint: 'textbox', sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 56 } };
  const unnamed = { strategy: 'accessibility', role: 'textbox', name: '' } as const;
  const capture = (nodes: readonly { role: string; name: string }[]) => ({ tree: { role: 'root', name: '', children: nodes.map((node) => ({ ...node, children: [] })) }, rawYaml: JSON.stringify(nodes), scalarValues: [] });
  async function fixture(options: { nodes?: readonly { role: string; name: string }[]; proposal?: { outcome: 'found'; role: string; name: string }; roleHint?: string | null; quote?: string; existing?: boolean } = {}) {
    const nodes = options.nodes ?? [{ role: 'textbox', name: 'User' }, unnamed];
    const locator = { strategy: 'accessibility', ...(nodes.find((node) => node.name === '') ?? nodes[0]!) } as const;
    const snapshot = capture(nodes);
    const fingerprint = computeAccessibilityFingerprint(snapshot.tree, locator, []);
    const session = createFakeBrowserSession(liveEntries([locator], fingerprint.kind === 'ok' ? fingerprint.fingerprint : FINGERPRINT));
    vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(snapshot);
    const proposal = options.proposal ?? { outcome: 'found', role: 'textbox', name: '' };
    const executor = createFakeAiExecutor({ execute: async () => ({ data: { proposal }, raw: JSON.stringify({ proposal }) }) });
    const base = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)), resolveAiExecutor: async () => executor });
    const deps = { ...base.deps, config: { ...base.deps.config, targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: 0 } } } };
    const prompt = options.quote === undefined ? PROMPT : `# Memo\n\nFill "${options.quote}" with text.\n`;
    const selectedIntent = { description: intent.description, sourceSpan: { ...intent.sourceSpan, endColumn: prompt.split('\n')[2]!.length + 1 }, ...(options.roleHint === null ? {} : { roleHint: options.roleHint ?? 'textbox' }), ...(options.quote === undefined ? {} : { quote: { text: options.quote, sourceSpan: { startLine: 3, startColumn: 7, endLine: 3, endColumn: 7 + options.quote.length } } }) };
    const testPath = await writePrompt(base.recordingStorage.storage, 'login.test.md', prompt);
    const plan = await createFreshPlan(base.recordingStorage.storage, testPath, [
      { id: 'fill-memo', kind: 'action', action: 'fill', value: 'text', intent: selectedIntent },
      { id: 'confirm-memo', kind: 'assert', check: 'text-visible', text: 'Done', confirms: ['fill-memo'] },
    ]);
    const groundingPath = deps.layout.groundingPathFor(testPath);
    const empty: GroundingDocument = { schemaVersion: 5, planDigest: computePlanDigest(plan), entries: {} };
    if (options.existing) await base.recordingStorage.storage.writeText(groundingPath, toCanonicalArtifactText(empty as unknown as JsonValueT));
    return { ...base, deps, session, executor, plan, testPath, groundingPath, empty };
  }
  const actions = (f: Awaited<ReturnType<typeof fixture>>) => f.session.operations().filter((operation) => operation.type === 'perform');
  const report = (outcome: Awaited<ReturnType<typeof run>>) => buildRunReport({ startedAt: '2026-10-11T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false }, outcome }).envelope;

  it.each([undefined, 'memo'])('TEST-4 binds an unnamed textbox after quote %s', async (quote) => {
    const f = await fixture(quote === undefined ? {} : { quote });
    const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, updateCache: true });
    expect(outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'passed', binding: { provenance: 'ai-proposed' } });
    expect(f.executor.structuredRequests).toHaveLength(1);
    expect(actions(f)).toHaveLength(1);
    expect((await readGrounding(f.recordingStorage.storage, f.testPath)).entries['fill-memo']).toMatchObject({ locator: unnamed, provenance: 'ai-proposed' });
  });
  it.each([
    { label: 'duplicate', nodes: [unnamed, unnamed], name: '', roleHint: 'textbox' },
    { label: 'fabricated name', nodes: [unnamed], name: 'Memo editor', roleHint: 'textbox' },
    { label: 'role mismatch', nodes: [unnamed], name: '', roleHint: 'button' },
  ])('TEST-5 rejects $label without an action', async ({ nodes, name, roleHint }) => {
    const f = await fixture({ nodes, roleHint, proposal: { outcome: 'found', role: 'textbox', name } });
    const outcome = await run(f.deps, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'grounding-unresolved', details: { reason: 'proposal-rejected' } });
    expect(f.executor.structuredRequests).toHaveLength(1);
    expect(actions(f)).toEqual([]);
  });
  it.each([
    { label: 'whitespace proposal', role: 'textbox', name: ' ', roleHint: 'textbox', quote: undefined },
    { label: 'generic without hint', role: 'generic', name: '', roleHint: null, quote: undefined },
  ])('TEST-5 binds $label with the observed name', async ({ role, name, roleHint, quote }) => {
    const f = await fixture({ nodes: [{ role, name: '' }], roleHint, proposal: { outcome: 'found', role, name }, ...(quote === undefined ? {} : { quote }) });
    const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, updateCache: true });
    expect(outcome.results[0]?.result.steps[0], outcome.results[0]?.error?.message).toMatchObject({ status: 'passed', binding: { provenance: quote === undefined ? 'ai-proposed' : 'quoted-match' } });
    expect(f.executor.structuredRequests).toHaveLength(quote === undefined ? 1 : 0);
    expect(actions(f)).toHaveLength(1);
    expect((await readGrounding(f.recordingStorage.storage, f.testPath)).entries['fill-memo']).toMatchObject({ locator: { strategy: 'accessibility', role, name: '' } });
  });
  it('TEST-5 rejects a whitespace quote before binding', async () => {
    const f = await fixture({ nodes: [unnamed], quote: ' ' });
    const outcome = await run(f.deps, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.result.status).toBe('error');
    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(outcome.results[0]?.error?.message).toBe('The generated plan contains invalid element intents or source spans.');
    expect(f.executor.structuredRequests).toHaveLength(0);
    expect(actions(f)).toEqual([]);
  });
  it.each([2, 3])('TEST-7 retires grounding v%i for matching and mismatching digests', async (schemaVersion) => {
    for (const matching of [true, false]) {
      const f = await fixture();
      await f.recordingStorage.storage.writeText(f.groundingPath, toCanonicalArtifactText({ ...f.empty, schemaVersion, planDigest: matching ? f.empty.planDigest : 'f'.repeat(64) } as unknown as JsonValueT));
      const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve: false });
      expect(outcome.results[0]?.error).toMatchObject({ kind: 'grounding-unresolved', exitCode: 4, details: { reason: matching ? 'recoverable-miss' : 'missing' } });
      if (matching) expect(outcome.results[0]?.error?.message).toBe('The grounding cache uses a retired schema and AI resolution is not permitted. Pass --resolve to permit resolution.');
      expect(actions(f)).toEqual([]);
      expect(f.executor.structuredRequests).toHaveLength(0);
    }
  });
  it.each([2, 3])('TEST-7 replaces retired grounding v%i when resolve is allowed', async (schemaVersion) => {
    const f = await fixture();
    await f.recordingStorage.storage.writeText(f.groundingPath, toCanonicalArtifactText({ ...f.empty, schemaVersion } as unknown as JsonValueT));
    expect((await run(f.deps, { ...DEFAULT_OPTIONS, updateCache: true })).results[0]?.result.status).toBe('passed');
    expect(f.executor.structuredRequests).toHaveLength(1);
    expect((await readGrounding(f.recordingStorage.storage, f.testPath)).schemaVersion).toBe(5);
  });
  it('TEST-8 replays exact saved bytes with zero AI calls and persists byte-identically on repeat', async () => {
    const f = await fixture();
    expect((await run(f.deps, { ...DEFAULT_OPTIONS, updateCache: true })).results[0]?.result.status).toBe('passed');
    const before = await f.recordingStorage.storage.readText(f.groundingPath);
    const replay = await run(f.deps, { ...DEFAULT_OPTIONS, resolve: false });
    expect(replay.results[0]?.result.steps[0], replay.results[0]?.error?.message).toMatchObject({ status: 'passed', binding: { provenance: 'grounding' } });
    assertZeroAiCalls(report(replay));
    expect(f.executor.structuredRequests).toHaveLength(1);
    expect((await run(f.deps, { ...DEFAULT_OPTIONS, updateCache: true })).results[0]?.result.status).toBe('passed');
    expect(await f.recordingStorage.storage.readText(f.groundingPath)).toBe(before);
  });
  it('TEST-8 retains strict grounding with a coverage-bearing AI entry', async () => {
    const f = await fixture();
    await run(f.deps, { ...DEFAULT_OPTIONS, updateCache: true });
    const document = await readGrounding(f.recordingStorage.storage, f.testPath);
    const text = toCanonicalArtifactText({ ...document, entries: { ...document.entries, 'recorded-ai': { kind: 'ai', trace: coveredTrace([], [passingText('Done')]) } } } as unknown as JsonValueT);
    expect(inspectGroundingCoverageSource(text, f.empty.planDigest)).toMatchObject({ kind: 'strict-grounding', coverageClaimStepIds: ['recorded-ai'] });
  });
  it('TEST-8 rejects ambiguous unnamed replay with no new action', async () => {
    const f = await fixture();
    await run(f.deps, { ...DEFAULT_OPTIONS, updateCache: true });
    const performed = actions(f).length;
    vi.mocked(f.session.accessibilitySnapshot).mockResolvedValue(capture([unnamed, unnamed]));
    vi.spyOn(f.session, 'resolveGrounded').mockResolvedValue({ kind: 'miss', reason: 'ambiguous-match' });
    const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve: false });
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'grounding-unresolved', details: { reason: 'recoverable-miss' } });
    expect(actions(f)).toHaveLength(performed);
    assertZeroAiCalls(report(outcome));
  });
  it('TEST-9 rejects an invalid locator role at serialization', () => {
    const document = { schemaVersion: 5, planDigest: 'a'.repeat(64), entries: { invalid: { kind: 'element', locator: { ...unnamed, role: '' }, fingerprint: FINGERPRINT, intentDigest: 'b'.repeat(64), provenance: 'ai-proposed' } } } as GroundingDocument;
    expect(() => serializePersistableGrounding(document)).toThrow(IntegrityViolationError);
    expect(() => serializePersistableGrounding(document)).toThrow('The grounding cache does not satisfy the grounding schema.');
  });
  it('TEST-9 isolates schema failure to persistence and preserves absent storage', async () => {
    const f = await fixture();
    const failure = GroundingDocument.safeParse({});
    const parse = vi.spyOn(GroundingDocument, 'safeParse').mockReturnValue(failure);
    let outcome: Awaited<ReturnType<typeof run>>;
    let calls: number;
    try { outcome = await run(f.deps, { ...DEFAULT_OPTIONS, updateCache: true }); calls = parse.mock.calls.length; } finally { parse.mockRestore(); }
    expect(calls).toBe(1);
    expect(outcome.results[0]?.result).toMatchObject({ status: 'error', explanation: 'The grounding cache does not satisfy the grounding schema.' });
    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(report(outcome).errors).toContainEqual(expect.objectContaining({ code: 'INTEGRITY_VIOLATION' }));
    expect(f.recordingStorage.writes.filter((write) => write.path === f.groundingPath)).toEqual([]);
    expect(await f.recordingStorage.storage.exists(f.groundingPath)).toBe(false);
  });
  it('TEST-9 writes exactly the validated serialization output', async () => {
    const f = await fixture();
    await run(f.deps, { ...DEFAULT_OPTIONS, updateCache: true });
    const text = await f.recordingStorage.storage.readText(f.groundingPath);
    expect(f.recordingStorage.writes.filter((write) => write.path === f.groundingPath)).toEqual([{ path: f.groundingPath, text: serializePersistableGrounding(JSON.parse(text)) }]);
  });
  it('TEST-9 keeps canonicalize failures as FsIoError with existing bytes unchanged', async () => {
    const f = await fixture({ existing: true });
    const before = await f.recordingStorage.storage.readText(f.groundingPath);
    f.recordingStorage.writes.length = 0;
    const serialize = canonicalJson.toCanonicalArtifactText;
    let persistenceAttempts = 0;
    // Target only the populated cache; plan validation and report serialization
    // must retain their real canonicalization paths.
    const canonicalize = vi.spyOn(canonicalJson, 'toCanonicalArtifactText').mockImplementation((value) => {
      const document = value as unknown as GroundingDocument;
      if (document.schemaVersion === 5 && document.entries?.['fill-memo'] !== undefined) {
        persistenceAttempts += 1;
        throw new RangeError('Cannot canonicalize a string with an unpaired surrogate.');
      }
      return serialize(value);
    });
    let outcome: Awaited<ReturnType<typeof run>>;
    try { outcome = await run(f.deps, { ...DEFAULT_OPTIONS, updateCache: true }); } finally { canonicalize.mockRestore(); }
    expect(persistenceAttempts).toBe(1);
    expect(actions(f)).toHaveLength(1);
    expect(outcome.results[0]?.result.steps.find((step) => step.id === 'confirm-memo')).toMatchObject({ status: 'passed' });
    expect(outcome.results[0]?.result.steps[0], outcome.results[0]?.error?.message).toMatchObject({ status: 'passed' });
    expect(outcome.results[0]?.error).toBeInstanceOf(FsIoError);
    expect(outcome.results[0]?.error).not.toBeInstanceOf(IntegrityViolationError);
    expect(f.recordingStorage.writes.filter((write) => write.path === f.groundingPath)).toEqual([]);
    expect(await f.recordingStorage.storage.readText(f.groundingPath)).toBe(before);
  });
  it('TEST-9 preserves an existing proposal rejection when canonicalization also fails', async () => {
    const f = await fixture({ existing: true });
    await createFreshPlan(f.recordingStorage.storage, f.testPath, [
      ...f.plan.steps,
      { id: 'reject-memo', kind: 'action', action: 'fill', value: 'text', intent: { ...intent, roleHint: 'button' } },
    ]);
    const before = await f.recordingStorage.storage.readText(f.groundingPath);
    f.recordingStorage.writes.length = 0;
    const serialize = canonicalJson.toCanonicalArtifactText;
    let persistenceAttempts = 0;
    // A confirmed entry makes the cache dirty before the later rejection,
    // so this tests error preservation after a real persistence attempt.
    const canonicalize = vi.spyOn(canonicalJson, 'toCanonicalArtifactText').mockImplementation((value) => {
      const document = value as unknown as GroundingDocument;
      if (document.schemaVersion === 5 && document.entries?.['fill-memo'] !== undefined) {
        persistenceAttempts += 1;
        throw new RangeError('Cannot canonicalize a string with an unpaired surrogate.');
      }
      return serialize(value);
    });
    let outcome: Awaited<ReturnType<typeof run>>;
    try { outcome = await run(f.deps, { ...DEFAULT_OPTIONS, updateCache: true }); } finally { canonicalize.mockRestore(); }
    expect(persistenceAttempts).toBe(1);
    expect(actions(f)).toHaveLength(1);
    expect(outcome.results[0]?.result.steps.find((step) => step.id === 'confirm-memo')).toMatchObject({ status: 'passed' });
    expect(outcome.results[0]?.result.status).toBe('error');
    expect(outcome.results[0]?.error).toBeInstanceOf(GroundingUnresolvedError);
    expect(outcome.results[0]?.error).toMatchObject({ details: { reason: 'proposal-rejected' } });
    expect(outcome.results[0]?.error).not.toBeInstanceOf(IntegrityViolationError);
    expect(outcome.results[0]?.error).not.toBeInstanceOf(FsIoError);
    expect(report(outcome).errors).toContainEqual(expect.objectContaining({ code: 'GROUNDING_UNRESOLVED' }));
    expect(f.recordingStorage.writes.filter((write) => write.path === f.groundingPath)).toEqual([]);
    expect(await f.recordingStorage.storage.readText(f.groundingPath)).toBe(before);
  });
});

describe('TEST-R10 staleness precedence', () => {
  const quotedPrompt = '# Sign in\n\nClick "Submit" to continue.\n';
  const strippedPrompt = '# Sign in\n\nClick Submit to continue.\n';
  const quotedIntent = {
    description: 'Submit button',
    sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 28 },
    roleHint: 'button' as const,
    quote: { text: 'Submit', sourceSpan: { startLine: 3, startColumn: 8, endLine: 3, endColumn: 14 } },
  };

  it('rejects a retired v4 plan as StaleIrError with exit 4', async () => {
    const { deps, recordingStorage, uiExecutor } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage);
    const plan = await createFreshPlan(recordingStorage.storage, testPath);
    await recordingStorage.storage.writeText(deps.layout.planPathFor(testPath), toCanonicalArtifactText({
      ...plan, schemaVersion: 4,
    } as unknown as JsonValueT));

    const outcome = await run(deps, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.error).toBeInstanceOf(StaleIrError);
    expect(outcome.results[0]?.error).toMatchObject({ exitCode: 4 });
    expect(uiExecutor).not.toHaveBeenCalled();
  });

  it('rejects a quote whose prompt marks were stripped despite a matching inputsDigest', async () => {
    const { deps, recordingStorage, uiExecutor } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', quotedPrompt);
    const plan = await createFreshPlan(recordingStorage.storage, testPath, [
      { id: 'click-submit', kind: 'action', action: 'click', intent: quotedIntent },
    ]);
    await writePrompt(recordingStorage.storage, 'login.test.md', strippedPrompt);
    const inputsDigest = computeInputsDigest({
      normalizedTestMd: normalizeTestMd(strippedPrompt), schemaVersion: 5,
      generatorPromptTemplateFingerprint: promptTemplateFingerprint(),
      planProducerBundleFingerprint: planProducerBundleFingerprint(), targetDefinitions: plan.targets,
    });
    await recordingStorage.storage.writeText(deps.layout.planPathFor(testPath), toCanonicalArtifactText({
      ...plan, source: { inputsDigest },
    } as unknown as JsonValueT));

    const outcome = await run(deps, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(outcome.results[0]?.error).toMatchObject({
      exitCode: 4, message: 'The generated plan contains invalid element intents or source spans.',
    });
    expect(uiExecutor).not.toHaveBeenCalled();
  });

  it('checks inputsDigest before the simultaneously invalid prompt and quote', async () => {
    const { deps, recordingStorage, uiExecutor } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', quotedPrompt);
    const plan = await createFreshPlan(recordingStorage.storage, testPath, [
      { id: 'click-submit', kind: 'action', action: 'click', intent: quotedIntent },
    ]);
    await writePrompt(recordingStorage.storage, 'login.test.md', strippedPrompt);
    await recordingStorage.storage.writeText(deps.layout.planPathFor(testPath), toCanonicalArtifactText({
      ...plan, source: { inputsDigest: 'f'.repeat(64) },
    } as unknown as JsonValueT));
    const outcome = await run(deps, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.error).toBeInstanceOf(StaleIrError);
    expect(outcome.results[0]?.error).toMatchObject({ exitCode: 4 });
    expect(uiExecutor).not.toHaveBeenCalled();
  });
});

describe('TEST-R11 report and event vocabulary', () => {
  const prompt = '# Sign in\n\nClick "Submit" to continue.\n';
  const intent = {
    description: 'Submit button', roleHint: 'button' as const,
    sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 28 },
    quote: { text: 'Submit', sourceSpan: { startLine: 3, startColumn: 8, endLine: 3, endColumn: 14 } },
  };
  const unquotedIntent = { description: intent.description, roleHint: intent.roleHint, sourceSpan: intent.sourceSpan };
  const click = { id: 'click-submit', kind: 'action', action: 'click', intent } as const;
  const confirm = { id: 'confirm-submit', kind: 'assert', check: 'element-visible', intent, confirms: ['click-submit'] } as const;
  const capture = (names: readonly string[]) => ({
    tree: { role: 'root', name: '', children: names.map((name) => ({ role: 'button', name, children: [] })) },
    rawYaml: names.join(','), scalarValues: [],
  });
  const fingerprint = (() => {
    const result = computeAccessibilityFingerprint(capture(['Submit']).tree, SUBMIT, []);
    if (result.kind !== 'ok') throw new Error('TEST-R11 requires a fingerprintable Submit button.');
    return result.fingerprint;
  })();
  const entry = {
    kind: 'element', locator: SUBMIT, fingerprint: FINGERPRINT,
    intentDigest: sha256HexOfCanonicalJson({ stepKind: 'action', operation: 'click', intent }),
    provenance: 'quoted-match',
  } as const;
  async function fixture(options: {
    steps?: readonly TestStep[];
    entries?: GroundingDocument['entries'];
    samples?: readonly ReturnType<typeof capture>[];
    onPerform?: FakeBrowserSessionOptions['onPerform'];
    executor?: ReturnType<typeof createFakeAiExecutor>;
    clock?: Clock;
    resolveTimeoutMs?: number;
    signal?: AbortSignal;
  } = {}) {
    const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprint),
      options.onPerform === undefined ? {} : { onPerform: options.onPerform });
    const samples = options.samples ?? [capture(['Submit'])];
    const snapshots = vi.spyOn(session, 'accessibilitySnapshot');
    for (const sample of samples.slice(0, -1)) snapshots.mockResolvedValueOnce(sample);
    snapshots.mockResolvedValue(samples.at(-1)!);
    const base = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      ...(options.executor === undefined ? {} : { resolveAiExecutor: async () => options.executor! }),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const deps = options.resolveTimeoutMs === undefined ? base.deps : {
      ...base.deps,
      config: { ...base.deps.config, targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: options.resolveTimeoutMs } } },
    };
    const testPath = await writePrompt(base.recordingStorage.storage, 'login.test.md', prompt);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, options.steps ?? [click], options.entries ?? {});
    return { ...base, deps, session, testPath, snapshots };
  }
  const stepEvents = (events: ReturnType<typeof createRecordingEventSink>) =>
    events.emitted().filter((event): event is Extract<RunEvent, { type: 'step-result' }> => event.type === 'step-result');

  it('accepts report 3.14 bindings and all four new unresolved reasons', () => {
    expect(REPORT_SCHEMA_VERSION).toBe('3.14');
    expect(StepResult.parse({
      id: 'click-submit', type: 'action', target: 'web', status: 'passed',
      binding: { provenance: 'grounding', confirmed: true },
    }).binding).toEqual({ provenance: 'grounding', confirmed: true });
    for (const reason of ['no-candidate', 'ambiguous', 'proposal-rejected', 'candidate-changed']) {
      expect(GroundingUnresolvedDetails.parse({ stepId: 'click-submit', reason }).reason).toBe(reason);
    }
  });

  it('advances grounding to v5 while preserving plan and report versions', () => {
    expect(PLAN_SCHEMA_VERSION).toBe(5);
    expect(GROUNDING_SCHEMA_VERSION).toBe(5);
    expect(REPORT_SCHEMA_VERSION).toBe('3.14');
  });

  it.each(['no-candidate', 'ambiguous', 'proposal-rejected', 'candidate-changed'] as const)(
    'recommends quoting UI text or heal for %s without a --resolve retry', (reason) => {
      const error = new GroundingUnresolvedError('No trusted candidate.', {
        stepId: 'click-submit', reason: reason as ConstructorParameters<typeof GroundingUnresolvedError>[1]['reason'],
      });
      const hint = reportError(error, { scope: 'case', caseId: 'login' }).hint;
      expect(hint).toMatch(/quot|引用/i);
      expect(hint).toContain('ambercast heal');
      expect(hint).not.toContain('--resolve');
    },
  );

  it('reports a confirmed-entry hit with confirmed true and grounding via', async () => {
    const f = await fixture({ entries: { 'click-submit': { ...entry, fingerprint } } });
    const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve: false });
    expect(outcome.results[0]?.result.steps[0]).toMatchObject({ binding: { provenance: 'grounding', confirmed: true } });
    expect(outcome.results[0]?.result.steps[0]?.binding).not.toHaveProperty('quoteWaitMs');
    expect(outcome.results[0]?.result.steps[0]?.binding).not.toHaveProperty('aiProposalMs');
    expect(stepEvents(f.events)).toContainEqual({ type: 'step-result', stepId: 'click-submit', via: 'grounding' });
  });

  it('TEST-1 reports a grounding hit as confirmed when its operation throws before a confirmer', async () => {
    const f = await fixture({ steps: [click, confirm] as readonly TestStep[], entries: { 'click-submit': { ...entry, fingerprint } }, onPerform: () => { throw new Error('operation failed'); } });
    const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve: false });
    expect(outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'error', binding: { provenance: 'grounding', confirmed: true } });
    expect(outcome.results[0]?.result.steps[0]?.binding).not.toHaveProperty('quoteWaitMs');
    expect(outcome.results[0]?.result.steps[0]?.binding).not.toHaveProperty('aiProposalMs');
    expect(outcome.results[0]?.result.steps[1]).toMatchObject({ status: 'skipped' });
    expect(outcome.results[0]?.result.steps[1]).not.toHaveProperty('binding');
  });

  it('TEST-2 reports a grounding capture as confirmed when captureValue throws', async () => {
    const captureStep = { id: 'capture-submit', kind: 'capture', target: SUBMIT, intent, variable: 'captured' } as const;
    const captureDigest = computeIntentDigest({ stepKind: 'capture', operation: 'capture', intent });
    const f = await fixture({
      steps: [captureStep],
      entries: elementGrounding(['capture-submit'], { 'capture-submit': SUBMIT }, fingerprint, { 'capture-submit': captureDigest }),
    });
    vi.spyOn(f.session, 'captureValue').mockRejectedValueOnce(new Error('capture failed'));
    const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve: false });
    expect(outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'error', binding: { provenance: 'grounding', confirmed: true } });
  });

  it('TEST-3 retains grounding confirmation when an operation aborts the case', async () => {
    const controller = new AbortController();
    const f = await fixture({
      entries: { 'click-submit': { ...entry, fingerprint } }, signal: controller.signal,
      onPerform: () => { controller.abort(); throw new Error('operation interrupted'); },
    });
    const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve: false });
    expect(outcome.results[0]?.result).toMatchObject({ status: 'error', explanation: 'The run was interrupted.' });
    expect(outcome.results[0]?.result.steps[0]?.binding).toMatchObject({ provenance: 'grounding', confirmed: true });
  });

  it('reports binding after stage 3 when re-observation returns candidate-changed', async () => {
    const f = await fixture();
    vi.spyOn(f.session, 'resolveGrounded').mockResolvedValueOnce({ kind: 'miss', reason: 'fingerprint-mismatch' });
    const outcome = await run(f.deps, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.error).toMatchObject({ details: { reason: 'candidate-changed' } });
    expect(outcome.results[0]?.result.steps[0]).toMatchObject({ binding: { provenance: 'quoted-match', confirmed: false } });
  });

  it('retains binding when the operation throws after stage 3', async () => {
    const f = await fixture({ onPerform: () => { throw new Error('operation failed'); } });
    const outcome = await run(f.deps, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'error', binding: { provenance: 'quoted-match', confirmed: false } });
  });

  it('omits binding when stage 2 returns no candidate before stage 3', async () => {
    const executor = createFakeAiExecutor({ execute: async () => ({ data: { proposal: { outcome: 'none' } }, raw: '{"proposal":{"outcome":"none"}}' }) });
    const f = await fixture({ steps: [{ ...click, intent: unquotedIntent }], samples: [capture([])], executor, resolveTimeoutMs: 0 });
    const outcome = await run(f.deps, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.error).toMatchObject({ details: { reason: 'no-candidate' } });
    expect(outcome.results[0]?.result.steps[0]).not.toHaveProperty('binding');
  });

  it.each([
    ['passed', [click, confirm], [capture(['Submit']), capture(['Submit'])], true],
    ['failed', [click, confirm], [capture(['Submit']), capture([])], false],
    ['skipped', [click, confirm, { id: 'fail-later', kind: 'assert', check: 'text-visible', text: 'Never shown' }, { ...confirm, id: 'confirm-again' }], [capture(['Submit']), capture(['Submit'])], false],
  ] as const)('reports case-end confirmed false or true when a later confirmer is %s', async (_label, steps, samples, confirmed) => {
    const f = await fixture({ steps: steps as readonly TestStep[], samples });
    if (_label === 'skipped') vi.spyOn(f.session, 'evaluateAssert').mockResolvedValue({ passed: false, message: 'Never shown' });
    const outcome = await run(f.deps, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.result.steps[0]?.binding?.confirmed).toBe(confirmed);
  });

  it.each([
    ['passed', [click, confirm], [capture(['Submit']), capture(['Submit'])]],
    ['failed', [click, { id: 'confirm-submit', kind: 'assert', check: 'text-visible', text: 'Never shown', confirms: ['click-submit'] }], [capture(['Submit'])]],
    ['skipped', [click, { id: 'fail-later', kind: 'assert', check: 'text-visible', text: 'Never shown' }, confirm], [capture(['Submit'])]],
    ['absent', [click], [capture(['Submit'])]],
  ] as const)('TEST-4 retains grounding confirmation with a %s later confirmer', async (label, steps, samples) => {
    const f = await fixture({ steps: steps as readonly TestStep[], samples, entries: { 'click-submit': { ...entry, fingerprint } } });
    if (label === 'skipped' || label === 'failed') vi.spyOn(f.session, 'evaluateAssert').mockResolvedValue({ passed: false, message: 'Never shown' });
    const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve: false });
    expect(outcome.results[0]?.result.steps[0]?.binding).toMatchObject({ provenance: 'grounding', confirmed: true });
    if (label !== 'absent') expect(outcome.results[0]?.result.steps.at(-1)?.status).toBe(label);
  });

  it.each([
    ['passed', [capture(['Submit']), capture(['Submit'])], true],
    ['failed', [capture(['Submit']), capture([])], false],
  ] as const)('TEST-7 keeps ai-proposed confirmation %s after a later confirmer', async (_label, samples, confirmed) => {
    const executor = createFakeAiExecutor({ execute: async () => ({
      data: { proposal: { outcome: 'found', role: 'button', name: 'Submit' } }, raw: '{"proposal":{"outcome":"found","role":"button","name":"Submit"}}',
    }) });
    const f = await fixture({ steps: [{ ...click, intent: unquotedIntent }, confirm] as readonly TestStep[], samples, executor, resolveTimeoutMs: 0 });
    const outcome = await run(f.deps, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.result.steps[0]?.binding).toMatchObject({ provenance: 'ai-proposed', confirmed });
  });

  it.each([
    ['passed', true],
    ['failed', false],
  ] as const)('TEST-7 promotes an action binding only after an ai step listed as its confirmer %s via trace replay', async (_label, confirmed) => {
    const confirmingAiStep = { ...aiStep('confirm-via-ai'), instructionCoverage: [{ id: 'dashboard-reached', kind: 'success' as const, sourceSpan: intent.sourceSpan }], confirms: ['click-submit'] } as TestStep;
    const f = await fixture({
      steps: [click, confirmingAiStep],
      entries: { 'confirm-via-ai': { kind: 'ai', trace: coveredTrace([], [passingText('Cached dashboard')]) } },
    });
    if (_label === 'failed') vi.spyOn(f.session, 'evaluateAssert').mockResolvedValue({ passed: false, message: 'Dashboard not shown' });

    const outcome = await run(f.deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.steps[0]).toMatchObject({ id: 'click-submit', status: 'passed', binding: { provenance: 'quoted-match', confirmed } });
  });

  it('keeps a navigate step\'s binding state independent of another case\'s confirmed action sharing its step id', async () => {
    // ponytail: bindingStates is a runCase-local const (run.ts ~4212). On the
    // ordinary success path, an element-binding step re-executes groundedTarget
    // and overwrites its own entry, masking a hypothetical cross-case leak.
    // Navigate never touches bindingStates, making such a leak observable here.
    const session = createFakeBrowserSession(liveEntries([SUBMIT], FINGERPRINT));
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const firstPath = await writePrompt(recordingStorage.storage, 'first.test.md');
    const secondPath = await writePrompt(recordingStorage.storage, 'second.test.md');
    const clickStep: TestStep = { id: 'shared-id', kind: 'action', action: 'click', target: 'web', intent: SUBMIT_INTENT };
    await seedFreshArtifacts(recordingStorage.storage, firstPath, [clickStep], {
      'shared-id': { kind: 'element', locator: SUBMIT, fingerprint: FINGERPRINT, intentDigest: computeIntentDigest({ stepKind: 'action', operation: 'click', intent: SUBMIT_INTENT }), provenance: 'quoted-match' },
    });
    const navigateStep: TestStep = { id: 'shared-id', kind: 'action', action: 'navigate', target: 'web', url: '/next' };
    await seedFreshArtifacts(recordingStorage.storage, secondPath, [navigateStep], {});

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, files: [firstPath, secondPath] });

    expect(outcome.results[0]?.result.steps[0]).toMatchObject({ id: 'shared-id', status: 'passed', binding: { provenance: 'grounding', confirmed: true } });
    expect(outcome.results[1]?.result.steps[0]).toMatchObject({ id: 'shared-id', status: 'passed' });
    expect(outcome.results[1]?.result.steps[0]).not.toHaveProperty('binding');
  });

  it('measures stage-1 quote wait with an integer fake-clock duration and no AI timing', async () => {
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
    const f = await fixture({ clock, samples: [capture([]), capture(['Submit'])] });
    const outcome = await run(f.deps, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.result.steps[0]?.binding).toMatchObject({ provenance: 'quoted-match', quoteWaitMs: 100 });
    expect(outcome.results[0]?.result.steps[0]?.binding).not.toHaveProperty('aiProposalMs');
    expect(Number.isInteger(outcome.results[0]?.result.steps[0]?.binding?.quoteWaitMs)).toBe(true);
  });

  it('measures stage-2 AI time separately from quote wait with a fake clock', async () => {
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
    const executor = createFakeAiExecutor({ execute: async () => {
      await clock.sleep(17);
      return { data: { proposal: { outcome: 'found', role: 'button', name: 'Submit' } }, raw: '{"proposal":{"outcome":"found","role":"button","name":"Submit"}}' };
    } });
    const f = await fixture({ clock, executor, steps: [{ ...click, intent: unquotedIntent }], resolveTimeoutMs: 0 });
    const outcome = await run(f.deps, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.result.steps[0]?.binding).toMatchObject({ provenance: 'ai-proposed', quoteWaitMs: 0, aiProposalMs: 17 });
    expect(Number.isInteger(outcome.results[0]?.result.steps[0]?.binding?.aiProposalMs)).toBe(true);
  });

  it('emits quoted-match for a stage-1 element candidate', async () => {
    const f = await fixture();
    await run(f.deps, DEFAULT_OPTIONS);
    expect(stepEvents(f.events)).toContainEqual({ type: 'step-result', stepId: 'click-submit', via: 'quoted-match' });
  });

  it('emits ai-proposed for a stage-2 element candidate', async () => {
    const executor = createFakeAiExecutor({ execute: async () => ({
      data: { proposal: { outcome: 'found', role: 'button', name: 'Submit' } }, raw: '{"proposal":{"outcome":"found","role":"button","name":"Submit"}}',
    }) });
    const f = await fixture({ steps: [{ ...click, intent: unquotedIntent }], executor, resolveTimeoutMs: 0 });
    await run(f.deps, DEFAULT_OPTIONS);
    expect(stepEvents(f.events)).toContainEqual({ type: 'step-result', stepId: 'click-submit', via: 'ai-proposed' });
  });

  it('emits ai-resolve only for a live ai sibling and trace-replay on its next run', async () => {
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      await evaluateTerminalAssert(request, passingText('Dashboard'));
      return { outcome: 'success' };
    } });
    const ai = { ...aiStep(), instructionCoverage: [{
      id: 'dashboard-reached', kind: 'success' as const, sourceSpan: intent.sourceSpan,
    }] };
    const f = await fixture({ steps: [click, ai], executor });
    const first = await run(f.deps, DEFAULT_OPTIONS);
    expect(first.results[0]?.result.status).toBe('passed');
    expect(stepEvents(f.events)).toEqual(expect.arrayContaining([
      { type: 'step-result', stepId: 'click-submit', via: 'quoted-match' },
      { type: 'step-result', stepId: 'recorded-ai', via: 'ai-resolve' },
    ]));
    expect(stepEvents(f.events).filter((event) => event.stepId === 'click-submit').some((event) => event.via === 'ai-resolve')).toBe(false);
    const before = stepEvents(f.events).length;
    const second = await run(f.deps, DEFAULT_OPTIONS);
    expect(second.results[0]?.result.status).toBe('passed');
    expect(stepEvents(f.events).slice(before)).toContainEqual({ type: 'step-result', stepId: 'recorded-ai', via: 'trace-replay' });
  });
});

vi.mock('#core/ir/grounding-recovery-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#core/ir/grounding-recovery-mode.js')>();
  const observeTable = <T extends object>(table: T, prefix: string): T => new Proxy(table, {
    get(target, property, receiver) {
      if (typeof property === 'string') groundingModeAccesses.accesses.push(`${prefix}.${property}`);
      return Reflect.get(target, property, receiver);
    },
  });
  return {
    ...actual,
    ACTION_GROUNDING_MODE: observeTable(actual.ACTION_GROUNDING_MODE, 'action'),
    ASSERT_GROUNDING_MODE: observeTable(actual.ASSERT_GROUNDING_MODE, 'assert'),
    groundingRecoveryModeForStep: (step: Parameters<typeof actual.groundingRecoveryModeForStep>[0]) => {
      groundingModeAccesses.accesses.push(`mode.${step.id}`);
      return actual.groundingRecoveryModeForStep(step);
    },
  };
});

const QUOTED_PROMPT = '# Sign in\n\nWhen I "Submit" with "Password", I reach the dashboard.\n';
const DIFFERENT_FINGERPRINT: Fingerprint = { algorithm: 'a11y-neighborhood-v2', hash: 'b'.repeat(64) };
const INTENT_SPAN = { startLine: 3, startColumn: 1, endLine: 3, endColumn: 56 };
const EMAIL_INTENT = { description: 'Email textbox', sourceSpan: INTENT_SPAN, roleHint: 'textbox' };
const PASSWORD_INTENT = { description: 'Password textbox', sourceSpan: INTENT_SPAN, roleHint: 'textbox' };
const SUBMIT_INTENT = { description: 'Submit button', sourceSpan: INTENT_SPAN, roleHint: 'button' };
const SUBMIT_QUOTED_INTENT = { ...SUBMIT_INTENT, quote: { text: 'Submit', sourceSpan: { startLine: 3, startColumn: 9, endLine: 3, endColumn: 15 } } };
const PASSWORD_QUOTED_INTENT = { ...PASSWORD_INTENT, quote: { text: 'Password', sourceSpan: { startLine: 3, startColumn: 23, endLine: 3, endColumn: 31 } } };
const EMAIL_CAPTURE_DIGEST = computeIntentDigest({ stepKind: 'capture', operation: 'capture', intent: EMAIL_INTENT });
const SUBMIT_CAPTURE_DIGEST = computeIntentDigest({ stepKind: 'capture', operation: 'capture', intent: SUBMIT_INTENT });
const PASSWORD_FILL_SECRET_DIGEST = computeIntentDigest({ stepKind: 'action', operation: 'fill-secret', intent: PASSWORD_INTENT });
const AI_TIMEOUT_MESSAGE = 'The AI provider did not respond within the configured timeout.';
const GENERIC_ABORT_EXPLANATION = 'The browser session could not complete this case and no deterministic fallback is available.';
const HIGH_ENTROPY_TOKEN_LITERAL = 'Zx9Qp2Lm7Vt4Rk8Ns3Wc6Yb1Hd5Jf0Ea';

describe('classifyBrowserLaunchFailure', () => {
  const engine = 'chromium';
  const executor = { kind: 'playwright', browser: engine } as const;

  it('TEST-6a keeps the MCP-free controller rejection budget out of the case abort', async () => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          try {
            await request.controller.perform({ type: 'press', element: SUBMIT, key: 'Enter' });
          } catch {
            // The executor deliberately retries only to prove the usecase has no MCP budget.
          }
        }
        return { outcome: 'failure' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    vi.spyOn(session, 'perform').mockRejectedValue(new AgenticTargetRejection('ambercast_perform', 'element-not-found'));
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.explanation).toBe('The AI-directed interaction did not complete successfully.');
  });

  it('TEST-6d gives a capture-time integrity failure precedence over a target rejection', async () => {
    const integrity = new IntegrityViolationError('Failure evidence violated an integrity boundary.');
    const session = createFakeBrowserSession(new Map());
    vi.spyOn(session, 'accessibilitySnapshot').mockRejectedValue(integrity);
    const executor = createFakeAiExecutor({
      async executeAgentic() {
        throw new AgenticTargetRejection('ambercast_perform', 'element-not-found', true);
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.explanation).toBe(integrity.message);
  });

  it.each([
    ['detects the executable-missing needle at the start', new Error("Executable doesn't exist at /path/to/chromium"), 'executable-missing'],
    ['detects the executable-missing needle in the middle of a message', new Error("Host system is missing dependencies.\nExecutable doesn't exist at /path"), 'executable-missing'],
    ['rejects a case-mismatched executable-missing needle', new Error("executable doesn't exist at /path"), 'launch-failed'],
    ['rejects alternate executable-missing wording', new Error('Executable does not exist at /path'), 'launch-failed'],
    ['requires the trailing space in the executable-missing needle', new Error("Executable doesn't exist at"), 'launch-failed'],
  ] as const)('%s', (_name, error, reason) => {
    expect(classifyBrowserLaunchFailure(error, executor)).toEqual({ reason, engine });
  });

  describe('SPEC-1 agentic target-rejection mapping', () => {
    const computeMissReasons = [
      'element-not-found',
      'ambiguous-match',
      'snapshot-invalid',
      'secret-contaminated',
    ] as const;
    const postBindReasons = [
      'navigation-stale',
      'fingerprint-verification-failed',
      'element-detached',
    ] as const;

    async function requestTargetRejection(
      invoke: (request: AiAgenticRequest) => Promise<void>,
      session: BrowserSession,
      step = aiStep(),
      secrets = createFakeSecretsProvider(new Map()),
    ): Promise<{ readonly caught: unknown; readonly outcome: Awaited<ReturnType<typeof run>>; readonly session: BrowserSession }> {
      let caught: unknown;
      const executor = createFakeAiExecutor({
        async executeAgentic(request) {
          try {
            await invoke(request);
          } catch (error) {
            caught = error;
          }
          return { outcome: 'failure' };
        },
      });
      const { deps, recordingStorage } = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
        resolveAiExecutor: async () => executor,
        secrets,
      });
      const testPath = await writePrompt(recordingStorage.storage);
      await seedFreshArtifacts(recordingStorage.storage, testPath, [step]);
      const outcome = await run(deps, DEFAULT_OPTIONS);
      return { caught, outcome, session };
    }

    it.each(computeMissReasons)('TEST-1a maps perform compute bind miss %s without journaling the action', async (reason) => {
      const session = createFakeBrowserSession(liveEntries([SUBMIT]));
      vi.spyOn(session, 'resolveGrounded').mockResolvedValue({ kind: 'miss', reason });
      const result = await requestTargetRejection(
        (request) => request.controller.perform({ type: 'press', element: SUBMIT, key: 'Enter' }),
        session,
      );

      expect(result.caught).toMatchObject({ tool: 'ambercast_perform', reason, exhausted: false });
      expect(result.caught).toBeInstanceOf(AgenticTargetRejection);
      expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
    });

    it.each(computeMissReasons)('TEST-1b maps evaluateAssert compute bind miss %s', async (reason) => {
      const session = createFakeBrowserSession(liveEntries([SUBMIT]));
      vi.spyOn(session, 'resolveGrounded').mockResolvedValue({ kind: 'miss', reason });
      const result = await requestTargetRejection(
        (request) => request.controller.evaluateAssert({ type: 'assert', check: 'element-visible', element: SUBMIT }).then(() => undefined),
        session,
      );

      expect(result.caught).toMatchObject({ tool: 'ambercast_evaluate_assert', reason, exhausted: false });
      expect(result.caught).toBeInstanceOf(AgenticTargetRejection);
    });

    it.each(postBindReasons)('TEST-1c maps post-bind perform rejection %s', async (reason) => {
      const session = createFakeBrowserSession(liveEntries([SUBMIT]));
      vi.spyOn(session, 'perform').mockRejectedValue(new BoundElementRejectedError(reason, `rejected: ${reason}`));
      const result = await requestTargetRejection(
        (request) => request.controller.perform({ type: 'press', element: SUBMIT, key: 'Enter' }),
        session,
      );

      expect(result.caught).toMatchObject({ tool: 'ambercast_perform', reason, exhausted: false });
      expect(result.caught).toBeInstanceOf(AgenticTargetRejection);
    });

    it.each(postBindReasons)('TEST-1d maps post-bind evaluateAssert rejection %s', async (reason) => {
      const session = createFakeBrowserSession(liveEntries([SUBMIT]));
      vi.spyOn(session, 'evaluateAssert').mockRejectedValue(new BoundElementRejectedError(reason, `rejected: ${reason}`));
      const result = await requestTargetRejection(
        (request) => request.controller.evaluateAssert({ type: 'assert', check: 'element-visible', element: SUBMIT }).then(() => undefined),
        session,
      );

      expect(result.caught).toMatchObject({ tool: 'ambercast_evaluate_assert', reason, exhausted: false });
      expect(result.caught).toBeInstanceOf(AgenticTargetRejection);
    });

    it('TEST-1e maps a fill-secret generation rejection without exposing the resolved value', async () => {
      const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY_TARGET_REJECTION}}';
      const secretValue = 'AMBERCAST_SECRET_DUMMY_TARGET_REJECTION_VALUE';
      const session = createFakeBrowserSession(liveEntries([PASSWORD]));
      vi.spyOn(session, 'fillSecret').mockRejectedValue(new BoundElementRejectedError('navigation-stale', `rejected ${secretValue}`));
      const result = await requestTargetRejection(
        (request) => request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef }),
        session,
        aiStep('recorded-ai', [secretRef]),
        createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      );

      expect(result.caught).toMatchObject({ tool: 'ambercast_perform', reason: 'navigation-stale', exhausted: false });
      expect(result.caught).toBeInstanceOf(AgenticTargetRejection);
      expect(result.caught instanceof Error ? result.caught.message : String(result.caught)).not.toContain(secretValue);
    });

    it.each([
      ['perform', (request: AiAgenticRequest) => request.controller.perform({ type: 'press', element: SUBMIT, key: 'Enter' })],
      ['evaluateAssert', (request: AiAgenticRequest) => request.controller.evaluateAssert({ type: 'assert', check: 'element-visible', element: SUBMIT }).then(() => undefined)],
    ] as const)('TEST-1f preserves provenance-invalid as a non-recoverable %s error', async (_operation, invoke) => {
      const session = createFakeBrowserSession(liveEntries([SUBMIT]));
      if (_operation === 'perform') {
        vi.spyOn(session, 'perform').mockRejectedValue(new BoundElementRejectedError('provenance-invalid', 'invalid provenance'));
      } else {
        vi.spyOn(session, 'evaluateAssert').mockRejectedValue(new BoundElementRejectedError('provenance-invalid', 'invalid provenance'));
      }
      const result = await requestTargetRejection(invoke, session);

      expect(result.caught).toBeInstanceOf(Error);
      expect(result.caught).not.toBeInstanceOf(AgenticTargetRejection);
    });
  });

  it.each([
    [true, 'The AI-directed interaction exhausted its browser target budget: ambercast_perform was rejected (element-not-found) after 3 recoverable rejections.'],
    [false, 'The AI-directed interaction was rejected by a browser target it could not resolve (ambercast_perform: element-not-found).'],
  ] as const)('TEST-6b/c selects the case explanation for exhausted=%s', async (exhausted, explanation) => {
    const executor = createFakeAiExecutor({
      async executeAgentic() {
        throw new AgenticTargetRejection('ambercast_perform', 'element-not-found', exhausted);
      },
    });
    const { deps, recordingStorage } = createScenario({ resolveAiExecutor: async () => executor });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error', explanation, steps: [{ id: 'recorded-ai', status: 'error', kind: 'environment' }],
    });
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'agentic-step-failed', exitCode: 3, details: {
      stepId: 'recorded-ai', targetRejections: 0,
    } });
  });

  it.each([
    'Executable doesn\'t exist at /path',
    {},
    undefined,
    { message: "Executable doesn't exist at /path" },
  ])('falls back for a non-Error thrown value: %j', (error) => {
    expect(classifyBrowserLaunchFailure(error, executor)).toEqual({ reason: 'launch-failed', engine });
  });

  it('falls back when an Error message is not a string', () => {
    const error = Object.defineProperty(new Error('ignored'), 'message', { value: 42 });
    expect(classifyBrowserLaunchFailure(error, executor)).toEqual({ reason: 'launch-failed', engine });
  });

  it('falls back when an Error message getter throws', () => {
    class HostileMessageError extends Error {
      constructor() {
        super('ignored');
        Object.defineProperty(this, 'message', { get() { throw new Error('hostile message getter'); } });
      }
    }
    expect(classifyBrowserLaunchFailure(new HostileMessageError(), executor)).toEqual({ reason: 'launch-failed', engine });
  });

  it('falls back when the Error instanceof check throws', () => {
    const error = new Proxy({}, { getPrototypeOf() { throw new Error('hostile prototype getter'); } });
    expect(classifyBrowserLaunchFailure(error, executor)).toEqual({ reason: 'launch-failed', engine });
  });

  it('does not inspect a cause chain', () => {
    const error = new Error('generic launch failure', { cause: new Error("Executable doesn't exist at /path") });
    expect(classifyBrowserLaunchFailure(error, executor)).toEqual({ reason: 'launch-failed', engine });
  });
});
const CREDENTIAL_LITERALS = [
  ['an sk prefix', 'sk-live-secret-value', 'credential-prefix-sk'],
  ['a GitHub token prefix', 'ghp_secret-value', 'credential-prefix-ghp'],
  ['an AWS access key prefix', 'AKIASECRET123456789', 'credential-prefix-aws-access-key'],
  ['a high-entropy token', HIGH_ENTROPY_TOKEN_LITERAL, 'high-entropy-token'],
] as const;

function withSingleAssertionObservation(deps: RunDeps): RunDeps {
  // These cases isolate non-polling behavior; TEST-B1-B8 cover retries with a positive budget.
  return { ...deps, config: { ...deps.config, targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: 0 } } } };
}

function legacyTrace(events: readonly TraceEntry[], verification: readonly TraceAssert[]): TraceRecord {
  return { events: [...events], verification: [...verification] };
}

function coveredTrace(
  events: readonly TraceEntry[],
  verification: readonly TraceAssert[],
  verificationCoverage: Readonly<Record<string, number>> = { 'dashboard-reached': 0 },
): TraceRecord {
  return { events: [...events], verification: [...verification], verificationCoverage } as TraceRecord;
}

function aiGrounding(traceRecord: TraceRecord): GroundingDocument['entries'] {
  // SPEC-3/15: historical trace fixtures named their locator `target`.
  // Normalize fixture data at the cache boundary to the v4 `element` field.
  const migrate = (entry: TraceEntry | TraceAssert) => {
    const legacy = entry as unknown as Record<string, unknown>;
    if (typeof legacy.target !== 'object' || legacy.target === null) return entry;
    const { target: element, ...rest } = legacy;
    return { ...rest, element };
  };
  return { 'recorded-ai': { kind: 'ai', trace: {
    ...traceRecord,
    events: traceRecord.events.map(migrate),
    verification: traceRecord.verification.map(migrate),
  } as TraceRecord } };
}

function passingText(text: string): TraceAssert {
  return { type: 'assert', check: 'text-visible', text };
}

function evaluateTerminalAssert(
  request: InstructionCoveredAiAgenticRequest,
  assertion: TraceAssert,
  criterionId = 'dashboard-reached',
) {
  return request.controller.evaluateAssert(assertion, criterionId);
}

function aiCalls(events: ReturnType<typeof createRecordingEventSink>): readonly Extract<RunEvent, { type: 'ai-call' }>[] {
  return events.emitted().filter((event): event is Extract<RunEvent, { type: 'ai-call' }> => event.type === 'ai-call');
}

function aiResults(events: ReturnType<typeof createRecordingEventSink>): readonly Extract<RunEvent, { type: 'ai-result' }>[] {
  return events.emitted().filter((event): event is Extract<RunEvent, { type: 'ai-result' }> => event.type === 'ai-result');
}

function expectedAiCall(
  callId: string,
  stepId: string,
  file = `${TEST_DIR}/login.test.md`,
): Extract<RunEvent, { type: 'ai-call' }> {
  return { type: 'ai-call', callId, file, attempt: 1, attemptLimit: 1, stepId };
}

function pathBAccessibilityTree(statusName = 'Resolution status'): JsonValueT {
  return {
    role: 'root',
    name: '',
    children: [{
      role: 'main',
      name: 'Application',
      children: [
        {
          role: 'form',
          name: 'Sign in',
          children: [
            { role: 'textbox', name: 'Email', children: [] },
            { role: 'button', name: 'Submit', children: [] },
          ],
        },
        { role: 'status', name: statusName, children: [] },
      ],
    }],
  };
}

function pathBSnapshot(statusName?: string): { readonly accessibilityTree: JsonValueT; readonly screenshot: Uint8Array } {
  return {
    accessibilityTree: pathBAccessibilityTree(statusName),
    screenshot: new Uint8Array([1, 2, 3]),
  };
}

function pathBFingerprint(tree: JsonValueT = pathBAccessibilityTree(), ref: ElementRef = SUBMIT): Fingerprint {
  const result = computeAccessibilityFingerprint(tree, ref, []);
  if (result.kind !== 'ok') {
    throw new Error('The Path-B fixture must contain exactly one matching target.');
  }

  return result.fingerprint;
}

async function readGrounding(storage: StorageAdapter, testPath: string): Promise<GroundingDocument> {
  const layout = createLayoutResolver({ testDir: TEST_DIR, runsDir: RUNS_DIR });
  return GroundingDocument.parse(JSON.parse(await storage.readText(layout.groundingPathFor(testPath))));
}

function configWithAiTimeout(timeoutMs: number): RunDeps['config'] {
  return {
    testDir: TEST_DIR,
    testMatch: ['**/*.test.md'],
    testIgnore: ['**/.runs/**'],
    targets: RESOLVED_TARGETS,
    defaultTarget: 'web',
    ai: { provider: 'codex', timeoutMs, maxGenerateAttempts: 2 },
    ci: { heal: false, updateGroundingCache: false },
    grounding: { repositoryPolicy: 'committed', localWriteBack: 'auto' },
    secrets: { allow: [] },
  };
}

function expectAiTimeoutOutcome(outcome: Awaited<ReturnType<typeof run>>, stepId: string): void {
  expect(outcome.results[0]?.error).toBeInstanceOf(AiExecutorUnavailableError);
  expect(outcome.results[0]?.error).toMatchObject({
    kind: 'ai-executor-unavailable',
    message: AI_TIMEOUT_MESSAGE,
  });
  expect(outcome.results[0]?.result).toMatchObject({
    status: 'error',
    steps: [{ id: stepId, status: 'error', kind: 'environment' }],
    explanation: AI_TIMEOUT_MESSAGE,
  });
}

function expectCallerAbortOutcome(
  outcome: Awaited<ReturnType<typeof run>>,
  stepId: string,
): void {
  expect(outcome.results[0]?.error).toBeUndefined();
  // SPEC-16: caller cancellation is the interrupted case path.
  expect(outcome.results[0]?.result).toMatchObject({
    status: 'error',
    steps: [{ id: stepId, status: 'error', kind: 'environment' }],
    explanation: 'The run was interrupted.',
  });
}

function runWithinAiTimeoutTestWindow(deps: RunDeps): Promise<Awaited<ReturnType<typeof run>>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('The run did not settle after the configured AI timeout elapsed.'));
    }, 1_000);
    void run(deps, DEFAULT_OPTIONS).then(
      (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function runFailureEvidenceScenario(
  session: BrowserSession,
  secretValues: ReadonlyMap<string, string>,
): Promise<Awaited<ReturnType<typeof run>>> {
  const secretRefs = [...secretValues.keys()];
  const { deps, recordingStorage } = createScenario({
    uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    secrets: createFakeSecretsProvider(secretValues),
  });
  const testPath = await writePrompt(
    recordingStorage.storage,
    'login.test.md',
    PROMPT,
  );
  const fillSteps: TestStep[] = secretRefs.map((secretRef, index) => ({
    id: `fill-secret-${index}`,
    kind: 'action',
    action: 'fill-secret',
    target: PASSWORD, intent: PASSWORD_INTENT,
    secretRef,
  }));
  await seedFreshArtifacts(
    recordingStorage.storage,
    testPath,
    [
      ...fillSteps,
      { id: 'assert-dashboard', kind: 'assert', check: 'text-visible', text: 'Dashboard' },
    ],
    elementGrounding(fillSteps.map(({ id }) => id), {}, FINGERPRINT, intentDigestsFor(fillSteps)),
  );

  return run(deps, DEFAULT_OPTIONS);
}

describe('run', () => {
  it('keeps the shared run success-span fixture locally re-extractable', () => {
    expect(validateCommittedInstructionCoverage(
      DEFAULT_INSTRUCTION_COVERAGE,
      normalizeTestMd(PROMPT),
    )).toEqual({
      success: true,
      data: [expect.objectContaining({ text: 'When I submit valid credentials, I reach the dashboard.' })],
    });
  });

  it('reports a missing plan as exit-4 failure before resolving a browser driver', async () => {
    const { deps, uiExecutor, recordingStorage } = createScenario();
    await writePrompt(recordingStorage.storage);

    const outcome = await run({ ...deps, config: { ...deps.config, secrets: { allow: [] } } }, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(MissingPlanError);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'missing-plan', exitCode: 4 });
    expect(uiExecutor).not.toHaveBeenCalled();
  });

  it.each([
    ['parseable non-canonical JSON', async (storage: StorageAdapter, testPath: string) => {
      await createFreshPlan(storage, testPath);
      const planPath = `${TEST_DIR}/login.ambercast.plan.json`;
      const canonical = await storage.readText(planPath);
      await storage.writeText(planPath, `${JSON.stringify(JSON.parse(canonical), null, 4)}\n`);
    }],
    ['unparseable JSON', async (storage: StorageAdapter) => {
      await storage.writeText(`${TEST_DIR}/login.ambercast.plan.json`, '{ malformed');
    }],
    ['schema-invalid JSON', async (storage: StorageAdapter) => {
      await storage.writeText(`${TEST_DIR}/login.ambercast.plan.json`, JSON.stringify({ schemaVersion: 2, steps: [{ id: 'missing-kind' }] }));
    }],
  ] as const)('reports %s as an integrity violation before resolving a browser driver', async (_description, arrangePlan) => {
    const { deps, uiExecutor, recordingStorage } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage);
    await arrangePlan(recordingStorage.storage, testPath);

    const outcome = await run({ ...deps, config: { ...deps.config, secrets: { allow: [] } } }, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'integrity-violation', exitCode: 4 });
    expect(uiExecutor).not.toHaveBeenCalled();
  });

  it('TEST-7b reports the released 0.7.0 save-note plan as STALE_PLAN without resolve', async () => {
    const { deps, uiExecutor, recordingStorage } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage, 'save-note.test.md',
      readFileSync(new URL('../../fixtures/v0.7.0-save-note/save-note.test.md', import.meta.url), 'utf8'));
    for (const [path, name] of [
      [deps.layout.planPathFor(testPath), 'save-note.ambercast.plan.json'],
      [deps.layout.groundingPathFor(testPath), 'save-note.ambercast.grounding.json'],
    ]) {
      await recordingStorage.storage.writeText(path!, readFileSync(new URL(`../../fixtures/v0.7.0-save-note/${name}`, import.meta.url), 'utf8'));
    }
    const outcome = await run(deps, { ...DEFAULT_OPTIONS, files: [testPath], resolve: false });
    const report = buildRunReport({ outcome, options: { allowEmpty: false, list: false }, startedAt: '2026-10-13T00:00:00Z', durationMs: 0 });
    expect(report.envelope.errors).toEqual([expect.objectContaining({ code: 'STALE_PLAN' })]);
    expect(report.exitCode).toBe(4);
    assertDiagnosable(report.envelope);
    assertZeroAiCalls(report.envelope);
    expect(uiExecutor).not.toHaveBeenCalled();
  });

  it('TEST-1 replays a fresh navigate URL with literal bare braces', async () => {
    const { deps, recordingStorage, sessionFactory } = createScenario();
    const onPerform = vi.fn();
    sessionFactory.mockReturnValue(createFakeBrowserSession(new Map(), { onPerform }));
    const storage = recordingStorage.storage;
    const testPath = await writePrompt(storage);
    await createFreshPlan(storage, testPath, [
      { id: 'visit', kind: 'action', action: 'navigate', url: '/{{publicUrl}}' },
    ]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results).toMatchObject([{ result: { status: 'passed', aiCalls: 0 } }]);
    expect(onPerform.mock.calls).toStrictEqual([[{
      type: 'navigate', url: '/{{publicUrl}}',
    }]]);
  });

  it('TEST-1 rejects a plan made with the old producer fingerprints', async () => {
    const { deps, recordingStorage } = createScenario();
    const storage = recordingStorage.storage;
    const testPath = await writePrompt(storage);
    const plan = await createFreshPlan(storage, testPath, [
      { id: 'open-dashboard', kind: 'action', action: 'navigate', url: '/dashboard' },
    ]);
    const inputsDigest = computeInputsDigest({
      normalizedTestMd: normalizeTestMd(PROMPT),
      schemaVersion: plan.schemaVersion,
      generatorPromptTemplateFingerprint: '90af9b1b05b4b37057cdf8b2c52e24998474bc79c6c402482f7d137248f8e535',
      planProducerBundleFingerprint: '2813562340845d7d78a8c46b0417ed2fac4571f88d2b270c388983c77af15020',
      targetDefinitions: plan.targets,
    });
    await storage.writeText(deps.layout.planPathFor(testPath), toCanonicalArtifactText({ ...plan, source: { inputsDigest } } as unknown as JsonValueT));
    const outcome = await run(deps, DEFAULT_OPTIONS);
    const report = buildRunReport({ outcome, options: DEFAULT_OPTIONS, startedAt: '2026-10-13T00:00:00Z', durationMs: 0 });
    expect(report.envelope.errors?.map(({ code }) => code)).toStrictEqual(['STALE_PLAN']);
  });

  it('reports a canonical plan with an old inputs digest as stale before resolving a browser driver', async () => {
    const { deps, uiExecutor, recordingStorage } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage);
    const plan = await createFreshPlan(recordingStorage.storage, testPath, [
      { id: 'open-dashboard', kind: 'action', action: 'navigate', url: '/dashboard' },
    ]);
    await recordingStorage.storage.writeText(
      `${TEST_DIR}/login.ambercast.plan.json`,
      toCanonicalArtifactText({ ...plan, source: { inputsDigest: 'f'.repeat(64) } } as unknown as JsonValueT),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(StaleIrError);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'stale-ir', exitCode: 4 });
    expect(uiExecutor).not.toHaveBeenCalled();
  });

  it('TEST-L5 rejects a locale-changed config before any browser session launches', async () => {
    const { deps, uiExecutor, recordingStorage } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage);
    const plan = await createFreshPlan(recordingStorage.storage, testPath, [
      { id: 'open-dashboard', kind: 'action', action: 'navigate', url: '/dashboard' },
    ]);
    const japaneseTargets = { web: { ...plan.targets.web!, locale: 'ja-JP' } };
    const japanesePlan = {
      ...plan,
      targets: japaneseTargets,
      source: { inputsDigest: computeInputsDigest({
        normalizedTestMd: normalizeTestMd(PROMPT),
        schemaVersion: 5,
        generatorPromptTemplateFingerprint: promptTemplateFingerprint(),
        planProducerBundleFingerprint: planProducerBundleFingerprint(),
        targetDefinitions: japaneseTargets,
      }) },
    };
    await recordingStorage.storage.writeText(deps.layout.planPathFor(testPath), toCanonicalArtifactText(japanesePlan as unknown as JsonValueT));
    const config = { ...deps.config, targets: { web: { ...RESOLVED_TARGETS.web, locale: 'en-US' } } };
    const outcome = await run({ ...deps, config }, DEFAULT_OPTIONS);
    expect(outcome.results[0]?.error).toBeInstanceOf(StaleIrError);
    expect(outcome.results[0]?.error).toMatchObject({ exitCode: 4 });
    expect(uiExecutor).not.toHaveBeenCalled();
  });

  it('rejects legacy secret syntax before target resolution or browser launch', async () => {
    const { deps, uiExecutor, recordingStorage } = createScenario();
    await writePrompt(recordingStorage.storage, 'login.test.md', `${PROMPT}\n@ambercast-${'secret'} {{secrets.FOO}}\n`);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    // SPEC-C1 C1-12
    expect(outcome.results[0]?.error).toBeInstanceOf(SecretSyntaxRejectedError);
    expect(outcome.results[0]?.error).toMatchObject({
      details: { hint: 'Delete the offending line(s) and re-run `ambercast generate`.' },
    });
    expect(outcome.results[0]?.error).not.toBeInstanceOf(TargetUnresolvedError);
    expect(uiExecutor).not.toHaveBeenCalled();
  });

  it('rejects legacy secret syntax with no browser or provider calls', async () => {
    const { deps, uiExecutor, recordingStorage, resolveAiExecutor } = createScenario();
    await writePrompt(recordingStorage.storage, 'login.test.md', `${PROMPT}\n{{secrets.FOO}}\n`);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(SecretSyntaxRejectedError);
    expect(uiExecutor).not.toHaveBeenCalled();
    expect(resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('requires configured consent for committed secret uses before browser launch', async () => {
    const { deps, uiExecutor, recordingStorage, resolveAiExecutor } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{
      id: 'fill-password', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef: '{{secrets.LOGIN_PASSWORD}}',
    }]);

    const outcome = await run({ ...deps, config: { ...deps.config, secrets: { allow: [] } } }, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(SecretConsentRequiredError);
    expect(uiExecutor).not.toHaveBeenCalled();
    expect(resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('denies committed secret uses when the optional consent dependency is absent', async () => {
    const { deps, uiExecutor, recordingStorage } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{
      id: 'fill-password', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef: '{{secrets.LOGIN_PASSWORD}}',
    }]);
    const { secrets: _secrets, ...configWithoutSecrets } = deps.config;

    const outcome = await run({ ...deps, config: configWithoutSecrets }, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(SecretConsentRequiredError);
    expect(uiExecutor).not.toHaveBeenCalled();
  });

  it('accepts every committed secret use when consent allows all names', async () => {
    const scenario = createScenario();
    const { deps, uiExecutor, recordingStorage } = scenario;
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{
      id: 'fill-password', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef: '{{secrets.LOGIN_PASSWORD}}',
    }]);

    const outcome = await run({ ...deps, config: { ...deps.config, secrets: { allow: '*' } } }, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).not.toBeInstanceOf(SecretConsentRequiredError);
    expect(uiExecutor).toHaveBeenCalled();
  });

  it('rejects committed secret refs that collide in environment-variable space before browser launch', async () => {
    const { deps, uiExecutor, recordingStorage, resolveAiExecutor } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'first', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef: '{{secrets.FOO_BAR}}' },
      { id: 'second', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef: '{{secrets.FOO.BAR}}' },
    ]);

    const outcome = await run({ ...deps, config: { ...deps.config, secrets: { allow: '*' } } }, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(SecretEnvVarCollisionError);
    expect(uiExecutor).not.toHaveBeenCalled();
    expect(resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('rejects a v2 committed secret-span field at the strict plan-read boundary', async () => {
    const { deps, uiExecutor, recordingStorage } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage);
    const plan = await createFreshPlan(recordingStorage.storage, testPath, []);
    await recordingStorage.storage.writeText(`${TEST_DIR}/login.ambercast.plan.json`, toCanonicalArtifactText({
      ...plan,
      steps: [{ id: 'fill-password', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef: '{{secrets.FOO}}', ['secretGrant' + 'Span']: { startLine: 1, endLine: 1 } }],
    } as unknown as JsonValueT));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(uiExecutor).not.toHaveBeenCalled();
  });

  it('replays normally when every fill-secret and AI-step secret ref is allowed', async () => {
    const secretRef = '{{secrets.LOGIN_PASSWORD}}';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]));
    const uiExecutor = vi.fn(() => createFakeUiExecutor(() => session));
    const { deps, events: _events, recordingStorage, resolveAiExecutor: _resolveAiExecutor } = createScenario({
      uiExecutor,
      secrets: createFakeSecretsProvider(new Map([[secretRef, 'resolved-at-run-time']])),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'fill-password', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
        aiStep('recorded-ai', [secretRef]),
      ],
      {
        ...elementGrounding(['fill-password'], {}, FINGERPRINT, intentDigestsFor([
          { id: 'fill-password', kind: 'action', action: 'fill-secret', intent: PASSWORD_INTENT, secretRef },
        ])),
        ...aiGrounding(coveredTrace([], [passingText('Dashboard')])),
      },
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({ status: 'passed', aiCalls: 0 });
    expect(outcome.results[0]?.error).toBeUndefined();
    expect(uiExecutor).toHaveBeenCalledTimes(1);
  });

  // SPEC-9/10: run has no selected Target; Plan targets define execution.
  it('reports a source prompt read failure as a pre-dispatch filesystem error', async () => {
    const { deps, uiExecutor, recordingStorage } = createScenario();
    await writePrompt(recordingStorage.storage);
    vi.spyOn(recordingStorage.storage, 'readText').mockRejectedValueOnce(new Error('prompt volume unavailable'));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(FsIoError);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'fs-io-error', exitCode: 3 });
    expect(outcome.results[0]?.result).toMatchObject({ status: 'error', steps: [] });
    expect(uiExecutor).not.toHaveBeenCalled();
  });

  it('SPEC-10 rejects a plan target missing from config before digest comparison', async () => {
    const { deps, uiExecutor, recordingStorage } = createScenario({
      config: {
        testDir: TEST_DIR,
        testMatch: ['**/*.test.md'],
        testIgnore: [],
        targets: RESOLVED_TARGETS,
        ai: { provider: 'codex', timeoutMs: 120_000, maxGenerateAttempts: 2 },
        ci: { heal: false, updateGroundingCache: false },
        grounding: { repositoryPolicy: 'committed', localWriteBack: 'auto' },
      },
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await createFreshPlan(recordingStorage.storage, testPath, [
      { id: 'open-dashboard', kind: 'action', action: 'navigate', target: 'not-configured', url: '/dashboard' },
    ], { 'not-configured': { surface: 'web', baseUrl: 'https://other.example.test' } });

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(TargetUnresolvedError);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'target-unresolved', exitCode: 2, details: { target: 'not-configured' } });
    expect(uiExecutor).not.toHaveBeenCalled();
  });

  it('reports aiCalls zero for a full grounding-cache hit and emits no AI lifecycle event', async () => {
    const closed = vi.fn();
    const session = createFakeBrowserSession(liveEntries([SUBMIT, EMAIL]), { onClose: closed });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const steps: TestStep[] = [
      { id: 'click-submit', kind: 'action', action: 'click', intent: SUBMIT_INTENT },
      { id: 'fill-email', kind: 'action', action: 'fill', target: EMAIL, intent: EMAIL_INTENT, value: 'person@example.test' },
    ];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps, elementGrounding(['click-submit', 'fill-email'], {}, FINGERPRINT, {
      'click-submit': sha256HexOfCanonicalJson({ stepKind: 'action', operation: 'click', intent: SUBMIT_INTENT }),
      'fill-email': sha256HexOfCanonicalJson({ stepKind: 'action', operation: 'fill', intent: EMAIL_INTENT }),
    }));
    const derive = vi.spyOn(planInputProvenance, 'deriveCurrentPlanInputProvenance');

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({ status: 'passed', aiCalls: 0 });
    expect(derive).toHaveBeenCalled();
    expect(events.emitted()).toEqual([
      { type: 'step-start', stepId: 'click-submit' },
      { type: 'step-result', stepId: 'click-submit', via: 'grounding' },
      { type: 'step-start', stepId: 'fill-email' },
      { type: 'step-result', stepId: 'fill-email', via: 'grounding' },
    ]);
    expect(aiCalls(events)).toEqual([]);
    expect(aiResults(events)).toEqual([]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('materializes ordinary actions through BrowserSession.perform and secret values through fillSecret', async () => {
    const performed: PerformableAction[] = [];
    const filled: unknown[] = [];
    const session = createFakeBrowserSession(liveEntries([SUBMIT, EMAIL, PASSWORD]), {
      onPerform(action) {
        performed.push(action);
      },
      onFillSecret(action) {
        filled.push(action);
      },
    });
    const secretRef = '{{secrets.auth.password}}';
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, 'not-in-the-plan']])),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    const steps: TestStep[] = [
      { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
      { id: 'open-dashboard', kind: 'action', action: 'navigate', url: '/dashboard' },
      { id: 'press-enter', kind: 'action', action: 'press', target: EMAIL, intent: EMAIL_INTENT, key: 'Enter' },
      { id: 'fill-email', kind: 'action', action: 'fill', target: EMAIL, intent: EMAIL_INTENT, value: 'person@example.test' },
      { id: 'fill-password', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
    ];
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      steps,
      elementGrounding(['click-submit', 'press-enter', 'fill-email', 'fill-password'], { 'press-enter': EMAIL }, FINGERPRINT, intentDigestsFor(steps)),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(performed).toEqual([
      { type: 'click', target: boundTarget(SUBMIT, FINGERPRINT) },
      { type: 'navigate', url: '/dashboard' },
      { type: 'press', target: boundTarget(EMAIL, FINGERPRINT), key: 'Enter' },
      { type: 'fill', target: boundTarget(EMAIL, FINGERPRINT), value: 'person@example.test' },
    ]);
    expect(filled).toEqual([{
      type: 'fill-secret',
      target: boundTarget(PASSWORD, FINGERPRINT),
      value: 'not-in-the-plan',
      policy: baseUrlSecretPolicy(secretRef, TARGETS.web),
    }]);
  });

  it('rejects a cross-origin deterministic navigate before it reaches the browser', async () => {
    const session = createFakeBrowserSession(new Map());
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'leave-target', kind: 'action', action: 'navigate', url: 'https://evil.test/phish' },
    ]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(outcome.results[0]?.error).not.toBeInstanceOf(PlanNavigationResolutionError);
    expect(session.operations()).toEqual([]);
  });

  it('rejects a same-origin-looking blob: deterministic navigate before it reaches the browser', async () => {
    const session = createFakeBrowserSession(new Map());
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'leave-target', kind: 'action', action: 'navigate', url: 'blob:https://example.test/guard-test' },
    ]);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error).not.toBeInstanceOf(PlanNavigationResolutionError);
    expect(error?.message).toBe('A navigation URL must use the replay target\'s HTTP(S) scheme.');
    expect(session.operations()).toEqual([]);
  });

  it('allows same-origin absolute and relative deterministic navigate URLs', async () => {
    const session = createFakeBrowserSession(new Map());
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'open-same-origin', kind: 'action', action: 'navigate', url: 'https://example.test/ok' },
      { id: 'open-relative', kind: 'action', action: 'navigate', url: '/relative' },
    ]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(session.operations()).toEqual([
      { type: 'perform', action: { type: 'navigate', url: 'https://example.test/ok' } },
      { type: 'perform', action: { type: 'navigate', url: '/relative' } },
    ]);
  });

  it('preserves the repairable class for an unresolvable deterministic navigate URL through redaction', async () => {
    const session = createFakeBrowserSession(new Map());
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'open-malformed', kind: 'action', action: 'navigate', url: 'https://[::1' },
    ]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(PlanNavigationResolutionError);
    expect(session.operations()).toEqual([]);
  });

  it('keeps an unresolvable fresh agentic navigate URL fail-closed as the base integrity class', async () => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'navigate', url: 'https://[::1' });
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error).not.toBeInstanceOf(PlanNavigationResolutionError);
    expect(session.operations()).toEqual([]);
  });

  it('does not retain a captured hostname in a rejected deterministic navigate result', async () => {
    const capturedHost = 'SENTINEL-HOST';
    const session = createFakeBrowserSession(liveEntries([EMAIL]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: capturedHost, value: 'unused' }]]),
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'capture-host', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'captured' },
        { id: 'leave-target', kind: 'action', action: 'navigate', url: 'https://{{run.captured}}.evil.test' },
      ],
      elementGrounding(['capture-host'], {}, FINGERPRINT, intentDigestsFor([
        { id: 'capture-host', kind: 'capture', intent: EMAIL_INTENT, variable: 'captured' },
      ])),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const serializedResult = JSON.stringify(outcome.results[0]);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(serializedResult).not.toContain(capturedHost);
    expect(serializedResult).not.toContain(capturedHost.toLowerCase());
  });

  it('captures text and interpolates it in the middle of a later action value', async () => {
    const performed: PerformableAction[] = [];
    const session = createFakeBrowserSession(liveEntries([EMAIL, SUBMIT]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: 'Ari', value: 'wrong-mode' }]]),
      onPerform(action) {
        performed.push(action);
      },
    });
    const captureValue = vi.spyOn(session, 'captureValue');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const steps: TestStep[] = [
      { id: 'capture-name', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'name' },
      { id: 'fill-greeting', kind: 'action', action: 'fill', target: SUBMIT, intent: SUBMIT_INTENT, value: 'Hello, {{run.name}}!' },
    ];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps, elementGrounding(['capture-name', 'fill-greeting'], {}, FINGERPRINT, intentDigestsFor(steps)));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(captureValue).toHaveBeenCalledWith(boundTarget(EMAIL, FINGERPRINT), 'text');
    expect(performed).toEqual([{ type: 'fill', target: boundTarget(SUBMIT, FINGERPRINT), value: 'Hello, Ari!' }]);
  });

  it.each([
    ['an uncaptured single-segment reference', 'before {{run.missing}} after'],
    ['a multi-segment reference', 'before {{run.profile.name}} after'],
  ] as const)('aborts %s before consulting grounding and closes the session', async (_description, value) => {
    const closed = vi.fn();
    const session = createFakeBrowserSession(liveEntries([EMAIL]), { onClose: closed });
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const steps: TestStep[] = [
      { id: 'before-reference', kind: 'action', action: 'navigate', url: '/before' },
      { id: 'fill-reference', kind: 'action', action: 'fill', target: EMAIL, intent: EMAIL_INTENT, value },
      { id: 'after-reference', kind: 'action', action: 'navigate', url: '/after' },
    ];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps, elementGrounding(['fill-reference']));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expectStopgapOutcome(outcome, 'fill-reference', 'after-reference',
      value.includes('profile') ? 'run-reference-invalid' : 'run-value-missing', 'before-reference');
    expect(resolveGrounded).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('resolves a fill-secret immediately before fillSecret without exposing the secret to the plan', async () => {
    const calls: string[] = [];
    const secretRef = '{{secrets.auth.password}}';
    const secrets = createFakeSecretsProvider(new Map([[secretRef, 'resolved-at-run-time']]));
    const resolve = vi.spyOn(secrets, 'resolve').mockImplementation((ref) => {
      calls.push(`secret:${ref}`);
      return 'resolved-at-run-time';
    });
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onFillSecret() {
        calls.push('fillSecret');
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    const steps: TestStep[] = [{ id: 'fill-password', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef }];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps, elementGrounding(['fill-password'], {}, FINGERPRINT, intentDigestsFor(steps)));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(resolve).toHaveBeenCalledWith(secretRef);
    expect(calls).toEqual([`secret:${secretRef}`, 'fillSecret']);
  });

  it('fails closed for an unresolved fill-secret without calling fillSecret and closes the session', async () => {
    const closed = vi.fn();
    const fillSecret = vi.fn();
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), { onFillSecret: fillSecret, onClose: closed });
    const secretRef = '{{secrets.auth.password}}';
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map()),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    const steps: TestStep[] = [
      { id: 'fill-password', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'after-password', kind: 'action', action: 'navigate', url: '/after' },
    ];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps, elementGrounding(['fill-password']));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(SecretUnresolvedError);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'secret-unresolved', exitCode: 2 });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [
        { id: 'fill-password', status: 'error', kind: 'environment' },
        { id: 'after-password', status: 'skipped' },
      ],
    });
    expect(fillSecret).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  describe('secret-sink origins', () => {
    const SECRET_REF = '{{secrets.auth.password}}';
    const SECRET_VALUE = 'resolved-at-run-time';
    const FILL_STEP: TestStep = {
      id: 'fill-password',
      kind: 'action',
      action: 'fill-secret',
      target: PASSWORD, intent: PASSWORD_INTENT,
      secretRef: SECRET_REF,
    };
    const DENY_EVERYWHERE_TARGETS: RunDeps['config']['targets'] = {
      web: {
        ...RESOLVED_TARGETS.web,
        secretSinkOrigins: { [SECRET_REF]: [] },
      },
    };
    const DENY_EVERYWHERE_TARGET_DEFINITIONS: PlanDocument['targets'] = {
      web: {
        ...TARGETS.web,
        secretSinkOrigins: { [SECRET_REF]: [] },
      },
    };
    const IDP_ONLY_TARGETS: RunDeps['config']['targets'] = {
      web: {
        ...RESOLVED_TARGETS.web,
        secretSinkOrigins: { [SECRET_REF]: ['https://idp.example.test'] },
      },
    };
    const IDP_ONLY_TARGET_DEFINITIONS: PlanDocument['targets'] = {
      web: {
        ...TARGETS.web,
        secretSinkOrigins: { [SECRET_REF]: ['https://idp.example.test'] },
      },
    };

    it('never resolves a deterministic secret when its sink origin is denied', async () => {
      const session = createFakeBrowserSession(liveEntries([PASSWORD]));
      const secrets = createFakeSecretsProvider(new Map([[SECRET_REF, SECRET_VALUE]]));
      const resolve = vi.spyOn(secrets, 'resolve');
      const { deps, recordingStorage } = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
        config: { ...createScenario().deps.config, targets: DENY_EVERYWHERE_TARGETS },
        secrets,
      });
      const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
      await seedFreshArtifacts(recordingStorage.storage, testPath, [FILL_STEP], elementGrounding([FILL_STEP.id]), DENY_EVERYWHERE_TARGET_DEFINITIONS);

      const outcome = await run(deps, DEFAULT_OPTIONS);

      expectSecretSinkOriginViolation(outcome.results[0]?.error, {
        secretRef: SECRET_REF,
        allowedOrigins: [],
        source: 'configured',
      });
      expect(resolve).not.toHaveBeenCalled();
      expect(session.operations()).toEqual([]);
    });

    it('rejects a denied fill-secret sink before binding takes an accessibility snapshot', async () => {
      const session = createFakeBrowserSession(liveEntries([PASSWORD]));
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot');
      const secrets = createFakeSecretsProvider(new Map([[SECRET_REF, SECRET_VALUE]]));
      const { deps, recordingStorage } = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
        config: { ...createScenario().deps.config, targets: DENY_EVERYWHERE_TARGETS },
        secrets,
      });
      const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
      await seedFreshArtifacts(recordingStorage.storage, testPath, [FILL_STEP], elementGrounding([FILL_STEP.id]), DENY_EVERYWHERE_TARGET_DEFINITIONS);

      const outcome = await run(deps, DEFAULT_OPTIONS);

      expectSecretSinkOriginViolation(outcome.results[0]?.error, {
        secretRef: SECRET_REF,
        allowedOrigins: [],
        source: 'configured',
      });
      expect(snapshots).toHaveBeenCalledTimes(0);
    });

    it('never resolves an agentic secret when its sink origin is denied', async () => {
      const session = createFakeBrowserSession(liveEntries([PASSWORD]));
      const secrets = createFakeSecretsProvider(new Map([[SECRET_REF, SECRET_VALUE]]));
      const resolve = vi.spyOn(secrets, 'resolve');
      const executor = createFakeAiExecutor({
        async executeAgentic(request) {
          await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: SECRET_REF });
          return { outcome: 'success' };
        },
      });
      const { deps, recordingStorage } = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
        config: { ...createScenario().deps.config, targets: DENY_EVERYWHERE_TARGETS },
        resolveAiExecutor: async () => executor,
        secrets,
      });
      const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
      await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep('recorded-ai', [SECRET_REF])], {}, DENY_EVERYWHERE_TARGET_DEFINITIONS);

      const outcome = await run(deps, DEFAULT_OPTIONS);

      expectSecretSinkOriginViolation(outcome.results[0]?.error, {
        secretRef: SECRET_REF,
        allowedOrigins: [],
        source: 'configured',
      });
      expect(resolve).not.toHaveBeenCalled();
      expect(session.operations()).toEqual([]);
    });

    it.each([
      ['allows the default policy at the base URL origin', RESOLVED_TARGETS, TARGETS, TARGETS.web.baseUrl, true],
      ['denies the default policy at a different origin', RESOLVED_TARGETS, TARGETS, 'https://idp.example.test/login', false],
    ] as const)('%s', async (_description, targets, targetDefinitions, currentUrl, allowed) => {
      const session = createFakeBrowserSession(liveEntries([PASSWORD]), { currentUrl });
      const { deps, recordingStorage } = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
        config: { ...createScenario().deps.config, targets },
        secrets: createFakeSecretsProvider(new Map([[SECRET_REF, SECRET_VALUE]])),
      });
      const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
      await seedFreshArtifacts(recordingStorage.storage, testPath, [FILL_STEP], elementGrounding([FILL_STEP.id], {}, FINGERPRINT, intentDigestsFor([FILL_STEP])), targetDefinitions);

      const outcome = await run(deps, DEFAULT_OPTIONS);

      if (allowed) {
        expect(outcome.results[0]?.result.status).toBe('passed');
        expect(session.operations()).toContainEqual({
          type: 'fill-secret',
          target: boundTarget(PASSWORD, FINGERPRINT),
          value: SECRET_VALUE,
          policy: baseUrlSecretPolicy(SECRET_REF, targets.web),
        });
      } else {
        expectSecretSinkOriginViolation(outcome.results[0]?.error, baseUrlSecretPolicy(SECRET_REF, targets.web));
        expect(session.operations().filter((operation) => operation.type === 'fill-secret')).toEqual([]);
      }
    });

    it('allows an explicit IdP origin while denying the target base URL as a replacement policy', async () => {
      const allowedSession = createFakeBrowserSession(liveEntries([PASSWORD]));
      setFakeCurrentUrl(allowedSession, 'https://idp.example.test/login');
      const allowedScenario = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => allowedSession)),
        config: { ...createScenario().deps.config, targets: IDP_ONLY_TARGETS },
        discoverTestFiles: vi.fn(async () => ['allowed.test.md']),
        secrets: createFakeSecretsProvider(new Map([[SECRET_REF, SECRET_VALUE]])),
      });
      const allowedPath = await writePrompt(allowedScenario.recordingStorage.storage, 'allowed.test.md', PROMPT);
      await seedFreshArtifacts(allowedScenario.recordingStorage.storage, allowedPath, [FILL_STEP], elementGrounding([FILL_STEP.id], {}, FINGERPRINT, intentDigestsFor([FILL_STEP])), IDP_ONLY_TARGET_DEFINITIONS);

      const allowedOutcome = await run(allowedScenario.deps, DEFAULT_OPTIONS);

      expect(allowedOutcome.results[0]?.result.status).toBe('passed');
      expect(allowedSession.operations()).toContainEqual({
        type: 'fill-secret',
        target: boundTarget(PASSWORD, FINGERPRINT),
        value: SECRET_VALUE,
        policy: {
          secretRef: SECRET_REF,
          allowedOrigins: ['https://idp.example.test'],
          source: 'configured',
        },
      });

      const deniedSession = createFakeBrowserSession(liveEntries([PASSWORD]));
      const deniedScenario = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => deniedSession)),
        config: { ...createScenario().deps.config, targets: IDP_ONLY_TARGETS },
        discoverTestFiles: vi.fn(async () => ['denied.test.md']),
        secrets: createFakeSecretsProvider(new Map([[SECRET_REF, SECRET_VALUE]])),
      });
      const deniedPath = await writePrompt(deniedScenario.recordingStorage.storage, 'denied.test.md', PROMPT);
      await seedFreshArtifacts(deniedScenario.recordingStorage.storage, deniedPath, [FILL_STEP], elementGrounding([FILL_STEP.id], {}, FINGERPRINT, intentDigestsFor([FILL_STEP])), IDP_ONLY_TARGET_DEFINITIONS);

      const deniedOutcome = await run(deniedScenario.deps, DEFAULT_OPTIONS);

      expectSecretSinkOriginViolation(deniedOutcome.results[0]?.error, {
        secretRef: SECRET_REF,
        allowedOrigins: ['https://idp.example.test'],
        source: 'configured',
      });
      expect(deniedSession.operations().filter((operation) => operation.type === 'fill-secret')).toEqual([]);
    });

    it('keeps trace priming while rejecting the replayed fill before the browser and agentic fallback', async () => {
      const session = createFakeBrowserSession(liveEntries([PASSWORD]), { currentUrl: 'https://idp.example.test/login' });
      const secrets = createFakeSecretsProvider(new Map([[SECRET_REF, SECRET_VALUE]]));
      const resolve = vi.spyOn(secrets, 'resolve');
      const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => createFakeAiExecutor({
        async executeAgentic() {
          throw new Error('A rejected trace must not start a fresh agentic fallback.');
        },
      }));
      const { deps, recordingStorage } = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
        resolveAiExecutor,
        secrets,
      });
      const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
      await seedFreshArtifacts(
        recordingStorage.storage,
        testPath,
        [aiStep('recorded-ai', [SECRET_REF])],
        aiGrounding(coveredTrace([{ type: 'fill-secret', element: PASSWORD, secretRef: SECRET_REF }], [passingText('Dashboard')])),
      );

      const outcome = await run(deps, DEFAULT_OPTIONS);

      expectSecretSinkOriginViolation(outcome.results[0]?.error, baseUrlSecretPolicy(SECRET_REF, TARGETS.web));
      expect(resolve).toHaveBeenCalledWith(SECRET_REF);
      expect(session.operations().filter((operation) => operation.type === 'fill-secret')).toEqual([]);
      expect(resolveAiExecutor).not.toHaveBeenCalled();
    });

    it('uses live config rather than a forged plan target snapshot in either direction', async () => {
      const narrowSession = createFakeBrowserSession(liveEntries([PASSWORD]), { currentUrl: 'https://idp.example.test/login' });
      const narrowSecrets = createFakeSecretsProvider(new Map([[SECRET_REF, SECRET_VALUE]]));
      const narrowResolve = vi.spyOn(narrowSecrets, 'resolve');
      const narrowSessionFactory = vi.fn(() => narrowSession);
      const narrowDriver = vi.fn<RunDeps['uiExecutor']>(() => createFakeUiExecutor(narrowSessionFactory));
      const narrowCurrentUrl = vi.spyOn(narrowSession, 'currentUrl');
      const narrowScenario = createScenario({
        uiExecutor: narrowDriver,
        discoverTestFiles: vi.fn(async () => ['narrow.test.md']),
        secrets: narrowSecrets,
      });
      const narrowPath = await writePrompt(narrowScenario.recordingStorage.storage, 'narrow.test.md', PROMPT);
      const narrowPlan = await createFreshPlan(narrowScenario.recordingStorage.storage, narrowPath, [FILL_STEP]);
      const narrowLayout = createLayoutResolver({ testDir: TEST_DIR, runsDir: RUNS_DIR });
      await narrowScenario.recordingStorage.storage.writeText(
        narrowLayout.planPathFor(narrowPath),
        toCanonicalArtifactText({
          ...narrowPlan,
          targets: {
            web: {
              ...narrowPlan.targets.web!,
              secretSinkOrigins: { [SECRET_REF]: ['https://idp.example.test'] },
            },
          },
        } as unknown as JsonValueT),
      );

      const narrowOutcome = await run(narrowScenario.deps, DEFAULT_OPTIONS);

      expectSecretSinkOriginViolation(narrowOutcome.results[0]?.error, baseUrlSecretPolicy(SECRET_REF, TARGETS.web));
      expect(narrowDriver).toHaveBeenCalled();
      expect(narrowSessionFactory).toHaveBeenCalledOnce();
      expect(narrowCurrentUrl).toHaveBeenCalledOnce();
      expect(narrowResolve).not.toHaveBeenCalled();
      expect(narrowSession.operations().filter((operation) => operation.type === 'fill-secret')).toEqual([]);

      const wideSnapshot = {
        accessibilityTree: {
          role: 'root',
          name: '',
          children: [{
            role: 'main',
            name: 'Application',
            children: [{ role: 'textbox', name: 'Password', children: [] }],
          }],
        },
        screenshot: new Uint8Array(),
      };
      const wideFingerprint = pathBFingerprint(wideSnapshot.accessibilityTree, PASSWORD);
      const wideSession = createFakeBrowserSession(liveEntries([PASSWORD], wideFingerprint), {
        currentUrl: 'https://idp.example.test/login',
        snapshot: wideSnapshot,
      });
      const wideTargets: RunDeps['config']['targets'] = {
        web: { ...RESOLVED_TARGETS.web, secretSinkOrigins: { [SECRET_REF]: ['https://idp.example.test'] } },
      };
      const wideTargetDefinitions: PlanDocument['targets'] = {
        web: { ...TARGETS.web, secretSinkOrigins: { [SECRET_REF]: ['https://idp.example.test'] } },
      };
      const wideScenario = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => wideSession)),
        config: { ...createScenario().deps.config, targets: wideTargets },
        discoverTestFiles: vi.fn(async () => ['wide.test.md']),
        resolveAiExecutor: async () => createFakeAiExecutor({
          execute: async () => ({ data: { proposal: { outcome: 'found', role: 'textbox', name: 'Password' } }, raw: '{"proposal":{"outcome":"found","role":"textbox","name":"Password"}}' }),
        }),
        secrets: createFakeSecretsProvider(new Map([[SECRET_REF, SECRET_VALUE]])),
      });
      const widePath = await writePrompt(wideScenario.recordingStorage.storage, 'wide.test.md', PROMPT);
      const widePlan = await seedFreshArtifacts(wideScenario.recordingStorage.storage, widePath, [FILL_STEP],
        elementGrounding([FILL_STEP.id], {}, wideFingerprint, intentDigestsFor([FILL_STEP])), wideTargetDefinitions);
      const wideLayout = createLayoutResolver({ testDir: TEST_DIR, runsDir: RUNS_DIR });
      await wideScenario.recordingStorage.storage.writeText(
        wideLayout.planPathFor(widePath),
        toCanonicalArtifactText({
          ...widePlan,
          targets: { web: { ...widePlan.targets.web!, secretSinkOrigins: { [SECRET_REF]: [] } } },
        } as unknown as JsonValueT),
      );

      const wideOutcome = await run(wideScenario.deps, DEFAULT_OPTIONS);

      expect(wideOutcome.results[0]?.result.status).toBe('passed');
      expect(wideSession.operations()).toContainEqual({
        type: 'fill-secret',
        target: { ...boundTarget(PASSWORD, wideFingerprint), components: (() => {
          const result = computeAccessibilityFingerprint(wideSnapshot.accessibilityTree, PASSWORD, []);
          if (result.kind !== 'ok') throw new Error('The fixture requires unique component evidence.');
          return result.components;
        })() },
        value: SECRET_VALUE,
        policy: {
          secretRef: SECRET_REF,
          allowedOrigins: ['https://idp.example.test'],
          source: 'configured',
        },
      });
    });

    it('keeps explicit navigate origin enforcement independent from a secret-sink allow-list', async () => {
      const session = createFakeBrowserSession(new Map());
      const { deps, recordingStorage } = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
        config: { ...createScenario().deps.config, targets: IDP_ONLY_TARGETS },
      });
      const testPath = await writePrompt(recordingStorage.storage);
      await seedFreshArtifacts(
        recordingStorage.storage,
        testPath,
        [{ id: 'leave-target', kind: 'action', action: 'navigate', url: 'https://idp.example.test/login' }],
        {},
        IDP_ONLY_TARGET_DEFINITIONS,
      );

      const outcome = await run(deps, DEFAULT_OPTIONS);

      expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
      expect(outcome.results[0]?.error).toMatchObject({ exitCode: 4 });
      expect(session.operations()).toEqual([]);
    });
  });

  it('records an assertion failure as results-only evidence and skips later steps', async () => {
    const closed = vi.fn();
    const session = createFakeBrowserSession(liveEntries([SUBMIT]), {
      assertOutcome: { passed: false, message: 'Submit was not visible.' },
      onClose: closed,
    });
    vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue({
      tree: { role: 'root', name: '', children: [] }, rawYaml: '', scalarValues: [],
    });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
    const steps: TestStep[] = [
      { id: 'assert-submit', kind: 'assert', check: 'element-visible', target: SUBMIT, intent: SUBMIT_QUOTED_INTENT },
      { id: 'after-assertion', kind: 'action', action: 'navigate', url: '/after' },
    ];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps, elementGrounding(['assert-submit']));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    // error-code-correspondence.test.ts owns the invariant that assertion-failed
    // is never serialized through reportError(); replay therefore retains no
    // classified error for this result-only failure.
    expect(outcome.results[0]?.error).toBeUndefined();
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'failed',
      steps: [
        { id: 'assert-submit', type: 'assert', status: 'failed', kind: 'assertion' },
        { id: 'after-assertion', status: 'skipped' },
      ],
    });
    expect(closed).toHaveBeenCalledTimes(1);
    expect(events.emitted()).toEqual([
      { type: 'step-start', stepId: 'assert-submit' },
    ]);
  });

  it('aborts a browser-launch failure before any step has execution evidence', async () => {
    const sessionFactory = vi.fn<() => BrowserSession>(() => createFakeBrowserSession(new Map()));
    const driver = createFakeUiExecutor(sessionFactory);
    const launch = vi.spyOn(driver, 'launch').mockRejectedValue(new BrowserLaunchFailedError('Chromium could not launch.'));
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => driver),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'open-home', kind: 'action', action: 'navigate', url: '/' }]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(BrowserLaunchFailedError);
    // SPEC-14/25: launch fails before a session opens, while the attempted step records the error.
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [{ id: 'open-home', status: 'error', kind: 'environment', target: 'web' }],
      sessions: { web: { state: 'not-opened' } },
    });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(sessionFactory).not.toHaveBeenCalled();
  });

  it('classifies a generic browser-launch rejection and retains the resolved engine', async () => {
    const driver = createFakeUiExecutor(() => createFakeBrowserSession(new Map()));
    vi.spyOn(driver, 'launch').mockRejectedValue(new Error("Executable doesn't exist at /path/to/chromium"));
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => driver) });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'open-home', kind: 'action', action: 'navigate', url: '/' }]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'browser-launch-failed',
      details: { reason: 'executable-missing', engine: 'chromium' },
    });
    expect(outcome.results[0]?.error?.details?.engine).toBe('chromium');
  });

  it('reports a grounding-unresolved error for a cold AI step in cache-only mode and closes the session', async () => {
    const closed = vi.fn();
    const session = createFakeBrowserSession(new Map(), { onClose: closed });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const steps: TestStep[] = [
      { id: 'before-ai', kind: 'action', action: 'navigate', url: '/before' },
      {
        id: 'recorded-ai',
        kind: 'ai',
        instruction: 'Open the account settings.',
        instructionCoverage: DEFAULT_INSTRUCTION_COVERAGE,
      } as unknown as TestStep,
      { id: 'after-ai', kind: 'action', action: 'navigate', url: '/after' },
    ];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps);

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'grounding-unresolved',
      details: { stepId: 'recorded-ai', reason: 'missing' },
    });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [
        { id: 'before-ai', status: 'passed' },
        { id: 'recorded-ai', status: 'error', kind: 'environment' },
        { id: 'after-ai', status: 'skipped' },
      ],
    });
    expect(outcome.results[0]?.result.aiCalls).toBe(0);
    expect(aiCalls(events)).toEqual([]);
    expect(aiResults(events)).toEqual([]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('reports a missing preflight miss for the first leading AI step before browser startup', async () => {
    const { deps, uiExecutor, recordingStorage, resolveAiExecutor } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep('first-ai')]);

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'grounding-unresolved',
      details: { stepId: 'first-ai', reason: 'missing' },
    });
    expect(uiExecutor).toHaveBeenCalledOnce();
    expect(resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('attributes a leading legacy preflight miss to its own step after later resolvable AI steps', async () => {
    const { deps, uiExecutor, recordingStorage, resolveAiExecutor } = createScenario();
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('first-ai'), aiStep('second-ai'), aiStep('third-ai')],
      {
        'first-ai': { kind: 'ai', trace: legacyTrace([], [passingText('Cached dashboard')]) },
        'second-ai': { kind: 'ai', trace: coveredTrace([], [passingText('Cached dashboard')]) },
        'third-ai': { kind: 'ai', trace: coveredTrace([], [passingText('Cached dashboard')]) },
      },
    );

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'grounding-unresolved',
      details: { stepId: 'first-ai', reason: 'recoverable-miss' },
    });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [
        { id: 'first-ai', status: 'error', kind: 'environment' },
        { id: 'second-ai', status: 'skipped' },
        { id: 'third-ai', status: 'skipped' },
      ],
    });
    expect(uiExecutor).toHaveBeenCalledOnce();
    expect(resolveAiExecutor).not.toHaveBeenCalled();
  });

  it.each([
    ['no grounding entry', {} as GroundingDocument['entries'], 'missing'],
    ['a legacy cache miss', aiGrounding(legacyTrace([], [passingText('Cached dashboard')])), 'recoverable-miss'],
    ['a post-replay miss', aiGrounding(coveredTrace([], [passingText('Cached dashboard')])), 'recoverable-miss'],
  ] as const)('reports a case-scoped grounding-unresolved error for %s when resolve is false', async (_description, entries, reason) => {
    const session = createFakeBrowserSession(new Map(), {
      assertOutcome: { passed: false, message: 'Cached dashboard is absent.' },
    });
    const { deps, events, recordingStorage, resolveAiExecutor } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const steps: TestStep[] = [
      { id: 'before-ai', kind: 'action', action: 'navigate', url: '/before' },
      aiStep(),
      { id: 'after-ai', kind: 'action', action: 'navigate', url: '/after' },
    ];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps, entries);

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]?.error).toBeInstanceOf(GroundingUnresolvedError);
    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'grounding-unresolved',
      exitCode: ERROR_EXIT_CODES['grounding-unresolved'],
      details: { stepId: 'recorded-ai', reason },
    });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [
        { id: 'before-ai', status: 'passed' },
        { id: 'recorded-ai', status: 'error', kind: 'environment' },
        { id: 'after-ai', status: 'skipped' },
      ],
    });
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it('uses agentic fallback for a grounding miss when resolve is true', async () => {
    const session = createFakeBrowserSession(new Map(), { assertOutcome: { passed: true } });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.evaluateAssert(passingText('Dashboard'), 'dashboard-reached');
        return { outcome: 'success' };
      },
    });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: true });

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(resolveAiExecutor).toHaveBeenCalledOnce();
    expect(executor.agenticRequests).toHaveLength(1);
  });

  it('TEST-R1 acts from a confirmed entry without AI and reports grounding provenance', async () => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT]));
    const { deps, events, recordingStorage, resolveAiExecutor } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const intentDigest = sha256HexOfCanonicalJson({ stepKind: 'action', operation: 'click', intent: SUBMIT_INTENT });
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
    ], {
      'click-submit': { kind: 'element', locator: SUBMIT, fingerprint: FINGERPRINT, intentDigest, provenance: 'quoted-match' },
    });

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.result).toMatchObject({
      status: 'passed', aiCalls: 0,
      steps: [{ id: 'click-submit', status: 'passed', binding: { provenance: 'grounding' } }],
    });
    expect(session.operations().filter((operation) => operation.type === 'perform')).toHaveLength(1);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it('TEST-R1 treats an intentDigest mismatch as a missing entry without resolve', async () => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT]));
    const { deps, recordingStorage, resolveAiExecutor } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'click-submit', kind: 'action', action: 'click', intent: SUBMIT_INTENT },
    ], elementGrounding(['click-submit']));

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.error).toBeInstanceOf(GroundingUnresolvedError);
    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'grounding-unresolved', exitCode: 4, details: { stepId: 'click-submit', reason: 'missing' },
    });
    expect(resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('TEST-R1 treats a grounding kind mismatch as a missing entry without resolve', async () => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT]));
    const { deps, recordingStorage, resolveAiExecutor } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'click-submit', kind: 'action', action: 'click', intent: SUBMIT_INTENT },
    ], {
      'click-submit': { kind: 'ai', trace: coveredTrace([], [passingText('Submitted')]) },
    });

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.error).toBeInstanceOf(GroundingUnresolvedError);
    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'grounding-unresolved', exitCode: 4, details: { stepId: 'click-submit', reason: 'missing' },
    });
    expect(resolveAiExecutor).not.toHaveBeenCalled();
  });

  it.each([
    ['no entry', false, 'missing'],
    ['verify miss', true, 'recoverable-miss'],
  ] as const)('TEST-R2 reports %s without resolve and performs no browser operation', async (_case, hasEntry, reason) => {
    const session = createFakeBrowserSession(hasEntry ? liveEntries([SUBMIT], DIFFERENT_FINGERPRINT) : liveEntries([SUBMIT]));
    const { deps, recordingStorage, resolveAiExecutor } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const intentDigest = sha256HexOfCanonicalJson({ stepKind: 'action', operation: 'click', intent: SUBMIT_INTENT });
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'click-submit', kind: 'action', action: 'click', intent: SUBMIT_INTENT },
    ], hasEntry ? {
      'click-submit': { kind: 'element', locator: SUBMIT, fingerprint: FINGERPRINT, intentDigest, provenance: 'quoted-match' },
    } : {});

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.error).toBeInstanceOf(GroundingUnresolvedError);
    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'grounding-unresolved', exitCode: 4, details: { stepId: 'click-submit', reason },
    });
    expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
  });

  describe('SPEC-R4 first binding', () => {
    const step = (intent: typeof SUBMIT_INTENT | typeof SUBMIT_QUOTED_INTENT): TestStep =>
      ({ id: 'click-submit', kind: 'action', action: 'click', intent });
    const capture = (names: readonly string[], rawYaml = names.join(',')) => ({
      tree: { role: 'root', name: '', children: names.map((name) => ({ role: 'button', name, children: [] })) },
      rawYaml,
      scalarValues: [],
    });
    const fingerprintFor = (name: string) => {
      const ref: ElementRef = { strategy: 'accessibility', role: 'button', name };
      const result = computeAccessibilityFingerprint(capture([name]).tree, ref, []);
      if (result.kind !== 'ok') throw new Error('The first-binding fixture must have one fingerprintable button.');
      return result.fingerprint;
    };
    const scriptedAi = (proposal: { outcome: 'found'; role: string; name: string } | { outcome: 'none' } | { outcome: 'ambiguous' }) =>
      createFakeAiExecutor({ execute: async () => ({ data: { proposal }, raw: JSON.stringify({ proposal }) }) });
    async function scenario(
      session: ReturnType<typeof createFakeBrowserSession>,
      intent: typeof SUBMIT_INTENT | typeof SUBMIT_QUOTED_INTENT,
      executor = scriptedAi({ outcome: 'none' }),
      options: { clock?: Clock; entries?: GroundingDocument['entries']; timeoutMs?: number; confirms?: boolean; signal?: AbortSignal; runOptions?: Partial<Parameters<typeof run>[1]>; followingSteps?: TestStep[]; aiTimeoutMs?: number } = {},
    ) {
      const sessionFactory = vi.fn(() => session);
      const uiExecutor = vi.fn(() => createFakeUiExecutor(sessionFactory));
      const { deps, recordingStorage, resolveAiExecutor } = createScenario({
        uiExecutor,
        resolveAiExecutor: async () => executor,
        ...(options.clock === undefined ? {} : { clock: options.clock }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.aiTimeoutMs === undefined ? {} : { config: configWithAiTimeout(options.aiTimeoutMs) }),
      });
      const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', intent === SUBMIT_QUOTED_INTENT ? QUOTED_PROMPT : PROMPT);
      await seedFreshArtifacts(recordingStorage.storage, testPath, [
        step(intent),
        ...(options.confirms ? [{ id: 'confirm-submit', kind: 'assert' as const, check: 'text-visible' as const, text: 'Done', confirms: ['click-submit'] }] : []),
        ...(options.followingSteps ?? []),
      ], options.entries ?? {});
      const timedDeps: RunDeps = options.timeoutMs === undefined ? deps : {
        ...deps,
        config: { ...deps.config, targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: options.timeoutMs } } },
      };
      const outcome = await run(timedDeps, { ...DEFAULT_OPTIONS, ...options.runOptions });
      return { outcome, session, executor, resolveAiExecutor, recordingStorage, testPath, uiExecutor, sessionFactory };
    }

    const labelDriftSentence = ' This replay repairs a test after the application UI changed, so the visible label of the element may have been renamed. If exactly one element in the accessibility tree fulfils the described intent, return that element even when its name differs from the words in the description. Return the outcome "none" when no element fulfils the intent, and "ambiguous" when more than one does.';
    const bindingInstruction = 'Identify the exact accessible element matching the supplied description, quote, and role hint in the accessibility tree. If that element has no accessible name, return its role with an empty name (""). Return one ElementBindingProposal outcome. Put it under the "proposal" key.';
    const bindingSession = (names: readonly string[] = ['Submit']) => {
      const session = createFakeBrowserSession(new Map());
      vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(names));
      return session;
    };

    describe('TEST-LD-1 unquoted repair instructions', () => {
      it('appends the exact sentence before wrapping the instruction', async () => {
        const result = await scenario(bindingSession(), SUBMIT_INTENT, undefined, { timeoutMs: 0, runOptions: { labelDriftHint: true } });
        expect(result.executor.structuredRequests).toHaveLength(1);
        expect(result.executor.structuredRequests[0]!.prompt).toBe(buildGeneratorTask(bindingInstruction + labelDriftSentence));
      });
    });

    describe('TEST-LD-2 unchanged request and failure contracts', () => {
      it('keeps false and omitted prompts byte-identical and preserves schema and context', async () => {
        const requests = [];
        for (const labelDriftHint of [true, false, undefined]) {
          const result = await scenario(bindingSession(), SUBMIT_INTENT, undefined, { timeoutMs: 0, runOptions: labelDriftHint === undefined ? {} : { labelDriftHint } });
          expect(result.executor.structuredRequests).toHaveLength(1);
          requests.push(result.executor.structuredRequests[0]!);
        }
        for (const request of requests.slice(1)) {
          expect(request.prompt).toBe(buildGeneratorTask(bindingInstruction));
          expect(request.responseSchema).toEqual(requests[0]!.responseSchema);
          expect(request.context).toEqual(requests[0]!.context);
        }
      });

      it.each(['timeout', 'cancel'] as const)('preserves %s errors for true, false, and omitted hints', async (failure) => {
        const errors: unknown[] = [];
        for (const labelDriftHint of [true, false, undefined]) {
          const controller = new AbortController();
          const executor = createFakeAiExecutor({ execute: async () => {
            if (failure === 'cancel') controller.abort(new Error('Caller cancelled binding.'));
            return new Promise<never>(() => undefined);
          } });
          const result = await scenario(bindingSession(), SUBMIT_INTENT, executor, { timeoutMs: 0, aiTimeoutMs: 1, signal: controller.signal, runOptions: labelDriftHint === undefined ? {} : { labelDriftHint } });
          expect(executor.structuredRequests).toHaveLength(1);
          if (failure === 'cancel') {
            expectCallerAbortOutcome(result.outcome, 'click-submit');
            errors.push({ error: result.outcome.results[0]!.error, result: result.outcome.results[0]!.result });
            continue;
          }
          expectAiTimeoutOutcome(result.outcome, 'click-submit');
          const error = result.outcome.results[0]!.error!;
          expect(error).toBeDefined();
          errors.push({ constructor: error.constructor, kind: error.kind, message: error.message, details: error.details });
        }
        expect(errors[1]).toEqual(errors[0]);
        expect(errors[2]).toEqual(errors[0]);
      });
    });

    describe('TEST-LD-3 quoted intents', () => {
      it('uses a unique local match without calling AI', async () => {
        const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprintFor('Submit')));
        vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(['Submit']));
        const result = await scenario(session, SUBMIT_QUOTED_INTENT, undefined, { timeoutMs: 0, runOptions: { labelDriftHint: true } });
        expect(result.outcome.results[0]!.result.status).toBe('passed');
        expect(result.executor.structuredRequests).toHaveLength(0);
      });

      it.each([{ names: [] }, { names: ['Submit', 'Submit'] }])('keeps the original prompt for quoted matches $names', async ({ names }) => {
        const result = await scenario(bindingSession(names), SUBMIT_QUOTED_INTENT, undefined, { timeoutMs: 0, runOptions: { labelDriftHint: true } });
        expect(result.executor.structuredRequests).toHaveLength(1);
        expect(result.executor.structuredRequests[0]!.prompt).toBe(buildGeneratorTask(bindingInstruction));
      });

      it('treats a differently named proposed tree element identically with either hint', async () => {
        const results = [];
        for (const labelDriftHint of [true, false]) {
          const ref = { ...SUBMIT, name: 'Continue' };
          const session = createFakeBrowserSession(liveEntries([ref], fingerprintFor('Continue')));
          vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(['Continue']));
          const result = await scenario(session, SUBMIT_QUOTED_INTENT, scriptedAi({ outcome: 'found', role: 'button', name: 'Continue' }), { timeoutMs: 0, runOptions: { labelDriftHint } });
          expect(result.executor.structuredRequests).toHaveLength(1);
          expect(result.executor.structuredRequests[0]!.prompt).toBe(buildGeneratorTask(bindingInstruction));
          results.push({ status: result.outcome.results[0]!.result.status, error: result.outcome.results[0]!.error, operations: session.operations().filter((operation) => operation.type === 'perform') });
        }
        expect(results[0]).toEqual(results[1]);
        expect(results[0]!.status).toBe('passed');
      });
    });

    describe('TEST-LD-4 proposal rejection parity', () => {
      it.each([
        ['none', ['Submit'], { outcome: 'none' }, 'no-candidate'],
        ['ambiguous', ['Submit'], { outcome: 'ambiguous' }, 'ambiguous'],
        ['candidate not in tree', ['Submit'], { outcome: 'found', role: 'button', name: 'Missing' }, 'proposal-rejected'],
        ['non-unique candidate', ['Submit', 'Submit'], { outcome: 'found', role: 'button', name: 'Submit' }, 'proposal-rejected'],
        ['role-hint mismatch', ['Submit'], { outcome: 'found', role: 'link', name: 'Submit' }, 'proposal-rejected'],
        ['candidate changed right before action', ['Submit'], { outcome: 'found', role: 'button', name: 'Submit' }, 'candidate-changed'],
      ] as const)('rejects %s equally for both hints', async (_label, names, proposal, reason) => {
        const errors = [];
        for (const labelDriftHint of [true, false]) {
          const session = bindingSession(names);
          if (_label === 'role-hint mismatch') {
            vi.mocked(session.accessibilitySnapshot).mockResolvedValue({
              tree: { role: 'root', name: '', children: [{ role: 'link', name: 'Submit', children: [] }] },
              rawYaml: '- link "Submit"', scalarValues: [],
            });
          }
          if (reason === 'candidate-changed') vi.spyOn(session, 'resolveGrounded').mockResolvedValue({ kind: 'miss', reason: 'fingerprint-mismatch' });
          const result = await scenario(session, SUBMIT_INTENT, scriptedAi(proposal), { timeoutMs: 0, runOptions: { labelDriftHint } });
          expect(result.executor.structuredRequests).toHaveLength(1);
          const error = result.outcome.results[0]!.error;
          expect(error).toBeInstanceOf(GroundingUnresolvedError);
          expect(error).toMatchObject({ details: { reason } });
          errors.push({ constructor: error!.constructor, kind: error!.kind, details: error!.details });
          expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
        }
        expect(errors[0]).toEqual(errors[1]);
      });
    });

    describe('TEST-LD-5 renamed binding promotion', () => {
      it.each(['case passes', 'confirmation fails', 'later step fails'] as const)('preserves persistence when %s', async (mode) => {
        const ref = { ...SUBMIT, name: 'Continue' };
        const session = createFakeBrowserSession(liveEntries([ref], fingerprintFor('Continue')));
        vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(['Continue']));
        vi.spyOn(session, 'evaluateAssert').mockImplementation(async (assertion) => ({ passed: 'text' in assertion && assertion.text === 'Done', message: 'Observed confirmation.' }));
        const followingSteps: TestStep[] = mode === 'case passes' ? [] : [
          { id: 'confirm-submit', kind: 'assert', check: 'text-visible', text: mode === 'confirmation fails' ? 'Missing' : 'Done', confirms: ['click-submit'], timeoutMs: 0 },
          ...(mode === 'later step fails' ? [{ id: 'later', kind: 'assert' as const, check: 'text-visible' as const, text: 'Missing', timeoutMs: 0 }] : []),
        ];
        const result = await scenario(session, SUBMIT_INTENT, scriptedAi({ outcome: 'found', role: 'button', name: 'Continue' }), { timeoutMs: 0, followingSteps, runOptions: { labelDriftHint: true } });
        expect(result.outcome.results[0]!.result.steps[0]!.status).toBe('passed');
        expect(result.outcome.results[0]!.result.status).toBe(mode === 'case passes' ? 'passed' : 'failed');
        if (mode !== 'case passes') expect(result.outcome.results[0]!.result.steps[1]!.status).toBe(mode === 'confirmation fails' ? 'failed' : 'passed');
        if (mode === 'later step fails') expect(result.outcome.results[0]!.result.steps[2]!.status).toBe('failed');
        const entry = (await readGrounding(result.recordingStorage.storage, result.testPath)).entries['click-submit'];
        if (mode === 'confirmation fails') expect(entry).toBeUndefined();
        else expect(entry).toMatchObject({ kind: 'element', locator: ref, provenance: 'ai-proposed' });
      });
    });

    describe('TEST-LD-6 agentic instruction isolation', () => {
      it('reaches the provider without adding the binding sentence', async () => {
        const executor = createFakeAiExecutor();
        const { deps, recordingStorage } = createScenario({ resolveAiExecutor: async () => executor });
        const testPath = await writePrompt(recordingStorage.storage);
        await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);
        await run(deps, { ...DEFAULT_OPTIONS, labelDriftHint: true, resolve: true });
        expect(executor.agenticRequests.length).toBeGreaterThan(0);
        for (const request of executor.agenticRequests) expect(request.instructionPrompt).not.toContain(labelDriftSentence);
      });
    });

    it.each([
      ['none', 'no-candidate'],
      ['ambiguous', 'ambiguous'],
    ] as const)('TEST-R4 maps the single %s proposal to exit 4 and %s', async (proposal, reason) => {
      const session = createFakeBrowserSession(new Map());
      vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(['Submit', 'Submit']));
      const result = await scenario(session, SUBMIT_INTENT, scriptedAi({ outcome: proposal }), { timeoutMs: 0 });

      expect(result.executor.structuredRequests).toHaveLength(1);
      expect(result.outcome.results[0]?.error).toMatchObject({
        kind: 'grounding-unresolved', exitCode: 4, details: { stepId: 'click-submit', reason },
      });
      expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
    });

    it('TEST-1 sends the run reference policy with a binding proposal request', async () => {
      const result = await scenario(bindingSession(), SUBMIT_INTENT, undefined, { timeoutMs: 0 });
      expect(result.executor.structuredRequests[0]?.prompt).toContain("To use a value that a capture step reads, write {{run.<variable>}} with that capture step's variable; for a variable named orderId, write {{run.orderId}}. Reference only a variable that an earlier step captures. Any other double-brace text, such as {{orderId}}, is never replaced and stays literal, so do not use it for a captured value. Do not give a capture step a variable name that also appears as literal double-brace text in the plan. In a navigate url, percent-encode double braces as %7B%7B and %7D%7D only when the prompt asks for a literal address that contains them.");
    });

    it('sends the wrapped response schema and prompt, then persists a confirmed found binding', async () => {
      const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprintFor('Submit')));
      vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(['Submit']));
      const result = await scenario(session, SUBMIT_INTENT, scriptedAi({ outcome: 'found', role: 'button', name: 'Submit' }), { timeoutMs: 0, confirms: true });

      expect(result.executor.structuredRequests).toHaveLength(1);
      expect(result.executor.structuredRequests[0]?.responseSchema).toEqual(typedJsonSchema(ElementBindingProposalResponse));
      expect(result.executor.structuredRequests[0]?.prompt).toContain('Identify the exact accessible element matching the supplied description, quote, and role hint in the accessibility tree. If that element has no accessible name, return its role with an empty name (""). Return one ElementBindingProposal outcome. Put it under the "proposal" key.');
      expect(result.outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'passed', binding: { provenance: 'ai-proposed' } });
      expect((await readGrounding(result.recordingStorage.storage, result.testPath)).entries['click-submit'])
        .toMatchObject({ kind: 'element', provenance: 'ai-proposed' });
    });

    it('rejects an old-form provider response without binding, grounding, or report operations', async () => {
      const executor = createFakeAiExecutor({ execute: () => {
        validateAiResponse('{"outcome":"found","role":"button","name":"Submit"}', typedJsonSchema(ElementBindingProposalResponse));
        throw new Error('The old proposal must fail validation.');
      } });
      const session = createFakeBrowserSession(new Map());
      vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(['Submit']));
      const result = await scenario(session, SUBMIT_INTENT, executor, { timeoutMs: 0 });

      expect(executor.structuredRequests).toHaveLength(1);
      expect(result.outcome.results[0]?.error).toMatchObject({ kind: 'ai-response-invalid', exitCode: 3, details: { issues: expect.arrayContaining([expect.objectContaining({ code: 'schema-mismatch' })]) } });
      expect(result.outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'error' });
      expect(result.outcome.results[0]?.result.steps[0]).not.toHaveProperty('binding');
      expect((await readGrounding(result.recordingStorage.storage, result.testPath)).entries['click-submit']).toBeUndefined();
      expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
      expect(reportError(result.outcome.results[0]!.error!, { scope: 'case', caseId: 'login' })).toMatchObject({ code: 'AI_RESPONSE_INVALID' });
    });

    it('reports an invalid element-binding response in human output, persisted JSON, and view', async () => {
      const hint = "The AI provider returned a response that ambercast could not use. Run the command again. If it keeps failing, check the error details if present, and try another AI provider if you have one.";
      const cwd = await mkdtemp(join(tmpdir(), 'ambercast-invalid-binding-'));
      const storage = createFsStorage();
      const testDir = join(cwd, 'tests');
      const runsDir = join(testDir, '.runs');
      const layout = createLayoutResolver({ testDir, runsDir });
      const testPath = join(testDir, 'login.test.md');
      const groundingPath = layout.groundingPathFor(testPath);
      const session = bindingSession();
      const providerMarker = 'synthetic-provider-response-marker';
      let validationError: AiResponseInvalidError | undefined;
      const executor = createFakeAiExecutor({ execute: () => {
        try {
          validateAiResponse(JSON.stringify({ outcome: 'found', role: 'button', name: providerMarker }), typedJsonSchema(ElementBindingProposalResponse));
        } catch (error) {
          if (error instanceof AiResponseInvalidError) validationError = error;
          throw error;
        }
        throw new Error('The old proposal must fail validation.');
      } });
      const provider = vi.spyOn(providerResolution, 'resolveAiProvider').mockResolvedValue('codex');
      const factory = vi.spyOn(AI_EXECUTOR_FACTORIES, 'codex').mockReturnValue(executor);
      const browser = vi.spyOn(browserRegistry, 'createUiExecutorResolver').mockReturnValue(() => createFakeUiExecutor(() => session));
      const config = vi.spyOn(configLoader, 'loadConfig').mockResolvedValue({
        resolved: {
          ...createScenario().deps.config,
          projectRoot: cwd, testDir, runsDir, viewer: { port: 4600 },
          secrets: { allow: '*' }, heal: { caseTimeoutMs: 300_000 },
          targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: 0 } },
        },
        source: { path: null },
      });
      try {
        const { recordingStorage, deps } = createScenario();
        const fixturePath = await writePrompt(recordingStorage.storage);
        await seedFreshArtifacts(recordingStorage.storage, fixturePath, [step(SUBMIT_INTENT)]);
        await storage.writeText(testPath, PROMPT);
        await storage.writeText(layout.planPathFor(testPath), await recordingStorage.storage.readText(deps.layout.planPathFor(fixturePath)));
        await storage.writeText(groundingPath, await recordingStorage.storage.readText(deps.layout.groundingPathFor(fixturePath)));
        const before = await readFile(groundingPath, 'utf8');
        const beforeStat = await stat(groundingPath);
        const writes = [
          vi.spyOn(storage, 'writeText'),
          vi.spyOn(storage, 'writeBinary'),
          vi.spyOn(storage, 'updateTextExclusive'),
        ];
        const storageFactory = vi.spyOn(fsStorage, 'createFsStorage').mockReturnValue(storage);
        const processCwd = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
        const previousExitCode = process.exitCode;
        let stdout = '';
        const stream = new Writable({
          write(chunk, _encoding, callback) {
            stdout += chunk.toString();
            callback();
          },
        });
        try {
          await main(['run', '--resolve', '--update-cache', '--no-color', testPath], stream);
          expect(process.exitCode).toBe(3);
          expect(writes[0]).toHaveBeenCalled();
          expect(writes.flatMap((write) => write.mock.calls.map(([path]) => path))).not.toContain(groundingPath);
        } finally {
          process.exitCode = previousExitCode;
          processCwd.mockRestore();
          storageFactory.mockRestore();
          for (const write of writes) write.mockRestore();
        }
        expect(executor.structuredRequests).toHaveLength(1);
        expect(await readFile(groundingPath, 'utf8')).toBe(before);
        expect((await stat(groundingPath)).mtimeMs).toBe(beforeStat.mtimeMs);
        const runIds = await readdir(runsDir);
        expect(runIds).toHaveLength(1);
        const runId = runIds[0]!;
        const saved = JSON.parse(await storage.readText(layout.runReportPathFor(runId)));
        expect(saved.results).toMatchObject([{ aiCalls: 1 }]);
        assertDiagnosable(saved);
        assertNoSecretDisclosure({ secrets: { providerMarker }, report: saved, artifacts: await collectStorageArtifacts(storage, [runsDir, groundingPath, layout.planPathFor(testPath)]) });
        const [error] = saved.errors;
        expect(saved.errors).toHaveLength(1);
        expect(error.message).toBe('The AI provider response did not satisfy its schema.');
        expect(error.code).toBe('AI_RESPONSE_INVALID');
        expect(error.details.issues).toContainEqual({ code: 'schema-mismatch', path: ['proposal'] });
        expect(validationError).toBeInstanceOf(AiResponseInvalidError);
        expect(error.details).toStrictEqual({
          issues: (validationError?.details as { issues: unknown }).issues,
        });
        expect.soft(error.hint).toBe(hint);
        expect.soft(stdout.split('\n')).toContain(`  hint: ${hint}`);

        const view = await prepareViewCommand({ cwd, allowHeadless: true, stderr: process.stderr });
        const page = await new Promise<{ status: number; body: string }>((resolve) => {
          const response = {
            statusCode: 0,
            setHeader: vi.fn(),
            end(body: string) { resolve({ status: this.statusCode, body }); },
          };
          createRequestListener(view, 4600)({
            method: 'GET', url: `/runs/${runId}`, headers: { host: '127.0.0.1:4600' },
          } as IncomingMessage, response as unknown as ServerResponse);
        });
        expect(page.status).toBe(200);
        expect(page.body).toContain(hint);
      } finally {
        config.mockRestore();
        browser.mockRestore();
        factory.mockRestore();
        provider.mockRestore();
        await rm(cwd, { recursive: true, force: true });
      }
    });

    it('keeps a quoted-match first binding when a later provider proposal is rejected', async () => {
      const executor = createFakeAiExecutor({ execute: async () => {
        validateAiResponse('{"outcome":"none"}', typedJsonSchema(ElementBindingProposalResponse));
        throw new Error('The old proposal must fail validation.');
      } });
      const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprintFor('Submit')));
      vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(['Submit']));
      const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)), resolveAiExecutor: async () => executor });
      const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
      await seedFreshArtifacts(recordingStorage.storage, testPath, [
        { id: 'click-first', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_QUOTED_INTENT },
        { id: 'confirm-first', kind: 'assert', check: 'text-visible', text: 'Done', confirms: ['click-first'] },
        { id: 'click-second', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
      ]);
      const outcome = await run({ ...deps, config: { ...deps.config, targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: 0 } } } }, DEFAULT_OPTIONS);

      expect(executor.structuredRequests).toHaveLength(1);
      expect(executor.structuredRequests[0]?.context).not.toHaveProperty('quote');
      expect(outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'passed', binding: { provenance: 'quoted-match', confirmed: true } });
      expect(outcome.results[0]?.result.steps[1]).toMatchObject({ status: 'passed' });
      expect(outcome.results[0]?.result.steps[2]).toMatchObject({ status: 'error' });
      expect(outcome.results[0]?.result.steps[2]).not.toHaveProperty('binding');
      expect(outcome.results[0]?.error).toMatchObject({ kind: 'ai-response-invalid', exitCode: 3, details: { issues: expect.arrayContaining([expect.objectContaining({ code: 'schema-mismatch' })]) } });
      const grounding = await readGrounding(recordingStorage.storage, testPath);
      expect(grounding.entries['click-first']).toMatchObject({ kind: 'element', provenance: 'quoted-match' });
      expect(grounding.entries['click-second']).toBeUndefined();
      expect(session.operations().filter((operation) => operation.type === 'perform')).toHaveLength(1);
      expect(reportError(outcome.results[0]!.error!, { scope: 'case', caseId: 'login' })).toMatchObject({ code: 'AI_RESPONSE_INVALID' });
    });

    it('TEST-R4 retains the existing AI error classification for a proposal timeout', async () => {
      const executor = createFakeAiExecutor({ execute: () => new Promise<never>(() => undefined) });
      const session = createFakeBrowserSession(new Map());
      vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(['Submit', 'Submit']));
      const { deps, recordingStorage } = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
        config: configWithAiTimeout(1),
        resolveAiExecutor: async () => executor,
      });
      const testPath = await writePrompt(recordingStorage.storage);
      await seedFreshArtifacts(recordingStorage.storage, testPath, [step(SUBMIT_INTENT)]);

      const outcome = await runWithinAiTimeoutTestWindow(deps);

      expect(executor.structuredRequests).toHaveLength(1);
      expectAiTimeoutOutcome(outcome, 'click-submit');
    });

    it('TEST-R4 aborts before provider dispatch when a broken redactor leaves a resolved secret', () => {
      const secret = HIGH_ENTROPY_TOKEN_LITERAL;
      const resolvedSecrets = new Map([['secrets.password', new Set([secret])]]);
      const proposalContext = {
        description: 'Submit button', excerpt: secret, accessibilityTree: capture(['Submit']).tree,
      };
      const executor = scriptedAi({ outcome: 'none' });

      expect(jsonContainsResolvedSecret(proposalContext, resolvedSecrets)).toBe(true);
      expect(() => buildRedactedAiProposalContext(
        proposalContext, resolvedSecrets, new Map(), (value) => value,
      )).toThrowError(/contains a resolved secret value/);
      expect(() => buildRedactedAiProposalContext(
        proposalContext, resolvedSecrets, new Map(), (value) => value,
      )).toThrowError(expect.objectContaining({ reason: 'grounding-secret-contaminated' }));
      expect(executor.structuredRequests).toHaveLength(0);
    });

    it('TEST-R4 aborts before provider dispatch through run() when a redacted reference collides with a second resolved secret', async () => {
      // Redaction replaces a resolved secret's value with its own reference,
      // which contains the secret's name. A second, independently resolved
      // secret whose value equals that name makes the post-redaction detector
      // fire with the production redactor and detector unmodified.
      const leakedValue = 'ALPHA_TOKEN';
      const passwordRef = '{{secrets.password}}';
      const otherRef = '{{secrets.other}}';
      const emailFillSecretDigest = computeIntentDigest({ stepKind: 'action', operation: 'fill-secret', intent: EMAIL_INTENT });
      const session = createFakeBrowserSession(liveEntries([PASSWORD, EMAIL], FINGERPRINT));
      const leakedTree = {
        role: 'root', name: '', children: [
          { role: 'button', name: 'Submit', children: [] },
          { role: 'form', name: `Sign in ${leakedValue}`, children: [] },
        ],
      };
      vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue({ tree: leakedTree, rawYaml: 'stable', scalarValues: [] });
      const executor = scriptedAi({ outcome: 'none' });
      const resolveAiExecutor = vi.fn(async () => executor);
      const { deps, recordingStorage } = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
        resolveAiExecutor,
        secrets: createFakeSecretsProvider(new Map([[passwordRef, leakedValue], [otherRef, 'password']])),
      });
      const steps: TestStep[] = [
        { id: 'fill-password-secret', kind: 'action', action: 'fill-secret', target: 'web', intent: PASSWORD_INTENT, secretRef: passwordRef },
        { id: 'fill-other-secret', kind: 'action', action: 'fill-secret', target: 'web', intent: EMAIL_INTENT, secretRef: otherRef },
        { id: 'click-submit', kind: 'action', action: 'click', target: 'web', intent: SUBMIT_INTENT },
      ];
      const testPath = await writePrompt(recordingStorage.storage);
      await seedFreshArtifacts(recordingStorage.storage, testPath, steps, {
        'fill-password-secret': { kind: 'element', locator: PASSWORD, fingerprint: FINGERPRINT, intentDigest: PASSWORD_FILL_SECRET_DIGEST, provenance: 'quoted-match' },
        'fill-other-secret': { kind: 'element', locator: EMAIL, fingerprint: FINGERPRINT, intentDigest: emailFillSecretDigest, provenance: 'quoted-match' },
      });

      const outcome = await run(deps, DEFAULT_OPTIONS);

      expect(resolveAiExecutor).not.toHaveBeenCalled();
      expect(executor.structuredRequests).toEqual([]);
      expect(outcome.results[0]?.result.aiCalls).toBe(0);
      expect(outcome.results[0]?.error).toMatchObject({
        kind: 'case-aborted', exitCode: 3, details: { reason: 'grounding-secret-contaminated', stepId: 'click-submit' },
      });
      expect(outcome.results[0]?.result.explanation).not.toContain(leakedValue);
    });

    it('TEST-R3 accepts a quoted candidate rendered before the deadline without AI and records its wait', async () => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprintFor('Submit')));
      vi.spyOn(session, 'accessibilitySnapshot')
        .mockResolvedValueOnce(capture([]))
        .mockResolvedValueOnce(capture([]))
        .mockResolvedValue(capture(['Submit']));
      const result = await scenario(session, SUBMIT_QUOTED_INTENT, undefined, { clock });

      expect(result.outcome.results[0]?.result).toMatchObject({
        status: 'passed', aiCalls: 0,
        steps: [{ id: 'click-submit', status: 'passed', binding: { provenance: 'quoted-match', quoteWaitMs: 200 } }],
      });
      expect(result.executor.structuredRequests).toHaveLength(0);
      expect(result.resolveAiExecutor).not.toHaveBeenCalled();
      expect(session.operations().filter((operation) => operation.type === 'perform')).toHaveLength(1);
    });

    it('TEST-R3 asks AI exactly once when two quoted candidates remain at the deadline', async () => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const session = createFakeBrowserSession(new Map());
      vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(['Submit', 'Submit']));
      const result = await scenario(session, SUBMIT_QUOTED_INTENT, undefined, { clock, timeoutMs: 200 });

      expect(result.executor.structuredRequests).toHaveLength(1);
      expect(result.outcome.results[0]?.error).toMatchObject({ details: { reason: 'no-candidate' } });
      expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
    });

    it('TEST-R3 shares the old locator wait and fresh quote polling deadline', async () => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT));
      vi.spyOn(session, 'awaitElementPresence').mockImplementation(async () => { await clock.sleep(175); });
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot').mockImplementation(async () => {
        await clock.sleep(20);
        return capture(['Submit', 'Submit']);
      });
      const intentDigest = sha256HexOfCanonicalJson({ stepKind: 'action', operation: 'click', intent: SUBMIT_QUOTED_INTENT });
      const entries = { 'click-submit': { kind: 'element', locator: SUBMIT, fingerprint: FINGERPRINT, intentDigest, provenance: 'quoted-match' } } as GroundingDocument['entries'];
      const verify = vi.spyOn(session, 'resolveGrounded');
      const result = await scenario(session, SUBMIT_QUOTED_INTENT, undefined, { clock, entries, timeoutMs: 200 });

      // The presence wait spends 175 ms of the single 200 ms deadline, the stored check then
      // repeats once more after the 25 ms remainder, and the deadline is already spent when
      // recovery starts, so quote polling observes exactly once; the second capture is the
      // failure-evidence capture that follows the rejected proposal.
      expect(verify.mock.calls.filter(([, query]) => query.mode === 'verify')).toHaveLength(2);
      expect(clock.sleepCalls).toEqual([175, 25, 20, 20]);
      expect(snapshots).toHaveBeenCalledTimes(2);
      expect(clock.monotonicMs()).toBe(240);
      expect(result.executor.structuredRequests).toHaveLength(1);
    });

    it('TEST-R3 accepts a unique capture begun before and completed after the deadline', async () => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprintFor('Submit')));
      const starts: number[] = [];
      vi.spyOn(session, 'accessibilitySnapshot').mockImplementation(async () => {
        starts.push(clock.monotonicMs());
        if (starts.length === 1) return capture([]);
        await clock.sleep(30);
        return capture(['Submit']);
      });
      const result = await scenario(session, SUBMIT_QUOTED_INTENT, undefined, { clock, timeoutMs: 100 });

      expect(starts).toEqual([0, 100]);
      expect(clock.monotonicMs()).toBe(130);
      expect(result.outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'passed', binding: { provenance: 'quoted-match' } });
      expect(result.executor.structuredRequests).toHaveLength(0);
    });

    it.each([
      ['quoted', SUBMIT_QUOTED_INTENT],
      ['quote-less', SUBMIT_INTENT],
    ] as const)('TEST-1 binds %s intent from the deadline-time observation', async (_label, intent) => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprintFor('Submit')));
      const starts: number[] = [];
      vi.spyOn(session, 'accessibilitySnapshot').mockImplementation(async () => {
        const now = clock.monotonicMs();
        starts.push(now);
        return now === 100 ? capture(['Submit'], 'stable') : capture([], 'stable');
      });
      const result = await scenario(session, intent, scriptedAi({ outcome: 'found', role: 'button', name: 'Submit' }), { clock, timeoutMs: 100 });

      expect(starts).toEqual([0, 100]);
      expect(clock.sleepCalls).toEqual([100]);
      expect(result.outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'passed', binding: { provenance: intent === SUBMIT_QUOTED_INTENT ? 'quoted-match' : 'ai-proposed' } });
      expect(result.executor.structuredRequests).toHaveLength(intent === SUBMIT_QUOTED_INTENT ? 0 : 1);
      if (intent === SUBMIT_INTENT) {
        expect((result.executor.structuredRequests[0]?.context as { accessibilityTree: unknown }).accessibilityTree).toEqual(capture(['Submit'], 'stable').tree);
      }
    });

    it.each([0, 1, 99, 100, 101, 1000])('TEST-3 observes the final quote-less binding snapshot at budget %i', async (timeoutMs) => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const session = createFakeBrowserSession(new Map());
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot').mockImplementation(async () =>
        capture([], `changing-${clock.monotonicMs()}-${snapshots.mock.calls.length}`));
      const result = await scenario(session, SUBMIT_INTENT, scriptedAi({ outcome: 'none' }), { clock, timeoutMs });
      const expectedCount = timeoutMs === 0 ? 1 : Math.ceil(timeoutMs / 100) + 1;

      // The unresolved case captures observed evidence once after stage 1 ends.
      expect(snapshots).toHaveBeenCalledTimes(expectedCount + 1);
      expect(clock.sleepCalls).toHaveLength(expectedCount - 1);
      expect(result.outcome.results[0]?.error).toMatchObject({ details: { reason: 'no-candidate' } });
      expect(result.executor.structuredRequests).toHaveLength(1);
    });

    it.each([107, 99])('TEST-2 binds from the only valid snapshot after a jittered final wait of %i ms', async (elapsed) => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0, () => elapsed);
      const valid = capture(['Submit'], 'valid-after-final-wait');
      const invalid = { ...capture([]), tree: SNAPSHOT_INVALID };
      const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprintFor('Submit')));
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot')
        .mockResolvedValueOnce(invalid).mockResolvedValueOnce(valid);
      const result = await scenario(session, SUBMIT_INTENT, scriptedAi({ outcome: 'found', role: 'button', name: 'Submit' }), { clock, timeoutMs: 100 });

      expect(result.outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'passed', binding: { provenance: 'ai-proposed' } });
      expect(result.executor.structuredRequests).toHaveLength(1);
      expect((result.executor.structuredRequests[0]?.context as { accessibilityTree: unknown }).accessibilityTree).toEqual(valid.tree);
      expect(snapshots).toHaveBeenCalledTimes(2);
      expect(clock.sleepCalls).toEqual([100]);
    });

    it.each([
      ['quoted', SUBMIT_QUOTED_INTENT],
      ['quote-less', SUBMIT_INTENT],
    ] as const)('TEST-4 keeps the last valid %s snapshot when the final observation is invalid', async (_label, intent) => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const alternate = { strategy: 'accessibility', role: 'button', name: 'Alternate' } as const;
      const valid = capture(['Submit', 'Submit', 'Alternate'], 'valid');
      const invalid = { ...capture([]), tree: SNAPSHOT_INVALID };
      const fingerprint = computeAccessibilityFingerprint(valid.tree, alternate, []);
      if (fingerprint.kind !== 'ok') throw new Error('The last valid capture must contain a fingerprintable Alternate button.');
      const session = createFakeBrowserSession(liveEntries([alternate], fingerprint.fingerprint));
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot')
        .mockResolvedValueOnce(valid).mockResolvedValueOnce(invalid).mockResolvedValue(invalid);
      const result = await scenario(session, intent, scriptedAi({ outcome: 'found', role: 'button', name: 'Alternate' }), { clock, timeoutMs: 100 });

      expect(snapshots).toHaveBeenCalledTimes(2);
      expect(result.executor.structuredRequests).toHaveLength(1);
      expect((result.executor.structuredRequests[0]?.context as { accessibilityTree: unknown }).accessibilityTree).toEqual(valid.tree);
      expect(result.outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'passed', binding: { provenance: 'ai-proposed' } });
    });

    it.each([
      ['quoted', SUBMIT_QUOTED_INTENT],
      ['quote-less', SUBMIT_INTENT],
    ] as const)('TEST-4 classifies all-invalid %s observations as snapshot-invalid', async (_label, intent) => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const session = createFakeBrowserSession(new Map());
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue({ ...capture([]), tree: SNAPSHOT_INVALID });
      const result = await scenario(session, intent, undefined, { clock, timeoutMs: 100 });

      expect(snapshots).toHaveBeenCalledTimes(3);
      expect(result.outcome.results[0]?.result).toMatchObject({ status: 'error', steps: [{ status: 'error', kind: 'environment' }] });
      expect(result.executor.structuredRequests).toHaveLength(0);
    });

    it('TEST-4 compares quote-less rawYaml across an invalid intervening observation', async () => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprintFor('Submit')));
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot')
        .mockResolvedValueOnce(capture(['Submit'], 'same'))
        .mockResolvedValueOnce({ ...capture([]), tree: SNAPSHOT_INVALID })
        .mockResolvedValue(capture(['Submit'], 'same'));
      const result = await scenario(session, SUBMIT_INTENT, scriptedAi({ outcome: 'found', role: 'button', name: 'Submit' }), { clock, timeoutMs: 200 });

      expect(snapshots).toHaveBeenCalledTimes(3);
      expect(result.outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'passed', binding: { provenance: 'ai-proposed' } });
      expect(result.executor.structuredRequests).toHaveLength(1);
    });

    it('TEST-5 acquires one session across multiple stage-1 observations', async () => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprintFor('Submit')));
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot')
        .mockResolvedValueOnce(capture([])).mockResolvedValue(capture(['Submit']));
      const result = await scenario(session, SUBMIT_QUOTED_INTENT, undefined, { clock, timeoutMs: 100 });

      expect(result.outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'passed' });
      expect(snapshots).toHaveBeenCalledTimes(2);
      expect(result.uiExecutor).toHaveBeenCalledTimes(1);
      expect(result.sessionFactory).toHaveBeenCalledTimes(1);
    });

    it('TEST-5 propagates an integrity error from the final stage-1 observation', async () => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const session = createFakeBrowserSession(new Map());
      const violation = new IntegrityViolationError('Final capture violated integrity.');
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot')
        .mockResolvedValueOnce(capture([])).mockRejectedValueOnce(violation);
      const result = await scenario(session, SUBMIT_QUOTED_INTENT, undefined, { clock, timeoutMs: 100 });

      expect(snapshots).toHaveBeenCalledTimes(2);
      expect(clock.sleepCalls).toEqual([100]);
      expect(result.outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    });

    it('TEST-5 interrupts a stage-1 wait on abort', async () => {
      const controller = new AbortController();
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const session = createFakeBrowserSession(new Map());
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture([]));
      const sleep = vi.spyOn(clock, 'sleep').mockImplementation(async () => {
        controller.abort(new Error('binding aborted during wait'));
        throw controller.signal.reason;
      });
      const result = await scenario(session, SUBMIT_QUOTED_INTENT, undefined, { clock, timeoutMs: 100, signal: controller.signal });

      expect(snapshots).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(result.outcome.results[0]?.result.status).toBe('error');
    });

    it('TEST-5 observes no stage-1 snapshot when already aborted', async () => {
      const controller = new AbortController();
      controller.abort(new Error('binding already aborted'));
      const session = createFakeBrowserSession(new Map());
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot');
      const result = await scenario(session, SUBMIT_QUOTED_INTENT, undefined, { signal: controller.signal });

      expect(snapshots).not.toHaveBeenCalled();
      expect(result.outcome.interrupted).toBe(true);
    });

    it('TEST-5 checks abort before the observation following a wait', async () => {
      const controller = new AbortController();
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const originalSleep = clock.sleep.bind(clock);
      vi.spyOn(clock, 'sleep').mockImplementation(async (ms, signal) => {
        await originalSleep(ms, signal);
        controller.abort(new Error('binding aborted before next observation'));
      });
      const session = createFakeBrowserSession(new Map());
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture([]));
      const result = await scenario(session, SUBMIT_QUOTED_INTENT, undefined, { clock, timeoutMs: 100, signal: controller.signal });

      expect(clock.sleepCalls).toEqual([100]);
      expect(snapshots).toHaveBeenCalledTimes(2); // One stage-1 capture plus failure evidence.
      expect(result.outcome.results[0]?.result.status).toBe('error');
    });

    it.each([
      ['absent name', ['Submit'], { outcome: 'found', role: 'button', name: 'Missing' }],
      ['two matching nodes', ['Submit', 'Submit'], { outcome: 'found', role: 'button', name: 'Submit' }],
      ['roleHint mismatch', ['Submit'], { outcome: 'found', role: 'link', name: 'Submit' }],
    ] as const)('TEST-R5 rejects %s without an operation', async (_label, names, proposal) => {
      const session = createFakeBrowserSession(new Map());
      vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(names));
      const result = await scenario(session, SUBMIT_INTENT, scriptedAi(proposal), { timeoutMs: 0 });

      expect(result.executor.structuredRequests).toHaveLength(1);
      expect(result.outcome.results[0]?.error).toMatchObject({ kind: 'grounding-unresolved', details: { reason: 'proposal-rejected' } });
      expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
    });

    it('TEST-R5 rejects a candidate that changes before pre-action verification', async () => {
      const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT));
      vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(['Submit']));
      vi.spyOn(session, 'resolveGrounded').mockResolvedValue({ kind: 'miss', reason: 'fingerprint-mismatch' });
      const result = await scenario(session, SUBMIT_INTENT, scriptedAi({ outcome: 'found', role: 'button', name: 'Submit' }), { timeoutMs: 0 });

      expect(result.executor.structuredRequests).toHaveLength(1);
      expect(result.outcome.results[0]?.error).toMatchObject({ kind: 'grounding-unresolved', details: { reason: 'candidate-changed' } });
      expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
    });

    it.each([
      ['NFD', 'Cafe\u0301', 'Café'],
      ['repeated whitespace', 'Submit   order', 'Submit order'],
    ] as const)('TEST-R5 persists the observed raw %s name instead of the proposal name', async (_label, observed, proposed) => {
      const locator = { strategy: 'accessibility', role: 'button', name: observed } as const;
      const session = createFakeBrowserSession(liveEntries([locator], fingerprintFor(observed)));
      vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture([observed]));
      const result = await scenario(session, SUBMIT_INTENT, scriptedAi({ outcome: 'found', role: 'button', name: proposed }), { timeoutMs: 0, confirms: true });

      expect(result.outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'passed', binding: { provenance: 'ai-proposed' } });
      const grounding = await readGrounding(result.recordingStorage.storage, result.testPath);
      expect(grounding.entries['click-submit']).toMatchObject({ kind: 'element', locator });
      expect(session.operations().filter((operation) => operation.type === 'perform')).toHaveLength(1);
    });

    it('TEST-R6 sends the settled quote-less snapshot to AI after 300ms of changing rendering', async () => {
      const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
      const session = createFakeBrowserSession(new Map());
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot').mockImplementation(async () => {
        const elapsed = clock.monotonicMs();
        return elapsed < 300 ? capture([`Transitional ${elapsed}`], `transition-${elapsed}`) : capture(['Submit'], 'settled');
      });
      const result = await scenario(session, SUBMIT_INTENT, undefined, { clock, timeoutMs: 500 });

      expect(snapshots).toHaveBeenCalledTimes(6);
      expect(result.executor.structuredRequests).toHaveLength(1);
      const received = JSON.stringify(result.executor.structuredRequests[0]?.context);
      expect(received).toContain('Submit');
      expect(received).not.toContain('Transitional');
    });
  });

  describe('TEST-R7 and TEST-R8 confirmation and write-back', () => {
    const click = { id: 'click-submit', kind: 'action', action: 'click', intent: SUBMIT_QUOTED_INTENT } as const;
    const confirm = { id: 'confirm-submit', kind: 'assert', check: 'element-visible', intent: SUBMIT_QUOTED_INTENT, confirms: ['click-submit'] } satisfies TestStep;
    const laterFailure = { id: 'fail-later', kind: 'assert', check: 'text-visible', text: 'Never shown' } as const;
    const digest = sha256HexOfCanonicalJson({ stepKind: 'action', operation: 'click', intent: SUBMIT_QUOTED_INTENT });
    const capture = (names: readonly string[]) => ({
      tree: { role: 'root', name: '', children: names.map((name) => ({ role: 'button', name, children: [] })) },
      rawYaml: names.join(','), scalarValues: [],
    });
    const fingerprintResult = computeAccessibilityFingerprint(capture(['Submit']).tree, SUBMIT, []);
    if (fingerprintResult.kind !== 'ok') throw new Error('The confirmation fixture needs one fingerprintable Submit button.');
    const submitFingerprint = fingerprintResult.fingerprint;
    const hitEntry = { kind: 'element', locator: SUBMIT, fingerprint: submitFingerprint, intentDigest: digest, provenance: 'quoted-match' } as const;
    async function fixture(options: {
      steps?: readonly TestStep[];
      entries?: GroundingDocument['entries'];
      names?: readonly string[];
      session?: ReturnType<typeof createFakeBrowserSession>;
      localWriteBack?: 'auto' | 'explicit';
      secrets?: RunDeps['secrets'];
    } = {}) {
      const names = options.names ?? ['Submit'];
      const steps = options.steps ?? [click, confirm];
      const cached = options.entries?.['click-submit'];
      const session = options.session ?? createFakeBrowserSession(liveEntries([SUBMIT], cached?.kind === 'element' ? cached.fingerprint : submitFingerprint), {
        assertOutcome: steps.some((step) => step.id === laterFailure.id)
          ? { passed: false, message: 'Never shown' }
          : { passed: true },
      });
      vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue(capture(names));
      const base = createScenario();
      const deps: RunDeps = {
        ...base.deps,
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
        config: { ...base.deps.config, grounding: { repositoryPolicy: 'committed', localWriteBack: options.localWriteBack ?? 'auto' } },
        ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
      };
      const testPath = await writePrompt(base.recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
      await seedFreshArtifacts(base.recordingStorage.storage, testPath, steps, options.entries ?? {});
      const groundingPath = deps.layout.groundingPathFor(testPath);
      const before = await base.recordingStorage.storage.readText(groundingPath);
      return { ...base, deps, session, testPath, groundingPath, before };
    }

    it('TEST-R7 writes provenance, intentDigest, and locator after one passing element-visible confirmation', async () => {
      const f = await fixture();
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.status).toBe('passed');
      expect((await readGrounding(f.recordingStorage.storage, f.testPath)).entries['click-submit']).toMatchObject({
        kind: 'element', provenance: 'quoted-match', intentDigest: digest, locator: SUBMIT,
      });
    });

    it('TEST-R7 leaves no click entry when its confirming assert fails', async () => {
      const f = await fixture({ names: ['Submit'] });
      vi.spyOn(f.session, 'accessibilitySnapshot').mockResolvedValueOnce(capture(['Submit'])).mockResolvedValue(capture([]));
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.status).toBe('failed');
      expect((await readGrounding(f.recordingStorage.storage, f.testPath)).entries['click-submit']).toBeUndefined();
    });

    it('TEST-R7 saves on completion without confirms promotion from an element-visible assert matching two elements', async () => {
      const f = await fixture({ names: ['Submit', 'Submit'] });
      vi.spyOn(f.session, 'accessibilitySnapshot').mockResolvedValueOnce(capture(['Submit'])).mockResolvedValue(capture(['Submit', 'Submit']));
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.steps[1]).toMatchObject({ status: 'passed' });
      expect(outcome.results[0]?.result.status).toBe('passed');
      // Two matches cannot confirm the action, but SPEC-SAVE-1 saves it on completion.
      const entry = (await readGrounding(f.recordingStorage.storage, f.testPath)).entries['click-submit'];
      expect(entry).toBeDefined();
      expect(entry).toMatchObject({ kind: 'element' });
    });

    it('TEST-R7 requires both confirming steps when the second is skipped', async () => {
      const second = { ...confirm, id: 'confirm-again' };
      const f = await fixture({ steps: [click, confirm, laterFailure, second] });
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.steps).toMatchObject([{ status: 'passed' }, { status: 'passed' }, { status: 'failed' }, { status: 'skipped' }]);
      expect((await readGrounding(f.recordingStorage.storage, f.testPath)).entries['click-submit']).toBeUndefined();
    });

    it('TEST-R7 writes an already confirmed click when a later unrelated step fails', async () => {
      const f = await fixture({ steps: [click, confirm, laterFailure] });
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.status).toBe('failed');
      expect((await readGrounding(f.recordingStorage.storage, f.testPath)).entries['click-submit']).toMatchObject({ intentDigest: digest, locator: SUBMIT });
    });

    it('TEST-R7 suppresses a confirmed entry when effective local write-back is disabled', async () => {
      const f = await fixture({ localWriteBack: 'explicit' });
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.status).toBe('passed');
      expect(await f.recordingStorage.storage.readText(f.groundingPath)).toBe(f.before);
    });

    it('TEST-R7 aborts with IntegrityViolationError if a resolved secret is in the write-back payload', async () => {
      const secretRef = '{{secrets.write_back}}';
      const secretValue = HIGH_ENTROPY_TOKEN_LITERAL;
      const fill = { id: 'fill-password', kind: 'action', action: 'fill-secret', intent: PASSWORD_INTENT, secretRef } as const;
      const fillDigest = sha256HexOfCanonicalJson({ stepKind: 'action', operation: 'fill-secret', intent: PASSWORD_INTENT });
      const session = createFakeBrowserSession(new Map([
        ...liveEntries([PASSWORD]),
        ...liveEntries([SUBMIT], submitFingerprint),
      ]));
      const f = await fixture({
        session,
        steps: [fill, click, confirm],
        secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
        entries: {
          'fill-password': { kind: 'element', locator: PASSWORD, fingerprint: FINGERPRINT, intentDigest: fillDigest, provenance: 'quoted-match' },
          'unrelated-entry': { ...hitEntry, locator: { strategy: 'accessibility', role: 'button', name: secretValue } },
        },
      });
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.steps.slice(0, 3)).toMatchObject([
        { id: 'fill-password', status: 'passed' },
        { id: 'click-submit', status: 'passed' },
        { id: 'confirm-submit', status: 'passed' },
      ]);
      expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
      expect(await f.recordingStorage.storage.readText(f.groundingPath)).toBe(f.before);
    });

    it.each([
      ['digest mismatch', 'click-other', { ...hitEntry, intentDigest: 'b'.repeat(64) }],
      ['unknown step ID', 'unknown-action', hitEntry],
    ] as const)('TEST-R7 preserves a %s entry byte-identically during write-back', async (_case, id, entry) => {
      const f = await fixture({ entries: { [id]: entry } });
      const beforeEntry = JSON.stringify(JSON.parse(f.before).entries[id]);
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.status).toBe('passed');
      expect(JSON.stringify(JSON.parse(await f.recordingStorage.storage.readText(f.groundingPath)).entries[id])).toBe(beforeEntry);
      expect((await readGrounding(f.recordingStorage.storage, f.testPath)).entries['click-submit']).toBeDefined();
    });

    it('TEST-R8 calls a throwing click operation once and writes no entry', async () => {
      const session = createFakeBrowserSession(liveEntries([SUBMIT], submitFingerprint), { onPerform: () => { throw new Error('operation failed'); } });
      const perform = vi.spyOn(session, 'perform');
      const f = await fixture({ session });
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.status).toBe('error');
      expect(perform).toHaveBeenCalledTimes(1);
      expect((await readGrounding(f.recordingStorage.storage, f.testPath)).entries['click-submit']).toBeUndefined();
    });

    it('TEST-5 preserves the grounding file when a confirmed hit operation throws', async () => {
      const session = createFakeBrowserSession(liveEntries([SUBMIT], submitFingerprint), { onPerform: () => { throw new Error('operation failed'); } });
      const perform = vi.spyOn(session, 'perform');
      const f = await fixture({ session, steps: [click], entries: { 'click-submit': hitEntry } });
      const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve: false });
      expect(outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'error', binding: { provenance: 'grounding', confirmed: true } });
      expect(perform).toHaveBeenCalledTimes(1);
      expect(await f.recordingStorage.storage.readText(f.groundingPath)).toBe(f.before);
    });

    it('TEST-6 writes a preceding independent confirmation but preserves a throwing hit entry', async () => {
      const firstClick = { ...click, id: 'click-first' };
      const firstConfirm = { ...confirm, id: 'confirm-first', confirms: ['click-first'] };
      let performed = 0;
      const session = createFakeBrowserSession(liveEntries([SUBMIT], submitFingerprint), {
        onPerform: () => { if (++performed === 2) throw new Error('second operation failed'); },
      });
      const perform = vi.spyOn(session, 'perform');
      const f = await fixture({ session, steps: [firstClick, firstConfirm, click], entries: { 'click-submit': hitEntry } });
      const beforeHit = JSON.parse(f.before).entries['click-submit'];
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      const after = await readGrounding(f.recordingStorage.storage, f.testPath);
      expect(outcome.results[0]?.result.steps[0]?.binding).toMatchObject({ provenance: 'quoted-match', confirmed: true });
      expect(outcome.results[0]?.result.steps[2]).toMatchObject({ status: 'error', binding: { provenance: 'grounding', confirmed: true } });
      expect(perform).toHaveBeenCalledTimes(2);
      expect(after.entries['click-first']).toMatchObject({ kind: 'element', intentDigest: digest, locator: SUBMIT, provenance: 'quoted-match' });
      expect(after.entries['click-submit']).toEqual(beforeHit);
    });

    it('TEST-R8 retains a verified hit when a later unrelated step fails', async () => {
      const f = await fixture({ steps: [click, laterFailure], entries: { 'click-submit': hitEntry } });
      const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve: false });
      expect(outcome.results[0]?.result.status).toBe('failed');
      expect(await f.recordingStorage.storage.readText(f.groundingPath)).toBe(f.before);
    });

    it('TEST-R8 preserves the old entry byte-identically after verify miss when the case does not complete', async () => {
      const session = createFakeBrowserSession(liveEntries([SUBMIT], submitFingerprint), {
        assertOutcome: { passed: false, message: 'Never shown' },
      });
      const f = await fixture({ session, steps: [click, laterFailure], entries: { 'click-submit': { ...hitEntry, fingerprint: FINGERPRINT } } });
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'passed' });
      expect(outcome.results[0]?.result.status).toBe('failed');
      // SPEC-SAVE-5 preserves the old entry when the replacement is never confirmed.
      expect(await f.recordingStorage.storage.readText(f.groundingPath)).toBe(f.before);
    });

    it('TEST-R8 replaces the old entry after verify miss when the case completes', async () => {
      const session = createFakeBrowserSession(liveEntries([SUBMIT], submitFingerprint));
      const f = await fixture({ session, steps: [click], entries: { 'click-submit': { ...hitEntry, fingerprint: FINGERPRINT } } });
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.status).toBe('passed');
      // SPEC-SAVE-1 saves the fresh binding on completion even without a confirmer.
      expect((await readGrounding(f.recordingStorage.storage, f.testPath)).entries['click-submit']).toEqual({ ...hitEntry, components: fingerprintResult.components });
      expect(await f.recordingStorage.storage.readText(f.groundingPath)).not.toBe(f.before);
    });
  });

  describe('TEST-R9 grounding-free element asserts', () => {
    const capture = (names: readonly string[]) => ({
      tree: { role: 'root', name: '', children: names.map((name) => ({ role: 'button', name, children: [] })) },
      rawYaml: names.join(','), scalarValues: [],
    });
    const invalid = { ...capture([]), tree: SNAPSHOT_INVALID };
    const visible = { id: 'assert-submit', kind: 'assert', check: 'element-visible', intent: SUBMIT_QUOTED_INTENT } as const;
    const count = { id: 'assert-submit', kind: 'assert', check: 'element-count', intent: SUBMIT_QUOTED_INTENT, count: 0 } as const;
    const equals = { id: 'assert-submit', kind: 'assert', check: 'text-equals', intent: SUBMIT_QUOTED_INTENT, text: 'Continue' } as const;

    async function fixture(step: TestStep, samples: readonly (ReturnType<typeof capture> | typeof invalid)[], text = 'Continue') {
      const session = createFakeBrowserSession(liveEntries([SUBMIT]), {
        captureValues: new Map([[elementRefKey(SUBMIT), { text, value: '' }]]),
      });
      const snapshots = vi.spyOn(session, 'accessibilitySnapshot');
      for (const sample of samples.slice(0, -1)) snapshots.mockResolvedValueOnce(sample);
      snapshots.mockResolvedValue(samples[samples.length - 1]!);
      const base = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
      const testPath = await writePrompt(base.recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
      await seedFreshArtifacts(base.recordingStorage.storage, testPath, [step]);
      const groundingPath = base.deps.layout.groundingPathFor(testPath);
      const before = await base.recordingStorage.storage.readText(groundingPath);
      base.recordingStorage.writes.length = 0;
      return { ...base, session, snapshots, groundingPath, before };
    }

    async function checkNoGroundingOrAi(f: Awaited<ReturnType<typeof fixture>>) {
      expect(f.recordingStorage.writes.some(({ path }) => path === f.groundingPath)).toBe(false);
      expect(await f.recordingStorage.storage.readText(f.groundingPath)).toBe(f.before);
      expect(f.resolveAiExecutor).not.toHaveBeenCalled();
      expect(aiCalls(f.events)).toEqual([]);
    }

    it.each([false, true])('polls element-visible from zero to one match with resolve=%s', async (resolve) => {
      const f = await fixture({ ...visible, timeoutMs: 200 }, [capture([]), capture(['Submit'])]);
      const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve });
      expect(outcome.results[0]?.result.status).toBe('passed');
      expect(f.snapshots).toHaveBeenCalledTimes(2);
      await checkNoGroundingOrAi(f);
    });

    it.each([false, true])('passes element-count zero matches with resolve=%s', async (resolve) => {
      const f = await fixture({ ...count, timeoutMs: 0 }, [capture([])]);
      const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve });
      expect(outcome.results[0]?.result.status).toBe('passed');
      expect(f.snapshots).toHaveBeenCalledTimes(1);
      await checkNoGroundingOrAi(f);
    });

    it.each([false, true])('passes text-equals exact text with resolve=%s', async (resolve) => {
      const f = await fixture({ ...equals, timeoutMs: 0 }, [capture(['Submit'])]);
      const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve });
      expect(outcome.results[0]?.result.status).toBe('passed');
      await checkNoGroundingOrAi(f);
    });

    it.each([false, true])('fails text-equals mismatching text with resolve=%s', async (resolve) => {
      const f = await fixture({ ...equals, timeoutMs: 0 }, [capture(['Submit'])], 'Wrong');
      const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve });
      expect(outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'failed', expected: 'Element button "Submit" has text "Continue".', actual: 'Wrong' });
      await checkNoGroundingOrAi(f);
    });

    it.each(['', '   '] as const)('TEST-8 explains a text-equals failure with empty observed text %j', async (rawText) => {
      const f = await fixture({ ...equals, timeoutMs: 0 }, [capture(['Submit'])], rawText);
      const captureValue = vi.spyOn(f.session, 'captureValue');
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      const result = outcome.results[0]?.result;

      expect(captureValue).toHaveBeenCalled();
      expect(await captureValue.mock.results[0]?.value).toBe(rawText);
      expect(result).toMatchObject({
        status: 'failed', explanation: 'The element text was empty.',
        steps: [{ id: 'assert-submit', status: 'failed', actual: 'The element text was empty.' }],
      });
      expect(outcome.results[0]?.error).toBeUndefined();
      const report = buildRunReport({
        startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
        options: { allowEmpty: false, list: false }, outcome,
      });
      expect(report.envelope.errors).toEqual([]);
      assertDiagnosable(report.envelope);
      await checkNoGroundingOrAi(f);
    });

    it.each([false, true])('fails ambiguous text-equals with resolve=%s', async (resolve) => {
      const f = await fixture({ ...equals, timeoutMs: 0 }, [capture(['Submit', 'Submit'])]);
      const outcome = await run(f.deps, { ...DEFAULT_OPTIONS, resolve });
      expect(outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'failed', expected: 'Element button "Submit" has text "Continue".', actual: 'ambiguous' });
      await checkNoGroundingOrAi(f);
    });

    it('retries one invalid snapshot and passes on the next valid sample', async () => {
      const f = await fixture({ ...visible, timeoutMs: 200 }, [invalid, capture(['Submit'])]);
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.status).toBe('passed');
      expect(f.snapshots).toHaveBeenCalledTimes(2);
      await checkNoGroundingOrAi(f);
    });

    it('retries one rejected innerText read and passes on the next poll', async () => {
      const f = await fixture({ ...equals, timeoutMs: 200 }, [capture(['Submit'])]);
      const captureValue = vi.spyOn(f.session, 'captureValue');
      captureValue.mockRejectedValueOnce(new BoundElementRejectedError('element-detached', 'detached'));
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.status).toBe('passed');
      expect(f.snapshots).toHaveBeenCalledTimes(2);
      expect(captureValue).toHaveBeenCalledTimes(2);
      await checkNoGroundingOrAi(f);
    });

    it('treats another innerText exception as a case error', async () => {
      const f = await fixture({ ...equals, timeoutMs: 200 }, [capture(['Submit'])]);
      vi.spyOn(f.session, 'captureValue').mockRejectedValueOnce(new TypeError('read failed'));
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.status).toBe('error');
      expect(f.snapshots).toHaveBeenCalledTimes(2);
      await checkNoGroundingOrAi(f);
    });

    it.each([
      ['zero matches', { ...visible, timeoutMs: 0 }, capture([]), 'Element button "Submit" is visible.', 'matched 0'],
      ['count mismatch', { ...count, timeoutMs: 0 }, capture(['Submit']), 'Element button "Submit" has count 0.', 'matched 1'],
      ['snapshot-invalid', { ...visible, timeoutMs: 0 }, invalid, 'Element button "Submit" is visible.', 'snapshot-invalid'],
      ['ambiguous', { ...equals, timeoutMs: 0 }, capture(['Submit', 'Submit']), 'Element button "Submit" has text "Continue".', 'ambiguous'],
      ['text mismatch', { ...equals, timeoutMs: 0 }, capture(['Submit']), 'Element button "Submit" has text "Continue".', 'Wrong'],
    ] as const)('uses final %s sample for assertion evidence', async (_label, step, sample, expected, actual) => {
      const f = await fixture(step as TestStep, [sample], 'Wrong');
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'failed', expected, actual });
      await checkNoGroundingOrAi(f);
    });

    it('uses binding-lost evidence when the final innerText read is rejected', async () => {
      const f = await fixture({ ...equals, timeoutMs: 0 }, [capture(['Submit'])]);
      vi.spyOn(f.session, 'captureValue').mockRejectedValue(new BoundElementRejectedError('element-detached', 'detached'));
      const outcome = await run(f.deps, DEFAULT_OPTIONS);
      expect(outcome.results[0]?.result.steps[0]).toMatchObject({ status: 'failed', expected: 'Element button "Submit" has text "Continue".', actual: 'binding-lost' });
      await checkNoGroundingOrAi(f);
    });
  });

  it.each([
    ['missing', 'No grounding is stored for this locator.'],
    ['fingerprint-mismatch', 'The stored grounding for this locator no longer matches the current page.'],
    ['element-not-found', 'The stored grounding for this locator has no matching element on the current page.'],
    ['ambiguous-match', 'The supplied locator matches more than one element in the current accessibility evidence. Add a distinguishing aria-label (or other accessible-name difference) to one of the matching elements so the locator can identify a single element.'],
    ['snapshot-invalid', 'The current accessibility evidence could not be parsed and cannot be trusted for this locator. Retry the run; if this persists, the page structure may use a form this parser does not recognize.'],
    ['secret-contaminated', 'The supplied locator\'s accessibility evidence contains a resolved secret value and cannot be fingerprinted or cached. Add an aria-label that does not echo the secret value to the affected element.'],
  ] as const)('reports GROUNDING_UNRESOLVED for element grounding %s without resolve', async (missReason, message) => {
    const hasEntry = missReason !== 'missing';
    const closed = vi.fn();
    const live = liveEntries([SUBMIT]);
    if (hasEntry && missReason !== 'secret-contaminated') {
      live.set(elementRefKey(SUBMIT), {
        currentFingerprint: FINGERPRINT,
        exists: true,
        scriptedMissReasons: { verify: missReason },
      });
    }
    const session = createFakeBrowserSession(live, { onClose: closed });
    if (missReason === 'secret-contaminated') {
      vi.spyOn(session, 'resolveGrounded').mockImplementation(async (): Promise<GroundedResolution> => ({ kind: 'miss', reason: missReason }));
    }
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const { deps, events, recordingStorage, resolveAiExecutor } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const steps: TestStep[] = [
      { id: 'before-grounding', kind: 'action', action: 'navigate', url: '/before' },
      { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
      { id: 'after-grounding', kind: 'action', action: 'navigate', url: '/after' },
    ];
    const entries = hasEntry ? elementGrounding(['click-submit'], {}, FINGERPRINT, intentDigestsFor(steps)) : {};
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps, entries);
    const groundingPath = `${TEST_DIR}/login.ambercast.grounding.json`;
    const groundingBefore = await recordingStorage.storage.readText(groundingPath);

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.error).toBeInstanceOf(GroundingUnresolvedError);
    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'grounding-unresolved',
      exitCode: 4,
      message,
      details: { stepId: 'click-submit', reason: hasEntry ? 'recoverable-miss' : 'missing' },
    });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [
        { id: 'before-grounding', status: 'passed' },
        { id: 'click-submit', status: 'error' },
        { id: 'after-grounding', status: 'skipped' },
      ],
      aiCalls: 0,
    });
    expect(reportError(outcome.results[0]!.error as GroundingUnresolvedError, { scope: 'case', caseId: 'login' })).toMatchObject({
      kind: 'usage', code: 'GROUNDING_UNRESOLVED', hint: expect.stringContaining('ambercast run --resolve'),
    });
    expect(await recordingStorage.storage.readText(groundingPath)).toBe(groundingBefore);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
    expect(session.operations().filter((operation) => operation.type === 'perform' && operation.action.type === 'click')).toEqual([]);
    if (hasEntry) {
      expect(resolveGrounded).toHaveBeenCalledWith(SUBMIT, { mode: 'verify', fingerprint: FINGERPRINT });
    } else {
      expect(resolveGrounded).not.toHaveBeenCalled();
    }
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no grounding file', async (storage: StorageAdapter, testPath: string, steps: readonly TestStep[]) => {
      await createFreshPlan(storage, testPath, steps);
    }],
    ['malformed grounding JSON', async (storage: StorageAdapter, testPath: string, steps: readonly TestStep[]) => {
      await seedFreshArtifacts(storage, testPath, steps, elementGrounding(['click-submit']));
      await storage.writeText(`${TEST_DIR}/login.ambercast.grounding.json`, '{ malformed');
    }],
    ['a grounding document with a stale plan digest', async (storage: StorageAdapter, testPath: string, steps: readonly TestStep[]) => {
      await seedFreshArtifacts(storage, testPath, steps, elementGrounding(['click-submit']));
      await storage.writeText(
        `${TEST_DIR}/login.ambercast.grounding.json`,
        toCanonicalArtifactText({
          schemaVersion: 1,
          planDigest: 'f'.repeat(64),
          entries: elementGrounding(['click-submit']),
        } as unknown as JsonValueT),
      );
    }],
  ] as const)('reports GROUNDING_UNRESOLVED for %s in cache-only mode', async (_description, arrangeGrounding) => {
    const closed = vi.fn();
    const session = createFakeBrowserSession(liveEntries([SUBMIT]), { onClose: closed });
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const steps: TestStep[] = [
      { id: 'before-grounding', kind: 'action', action: 'navigate', url: '/before' },
      { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
      { id: 'after-grounding', kind: 'action', action: 'navigate', url: '/after' },
    ];
    await arrangeGrounding(recordingStorage.storage, testPath, steps);

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.error).toBeInstanceOf(GroundingUnresolvedError);
    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'grounding-unresolved',
      exitCode: 4,
      message: 'No grounding is stored for this locator.',
      details: { stepId: 'click-submit', reason: 'missing' },
    });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [
        { id: 'before-grounding', status: 'passed' },
        { id: 'click-submit', status: 'error', kind: 'environment' },
        { id: 'after-grounding', status: 'skipped' },
      ],
    });
    expect(resolveGrounded).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('classifies an unclassified browser-session error and closes the session', async () => {
    const closed = vi.fn();
    const session = createFakeBrowserSession(liveEntries([SUBMIT]), {
      onPerform(action) {
        if (action.type === 'click') {
          throw new Error('detached element');
        }
      },
      onClose: closed,
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const steps: TestStep[] = [
      { id: 'before-browser-error', kind: 'action', action: 'navigate', url: '/before' },
      { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
      { id: 'after-browser-error', kind: 'action', action: 'navigate', url: '/after' },
    ];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps, elementGrounding(['click-submit']));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(UnexpectedCrashError);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'unexpected-crash', exitCode: 3 });
    expect(outcome.results[0]?.result).toMatchObject({ status: 'error', steps: [
      { id: 'before-browser-error', status: 'passed' },
      { id: 'click-submit', status: 'error', kind: 'environment' },
      { id: 'after-browser-error', status: 'skipped' },
    ] });
    const report = buildRunReport({
      startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome,
    });
    expect(report.exitCode).toBe(3);
    expect(report.envelope.errors).toEqual([expect.objectContaining({
      scope: 'case', kind: 'environment', code: 'UNEXPECTED_CRASH',
      caseId: outcome.results[0]!.result.id, details: { cause: { name: 'Error' } },
    })]);
    assertDiagnosable(report.envelope);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('emits step-start for a step before its dispatch begins, not only by the time the run resolves', async () => {
    const eventsAtSecondPerform: RunEvent[] = [];
    const session = createFakeBrowserSession(liveEntries([EMAIL, SUBMIT]), {
      onPerform(action) {
        if (action.type === 'click') {
          eventsAtSecondPerform.push(...events.emitted());
          throw new Error('detached element');
        }
      },
    });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const steps: TestStep[] = [
      { id: 'fill-first', kind: 'action', action: 'fill', target: EMAIL, intent: EMAIL_INTENT, value: 'person@example.test' },
      { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
      { id: 'after-browser-error', kind: 'action', action: 'navigate', url: '/after' },
    ];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps,
      elementGrounding(['fill-first', 'click-submit'], {}, FINGERPRINT, intentDigestsFor(steps)));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [
        { id: 'fill-first', status: 'passed' },
        { id: 'click-submit', status: 'error', kind: 'environment' },
        { id: 'after-browser-error', status: 'skipped' },
      ],
    });
    // Sampling events at onPerform entry proves a step-start seen there was
    // emitted before dispatch, rather than deferred until the run settles.
    expect(eventsAtSecondPerform).toEqual([
      { type: 'step-start', stepId: 'fill-first' },
      { type: 'step-result', stepId: 'fill-first', via: 'grounding' },
      { type: 'step-start', stepId: 'click-submit' },
    ]);
    expect(events.emitted()).toEqual([
      ...eventsAtSecondPerform,
      expect.objectContaining({
        type: 'unclassified-rejection', stepId: 'click-submit', name: 'Error', message: 'detached element', stack: expect.any(String),
      }),
    ]);
  });

  it('continues a sibling case after a browser-launch failure', async () => {
    const firstDriver = createFakeUiExecutor(() => createFakeBrowserSession(new Map()));
    vi.spyOn(firstDriver, 'launch').mockRejectedValue(new BrowserLaunchFailedError('first case cannot launch'));
    const secondClosed = vi.fn();
    const secondDriver = createFakeUiExecutor(() => createFakeBrowserSession(new Map(), { onClose: secondClosed }));
    const drivers = [firstDriver, secondDriver];
    const uiExecutor = vi.fn<RunDeps['uiExecutor']>(() => drivers.shift()!);
    const { deps, recordingStorage } = createScenario({
      uiExecutor,
      discoverTestFiles: async () => ['first.test.md', 'second.test.md'],
    });
    const firstPath = await writePrompt(recordingStorage.storage, 'first.test.md');
    const secondPath = await writePrompt(recordingStorage.storage, 'second.test.md');
    await seedFreshArtifacts(recordingStorage.storage, firstPath, [{ id: 'open-first', kind: 'action', action: 'navigate', url: '/first' }]);
    await seedFreshArtifacts(recordingStorage.storage, secondPath, [{ id: 'open-second', kind: 'action', action: 'navigate', url: '/second' }]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results).toHaveLength(2);
    expect(outcome.results.map(({ result }) => result.status)).toEqual(['error', 'passed']);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'browser-launch-failed' });
    expect(secondClosed).toHaveBeenCalledTimes(1);
  });

  it('continues a sibling case after a generic browser-launch rejection with classified details', async () => {
    const firstDriver = createFakeUiExecutor(() => createFakeBrowserSession(new Map()));
    vi.spyOn(firstDriver, 'launch').mockRejectedValue(new Error('generic launch failure'));
    const secondDriver = createFakeUiExecutor(() => createFakeBrowserSession(new Map()));
    const drivers = [firstDriver, secondDriver];
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn<RunDeps['uiExecutor']>(() => drivers.shift()!),
      discoverTestFiles: async () => ['first.test.md', 'second.test.md'],
    });
    const firstPath = await writePrompt(recordingStorage.storage, 'first.test.md');
    const secondPath = await writePrompt(recordingStorage.storage, 'second.test.md');
    await seedFreshArtifacts(recordingStorage.storage, firstPath, [{ id: 'open-first', kind: 'action', action: 'navigate', url: '/first' }]);
    await seedFreshArtifacts(recordingStorage.storage, secondPath, [{ id: 'open-second', kind: 'action', action: 'navigate', url: '/second' }]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results.map(({ result }) => result.status)).toEqual(['error', 'passed']);
    expect(outcome.results[0]).toMatchObject({
      error: { kind: 'browser-launch-failed', details: { reason: 'launch-failed', engine: 'chromium' } },
    });
  });

  it('stops scheduling later cases after caller cancellation while retaining a completed case', async () => {
    const controller = new AbortController();
    const firstClosed = vi.fn(() => controller.abort(new Error('stop after first case')));
    const sessionFactory = vi.fn<() => BrowserSession>(() => createFakeBrowserSession(new Map(), { onClose: firstClosed }));
    const { deps, recordingStorage, sessionFactory: defaultFactory } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(sessionFactory)),
      discoverTestFiles: async () => ['first.test.md', 'second.test.md'],
      signal: controller.signal,
    });
    const firstPath = await writePrompt(recordingStorage.storage, 'first.test.md');
    const secondPath = await writePrompt(recordingStorage.storage, 'second.test.md');
    await seedFreshArtifacts(recordingStorage.storage, firstPath, [{ id: 'open-first', kind: 'action', action: 'navigate', url: '/first' }]);
    await seedFreshArtifacts(recordingStorage.storage, secondPath, [{ id: 'open-second', kind: 'action', action: 'navigate', url: '/second' }]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]?.result).toMatchObject({ file: firstPath, status: 'passed' });
    expect(firstClosed).toHaveBeenCalledTimes(1);
    expect(sessionFactory).toHaveBeenCalledTimes(1);
    expect(defaultFactory).not.toHaveBeenCalled();
  });

  it('measures one case with the injected monotonic clock', async () => {
    const fixed = createFixedClock(new Date('2026-08-09T00:00:00.000Z'), 100);
    const monotonicMs = vi.fn<() => number>()
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(137);
    const clock: Clock = { ...fixed, monotonicMs };
    const { deps, recordingStorage } = createScenario({
      clock,
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => createFakeBrowserSession(new Map()))),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'open-home', kind: 'action', action: 'navigate', url: '/' }]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(monotonicMs).toHaveBeenCalledTimes(3);
    expect(outcome.results[0]?.result.durationMs).toBe(37);
  });

  it('applies grep to discovered POSIX-relative paths before reading an excluded prompt', async () => {
    const { deps, recordingStorage } = createScenario({
      discoverTestFiles: async () => ['matching/login.test.md', 'other/skip.test.md'],
    });
    const matchingPath = await writePrompt(recordingStorage.storage, 'matching/login.test.md');
    await seedFreshArtifacts(recordingStorage.storage, matchingPath, [{ id: 'open-login', kind: 'action', action: 'navigate', url: '/' }]);

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, grep: /^matching\// });

    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]?.result).toMatchObject({ file: matchingPath, status: 'passed' });
    expect(recordingStorage.reads).not.toContain(`${TEST_DIR}/other/skip.test.md`);
  });

  it('applies grep to literal paths in their POSIX-relative form', async () => {
    const { deps, recordingStorage } = createScenario();
    const matchingPath = await writePrompt(recordingStorage.storage, 'matching/login.test.md');
    const excludedPath = await writePrompt(recordingStorage.storage, 'other/skip.test.md');
    await seedFreshArtifacts(recordingStorage.storage, matchingPath, [{ id: 'open-login', kind: 'action', action: 'navigate', url: '/' }]);

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, files: [matchingPath, excludedPath], grep: /^matching\// });

    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]?.result).toMatchObject({ file: matchingPath, status: 'passed' });
    expect(recordingStorage.reads).not.toContain(excludedPath);
  });

  it('reports no tests found when discovery resolves no prompt files', async () => {
    const { deps } = createScenario({ discoverTestFiles: async () => [] });

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.noTestsFound).toBe(true);
    expect(outcome.results).toEqual([]);
  });

  it.each([
    [false, false, true, 5, 'zero-match replay'],
    [false, true, true, 0, 'zero-match listing'],
    [true, false, true, 0, 'allowed zero-match replay'],
    [true, true, true, 0, 'allowed zero-match listing'],
    [false, false, false, 0, 'matched replay'],
    [false, true, false, 0, 'matched listing'],
    [true, false, false, 0, 'matched allowed replay'],
    [true, true, false, 0, 'matched allowed listing'],
  ] as const)(
    'applies allow-empty/list policy for %s/%s with noTestsFound=%s (%s)',
    async (allowEmpty, list, noTestsFound, exitCode, _description) => {
      const { deps, recordingStorage } = createScenario({ discoverTestFiles: async () => (
        noTestsFound ? [] : ['login.test.md']
      ) });
      let testPath: string | undefined;
      if (!noTestsFound) {
        testPath = await writePrompt(recordingStorage.storage);
        await createFreshPlan(recordingStorage.storage, testPath, [
          { id: 'open-home', kind: 'action', action: 'navigate', url: '/' },
        ]);
      }

      const outcome = await run(deps, { ...DEFAULT_OPTIONS, allowEmpty, list });
      const report = buildRunReport({
        startedAt: '2026-08-09T00:00:00Z',
        durationMs: 0,
        options: { allowEmpty, list },
        outcome,
      });

      expect(report.exitCode).toBe(exitCode);
      if (noTestsFound) {
        expect(outcome).toEqual({ results: [], noTestsFound: true, listed: [], skipped: [], interrupted: false });
        return;
      }
      if (list) {
        expect(outcome).toEqual({
          results: [],
          noTestsFound: false,
          listed: [{ file: testPath }],
          skipped: [],
          interrupted: false,
        });
        return;
      }
      expect(outcome).toMatchObject({
        noTestsFound: false,
        listed: [],
        results: [{ result: { file: testPath, status: 'passed' } }],
      });
    },
  );

  it('lists matched paths without resolving AI, launching a browser, emitting events, or reading artifacts', async () => {
    const discoverTestFiles = vi.fn(async () => ['login.test.md']);
    const { deps, uiExecutor, events, recordingStorage, resolveAiExecutor } = createScenario({ discoverTestFiles });

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, list: true });

    expect(outcome).toEqual({
      results: [],
      noTestsFound: false,
      listed: [{ file: `${TEST_DIR}/login.test.md` }],
      skipped: [],
      interrupted: false,
    });
    expect(discoverTestFiles).toHaveBeenCalledTimes(1);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(uiExecutor).not.toHaveBeenCalled();
    expect(events.emitted()).toEqual([]);
    expect(recordingStorage.reads).toEqual([]);
    expect(recordingStorage.exists).toEqual([]);
    expect(recordingStorage.writes).toEqual([]);
  });

  it('lists a first-seen, grep-filtered deterministic selection from duplicated literal paths', async () => {
    const { deps, recordingStorage } = createScenario();
    const alpha = `${TEST_DIR}/suite/alpha.test.md`;
    const beta = `${TEST_DIR}/other/beta.test.md`;
    const gamma = `${TEST_DIR}/suite/gamma.test.md`;

    const outcome = await run(deps, {
      ...DEFAULT_OPTIONS,
      files: [gamma, beta, alpha, gamma, beta, alpha],
      grep: /^suite\//,
      list: true,
    });

    expect(outcome).toEqual({
      results: [],
      noTestsFound: false,
      listed: [{ file: gamma }, { file: alpha }],
      skipped: [],
      interrupted: false,
    });
    expect(recordingStorage.reads).toEqual([]);
    expect(recordingStorage.exists).toEqual([]);
  });

  it.each([
    ['outside the test directory', '/workspace/outside.test.md', 'outside-test-dir'],
    ['inside the test directory without the test suffix', `${TEST_DIR}/login.md`, 'not-test-md'],
    ['anonymous inside the test directory', `${TEST_DIR}/.test.md`, 'no-name'],
  ] as const)('rejects a literal prompt path %s before replay work begins', async (_description, path, reason) => {
    const { deps } = createScenario();

    await expect(run(deps, { ...DEFAULT_OPTIONS, files: [path] })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      exitCode: 2,
      details: { path, reason },
    } satisfies Partial<PromptPathInvalidError>);
  });

  it('processes a boundary-valid direct child of testDir without a prompt-path error', async () => {
    const { deps, recordingStorage } = createScenario();
    const path = await writePrompt(recordingStorage.storage, 'x.test.md');
    await seedFreshArtifacts(recordingStorage.storage, path, [
      { id: 'open-home', kind: 'action', action: 'navigate', url: '/' },
    ]);

    await expect(run(deps, { ...DEFAULT_OPTIONS, files: [path] })).resolves.toMatchObject({
      results: [{ result: { file: path, status: 'passed' } }],
      noTestsFound: false,
    });
  });

  it('keeps list mode lenient for an ineligible literal prompt path', async () => {
    const { deps } = createScenario();
    const path = '/workspace/outside.test.md';

    await expect(run(deps, { ...DEFAULT_OPTIONS, files: [path], list: true })).resolves.toEqual({
      results: [],
      noTestsFound: false,
      listed: [{ file: path }],
      skipped: [],
      interrupted: false,
    });
  });

  it('preflights the whole selection before reading an eligible first prompt or resolving AI', async () => {
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => createFakeAiExecutor());
    const { deps, recordingStorage } = createScenario({ resolveAiExecutor });
    const eligiblePath = await writePrompt(recordingStorage.storage, 'eligible.test.md');
    await seedFreshArtifacts(recordingStorage.storage, eligiblePath, []);
    const ineligiblePath = `${TEST_DIR}/ineligible.md`;
    recordingStorage.reads.splice(0);
    recordingStorage.exists.splice(0);
    recordingStorage.writes.splice(0);

    await expect(run(deps, {
      ...DEFAULT_OPTIONS,
      files: [eligiblePath, ineligiblePath],
    })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      details: { path: ineligiblePath, reason: 'not-test-md' },
    } satisfies Partial<PromptPathInvalidError>);
    expect(recordingStorage.reads).toEqual([]);
    expect(recordingStorage.writes).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('rejects an ineligible path before observing an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled before selection'));
    const { deps } = createScenario({ signal: controller.signal });
    const path = `${TEST_DIR}/ineligible.md`;

    await expect(run(deps, { ...DEFAULT_OPTIONS, files: [path] })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      details: { path, reason: 'not-test-md' },
    } satisfies Partial<PromptPathInvalidError>);
  });

  it('reports the first ineligible file reason in document order', async () => {
    const { deps } = createScenario();
    const firstPath = `${TEST_DIR}/.test.md`;
    const secondPath = '/workspace/outside.test.md';

    await expect(run(deps, { ...DEFAULT_OPTIONS, files: [firstPath, secondPath] })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      details: { path: firstPath, reason: 'no-name' },
    } satisfies Partial<PromptPathInvalidError>);
  });

  it('filters an ineligible path out with grep before eligibility validation', async () => {
    const { deps, recordingStorage } = createScenario();
    const eligiblePath = await writePrompt(recordingStorage.storage, 'matching/login.test.md');
    await seedFreshArtifacts(recordingStorage.storage, eligiblePath, [
      { id: 'open-home', kind: 'action', action: 'navigate', url: '/' },
    ]);
    const excludedIneligiblePath = `${TEST_DIR}/other/skip.md`;

    await expect(run(deps, {
      ...DEFAULT_OPTIONS,
      files: [eligiblePath, excludedIneligiblePath],
      grep: /^matching\//,
    })).resolves.toMatchObject({
      results: [{ result: { file: eligiblePath, status: 'passed' } }],
      noTestsFound: false,
    });
  });

  it('deduplicates an ineligible literal path before the one batch-level eligibility error', async () => {
    const { deps } = createScenario();
    const path = `${TEST_DIR}/duplicated.md`;
    const promptPathIneligibility = vi.spyOn(deps.layout, 'promptPathIneligibility');

    await expect(run(deps, { ...DEFAULT_OPTIONS, files: [path, path] })).rejects.toMatchObject({
      kind: 'prompt-path-invalid',
      exitCode: 2,
      details: { path, reason: 'not-test-md' },
    } satisfies Partial<PromptPathInvalidError>);
    expect(promptPathIneligibility).toHaveBeenCalledTimes(1);
  });

  it('keeps a grep-filtered empty list on the ordinary zero-match path', async () => {
    const { deps, recordingStorage } = createScenario({
      discoverTestFiles: async () => ['suite/alpha.test.md', 'suite/beta.test.md'],
    });

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, grep: /^other\//, list: true });

    expect(outcome).toEqual({ results: [], noTestsFound: true, listed: [], skipped: [], interrupted: false });
    expect(recordingStorage.reads).toEqual([]);
    expect(recordingStorage.exists).toEqual([]);
  });
});

describe('run interruption contract', () => {
  it('turns a pre-aborted execution batch into ordered pending identities without launching browser work', async () => {
    const controller = new AbortController();
    controller.abort();
    const { deps, uiExecutor, recordingStorage } = createScenario({ signal: controller.signal });

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, files: [`${TEST_DIR}/first.test.md`, `${TEST_DIR}/second.test.md`] });

    expect(outcome.interrupted).toBe(true);
    expect(outcome.skipped).toEqual([
      { file: `${TEST_DIR}/first.test.md` }, { file: `${TEST_DIR}/second.test.md` },
    ]);
    expect(uiExecutor).not.toHaveBeenCalled();
    expect(recordingStorage.reads).toEqual([]);
  });

  it('keeps list mode atomic for an already aborted signal and exposes empty skipped work', async () => {
    const controller = new AbortController();
    controller.abort();
    const { deps } = createScenario({ signal: controller.signal });

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, files: [`${TEST_DIR}/a.test.md`, `${TEST_DIR}/b.test.md`], list: true });

    expect(outcome.interrupted).toBe(false);
    expect(outcome.skipped).toEqual([]);
    expect(outcome.listed).toEqual([{ file: `${TEST_DIR}/a.test.md` }, { file: `${TEST_DIR}/b.test.md` }]);
  });

  it('retains an in-flight terminal result and skips only the remaining suffix without later browser or storage work', async () => {
    const controller = new AbortController();
    let releaseLaunch: ((session: BrowserSession) => void) | undefined;
    let started: (() => void) | undefined;
    const firstLaunchStarted = new Promise<void>((resolve) => { started = resolve; });
    const uiExecutor = vi.fn<RunDeps['uiExecutor']>(() => ({
      ...createFakeUiExecutor(() => createFakeBrowserSession(new Map())),
      launch: () => new Promise<BrowserSession>((resolve) => { releaseLaunch = resolve; started?.(); }),
    }));
    const { deps, recordingStorage } = createScenario({ signal: controller.signal, uiExecutor });
    const first = await writePrompt(recordingStorage.storage, 'first.test.md');
    const second = await writePrompt(recordingStorage.storage, 'second.test.md');
    // SPEC-14: a Target session launches only when its first step is reached.
    const steps: TestStep[] = [{ id: 'open-dashboard', kind: 'action', action: 'navigate', url: '/dashboard' }];
    await seedFreshArtifacts(recordingStorage.storage, first, steps);
    await seedFreshArtifacts(recordingStorage.storage, second, steps);
    recordingStorage.reads.splice(0);

    const running = run(deps, { ...DEFAULT_OPTIONS, files: [first, second] });
    await firstLaunchStarted;
    controller.abort();
    releaseLaunch?.(createFakeBrowserSession(new Map()));

    await expect(running).resolves.toMatchObject({
      interrupted: true,
      results: [expect.objectContaining({ result: expect.objectContaining({ id: first, status: 'error' }) })],
      skipped: [{ file: second }],
    });
    expect(uiExecutor).toHaveBeenCalledOnce();
    expect(recordingStorage.reads).not.toContain(second);
  });

  it.each(['normal return', 'discovery rejection'] as const)('disposes the interruption tracker from run finally after %s', async (mode) => {
    const dispose = vi.spyOn(BatchInterruptionTracker.prototype, 'dispose');
    const controller = new AbortController();
    const { deps } = createScenario({
      signal: controller.signal,
      discoverTestFiles: mode === 'normal return'
        ? vi.fn(async () => [])
        : vi.fn(async () => { throw new Error('discovery failed'); }),
    });

    if (mode === 'normal return') {
      await expect(run(deps, DEFAULT_OPTIONS)).resolves.toBeDefined();
    } else {
      await expect(run(deps, DEFAULT_OPTIONS)).rejects.toThrow('discovery failed');
    }
    expect(dispose).toHaveBeenCalledOnce();
    dispose.mockRestore();
  });
});

describe('run AI lifecycle accounting', () => {
  it('does not emit or count executeAgentic when request construction fails after deadline composition', async () => {
    const executor = createFakeAiExecutor();
    const { deps, events, recordingStorage } = createScenario({ resolveAiExecutor: async () => executor });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    requestConstructionFailure.enabled = true;
    try {
      const outcome = await run(deps, DEFAULT_OPTIONS);

      expect(outcome.results[0]?.result).toMatchObject({ status: 'error', aiCalls: 0 });
      expect(events.emitted().filter(({ type }) => type === 'ai-call' || type === 'ai-result')).toEqual([]);
      expect(executor.agenticRequests).toHaveLength(0);
    } finally {
      requestConstructionFailure.enabled = false;
    }
  });

  it('does not emit or count element reconfirmation when request construction fails after deadline composition', async () => {
    const executor = createFakeAiExecutor();
    const session = createFakeBrowserSession(
      liveEntries([SUBMIT], DIFFERENT_FINGERPRINT),
      { snapshot: pathBSnapshot() },
    );
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
      elementGrounding(['click-submit'], {}, FINGERPRINT, { 'click-submit': computeIntentDigest({ stepKind: 'action', operation: 'click', intent: SUBMIT_INTENT }) }),
    );

    requestConstructionFailure.enabled = true;
    try {
      const outcome = await run(deps, DEFAULT_OPTIONS);

      expect(outcome.results[0]?.result).toMatchObject({ status: 'error', aiCalls: 0 });
      expect(events.emitted().filter(({ type }) => type === 'ai-call' || type === 'ai-result')).toEqual([]);
      expect(executor.structuredRequests).toHaveLength(0);
    } finally {
      requestConstructionFailure.enabled = false;
    }
  });

  it('emits one complete 1/1 lifecycle pair for executeAgentic and reports the admitted dispatch', async () => {
    const fixed = createFixedClock(new Date('2026-08-09T00:00:00.000Z'), 0);
    const monotonicMs = vi.fn<() => number>()
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(200.4)
      .mockReturnValueOnce(200.4)
      .mockReturnValueOnce(208)
      .mockReturnValueOnce(250);
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, events, recordingStorage } = createScenario({
      clock: { ...fixed, monotonicMs },
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({
      status: 'passed',
      durationMs: 150,
      aiCalls: 1,
    });
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'recorded-ai', testPath)]);
    expect(aiResults(events)).toEqual([{
      type: 'ai-result',
      callId: 'ai-1',
      durationMs: 8,
      outcome: 'ok',
    }]);
    expect(events.emitted().filter(({ type }) => type === 'ai-call' || type === 'ai-result')).toEqual([
      expectedAiCall('ai-1', 'recorded-ai', testPath),
      { type: 'ai-result', callId: 'ai-1', durationMs: 8, outcome: 'ok' },
    ]);
    expect(monotonicMs).toHaveBeenCalledTimes(6);
  });

  it('emits an error result for execute rejection, clamps a negative delta, and still counts the dispatch', async () => {
    const fixed = createFixedClock(new Date('2026-08-09T00:00:00.000Z'), 0);
    let dispatched = false;
    let afterDispatchCalls = 0;
    const monotonicMs = vi.fn<() => number>(() => {
      if (monotonicMs.mock.calls.length === 1) return 500;
      if (!dispatched) return 50.7;
      afterDispatchCalls += 1;
      return afterDispatchCalls === 1 ? 49.2 : 600;
    });
    const executor = createFakeAiExecutor({
      execute: () => {
        dispatched = true;
        throw new Error('confirmation provider rejected');
      },
    });
    const session = createFakeBrowserSession(
      liveEntries([SUBMIT], DIFFERENT_FINGERPRINT),
      { snapshot: pathBSnapshot() },
    );
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      clock: { ...fixed, monotonicMs },
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
      elementGrounding(['click-submit']),
    );

    // The clock's reading never advances on sleep, so the mismatched stored entry
    // is verified once rather than re-verified until a step deadline.
    const outcome = await run(withSingleAssertionObservation(deps), DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      durationMs: 100,
      aiCalls: 1,
    });
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'click-submit', testPath)]);
    expect(aiResults(events)).toEqual([{
      type: 'ai-result',
      callId: 'ai-1',
      durationMs: 0,
      outcome: 'error',
    }]);
    expect(executor.structuredRequests).toHaveLength(1);
    expect(monotonicMs.mock.calls.length).toBeGreaterThan(4);
  });
});

describe('run agentic fallback pipeline', () => {
  it('TEST-B6 polls a verification-only trace without calling AI', async () => {
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
    const session = createFakeBrowserSession(liveEntries([SUBMIT]), { assertOutcomes: [
      { passed: false, message: 'Not yet.' }, { passed: true },
    ] });
    const base = createScenario({ clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()], aiGrounding(coveredTrace([], [
      { type: 'assert', check: 'element-visible', element: SUBMIT },
    ])));
    const outcome = await run(base.deps, { ...DEFAULT_OPTIONS, resolve: false });
    expect(outcome.results[0]?.result).toMatchObject({ status: 'passed' });
    expect(base.events.emitted()).toContainEqual({ type: 'step-result', stepId: 'recorded-ai', via: 'trace-replay' });
    expect(base.resolveAiExecutor).not.toHaveBeenCalled();
    expect(session.operations().filter((operation) => operation.type === 'evaluate-assert')).toHaveLength(2);
    expect(session.operations().filter((operation) => operation.type === 'resolve-grounded')).toHaveLength(1);
    expect(clock.sleepCalls).toEqual([100]);
  });

  it.each([300, 0])('TEST-B7 samples the verification deadline at %i ms before reporting unresolved', async (resolveTimeoutMs) => {
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
    const observations: number[] = [];
    const session = createFakeBrowserSession(new Map(), {
      assertOutcome: { passed: false, message: 'Still absent.' },
      onEvaluateAssert: () => observations.push(clock.monotonicMs()),
    });
    const base = createScenario({ clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const deps = { ...base.deps, config: { ...base.deps.config, targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs } } } };
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()], aiGrounding(coveredTrace([], [passingText('Dashboard')])));
    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'grounding-unresolved', exitCode: 4 });
    expect(observations).toHaveLength(resolveTimeoutMs === 0 ? 1 : 4);
    expect(observations.at(-1)).toBe(resolveTimeoutMs);
    expect(clock.sleepCalls.reduce((sum, value) => sum + value, 0)).toBe(resolveTimeoutMs);
    expect(base.resolveAiExecutor).not.toHaveBeenCalled();
  });

  it('TEST-B7 falls through to agentic execution after the verification deadline with resolve enabled', async () => {
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
    const session = createFakeBrowserSession(new Map(), { assertOutcome: { passed: false, message: 'Still absent.' } });
    const executor = createFakeAiExecutor({ async executeAgentic() { return { outcome: 'failure' }; } });
    const base = createScenario({ clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)), resolveAiExecutor: async () => executor });
    const deps = { ...base.deps, config: { ...base.deps.config, targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: 300 } } } };
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()], aiGrounding(coveredTrace([], [passingText('Dashboard')])));
    await run(deps, DEFAULT_OPTIONS);
    expect(executor.agenticRequests).toHaveLength(1);
    expect(session.operations().filter((operation) => operation.type === 'evaluate-assert')).toHaveLength(4);
    expect(clock.sleepCalls.reduce((sum, ms) => sum + ms, 0)).toBe(300);
  });

  it('TEST-B8 polls an events assertion and continues with recorded actions', async () => {
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
    const session = createFakeBrowserSession(new Map(), { assertOutcomes: [
      { passed: false, message: 'Not yet.' }, { passed: true }, { passed: true },
    ] });
    const base = createScenario({ clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()], aiGrounding(coveredTrace(
      [passingText('Ready'), { type: 'navigate', url: '/dashboard' }], [passingText('Dashboard')],
    )));
    const outcome = await run(base.deps, { ...DEFAULT_OPTIONS, resolve: false });
    expect(outcome.results[0]?.result).toMatchObject({ status: 'passed' });
    expect(base.events.emitted()).toContainEqual({ type: 'step-result', stepId: 'recorded-ai', via: 'trace-replay' });
    expect(session.operations().map((operation) => operation.type)).toEqual([
      'evaluate-assert', 'evaluate-assert', 'perform', 'evaluate-assert',
    ]);
    expect(base.resolveAiExecutor).not.toHaveBeenCalled();
  });
  it('records one cold-start AI call, persists its unresolved trace, then replays it without an AI call or write', async () => {
    const firstSession = createFakeBrowserSession(new Map());
    const secondSession = createFakeBrowserSession(new Map());
    const sessions = [firstSession, secondSession];
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'navigate', url: '/dashboard' });
        await request.controller.evaluateAssert(passingText('Dashboard'), 'dashboard-reached');
        return { outcome: 'success' };
      },
    });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => sessions.shift()!)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);
    recordingStorage.writes.length = 0;

    const coldStart = await run(deps, DEFAULT_OPTIONS);

    const expectedTrace = coveredTrace(
      [{ type: 'navigate', url: '/dashboard' }],
      [passingText('Dashboard')],
    );
    expect(coldStart.results[0]?.result).toMatchObject({ status: 'passed' });
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'recorded-ai')]);
    expect(resolveAiExecutor).toHaveBeenCalledTimes(1);
    expect(executor.agenticRequests).toHaveLength(1);
    expect(executor.agenticRequests[0]).toMatchObject({
      allowedSecretRefs: [],
      allowedRunRefs: [],
    });
    expect(executor.agenticRequests[0]).not.toHaveProperty('priorTrace');
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual({
      'recorded-ai': { kind: 'ai', trace: expectedTrace },
    });
    expect(events.emitted().filter((event) => event.type === 'step-result')).toEqual([
      { type: 'step-result', stepId: 'recorded-ai', via: 'ai-resolve' },
    ]);

    const callsBeforeReplay = aiCalls(events).length;
    const writesBeforeReplay = recordingStorage.writes.length;
    const groundingBeforeReplay = await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`);
    const replay = await run(deps, DEFAULT_OPTIONS);

    expect(replay.results[0]?.result).toMatchObject({ status: 'passed' });
    expect(aiCalls(events).slice(callsBeforeReplay)).toEqual([]);
    expect(executor.agenticRequests).toHaveLength(1);
    expect(resolveAiExecutor).toHaveBeenCalledTimes(1);
    expect(recordingStorage.writes.slice(writesBeforeReplay)).toEqual([]);
    expect(await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`)).toBe(groundingBeforeReplay);
    expect(secondSession.operations()).toEqual([
      { type: 'perform', action: { type: 'navigate', url: '/dashboard' } },
      { type: 'evaluate-assert', check: { check: 'text-visible', text: 'Dashboard' } },
    ]);
    expect(events.emitted().filter((event) => event.type === 'step-result').at(-1)).toEqual({
      type: 'step-result',
      stepId: 'recorded-ai',
      via: 'trace-replay',
    });
  });

  it('replays TraceFill run references with each run\'s freshly captured value without mutating grounding', async () => {
    const firstSession = createFakeBrowserSession(liveEntries([EMAIL]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: 'TOKEN-A', value: 'unused' }]]),
    });
    const secondSession = createFakeBrowserSession(liveEntries([EMAIL]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: 'TOKEN-B', value: 'unused' }]]),
    });
    const sessions = [firstSession, secondSession];
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => sessions.shift()!)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
        aiStep(),
      ],
      {
        ...elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }),
        ...aiGrounding(coveredTrace(
          [{ type: 'fill', element: EMAIL, value: 'token: {{run.token}}' }],
          [passingText('Dashboard')],
        )),
      },
    );

    const firstRun = await run(deps, DEFAULT_OPTIONS);
    const writesBeforeSecondRun = recordingStorage.writes.length;
    const groundingBeforeSecondRun = await recordingStorage.storage.readText(
      `${TEST_DIR}/login.ambercast.grounding.json`,
    );
    const secondRun = await run(deps, DEFAULT_OPTIONS);

    expect(firstRun.results[0]?.result.status).toBe('passed');
    expect(secondRun.results[0]?.result.status).toBe('passed');
    expect(firstSession.operations()).toContainEqual({
      type: 'perform',
      action: { type: 'fill', target: boundTarget(EMAIL, FINGERPRINT), value: 'token: TOKEN-A' },
    });
    expect(secondSession.operations()).toContainEqual({
      type: 'perform',
      action: { type: 'fill', target: boundTarget(EMAIL, FINGERPRINT), value: 'token: TOKEN-B' },
    });
    expect(recordingStorage.writes.slice(writesBeforeSecondRun)).toEqual([]);
    expect(await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`)).toBe(
      groundingBeforeSecondRun,
    );
  });

  it('issue 167 aborts a rejected replayed fill-secret without AI retry or persisted diagnostics', async () => {
    const secretRef = '{{secrets.ISSUE_167_REPLAY_ABORT}}';
    const secretValue = 'ISSUE_167_REPLAY_ABORT_VALUE';
    const browserDiagnostic = 'ISSUE_167_BROWSER_DIAGNOSTIC_SENTINEL';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onFillSecret() {
        throw new Error(browserDiagnostic);
      },
    });
    const executeAgentic = vi.fn(async (request: AiAgenticRequest) => {
      await request.controller.evaluateAssert(passingText('Fallback must not run'));
      return { outcome: 'success' as const };
    });
    const executor = createFakeAiExecutor({ executeAgentic });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(coveredTrace(
        [
          { type: 'fill-secret', element: PASSWORD, secretRef },
          { type: 'navigate', url: '/must-not-run' },
        ],
        [passingText('Cached dashboard')],
      )),
    );
    const planPath = `${TEST_DIR}/login.ambercast.plan.json`;
    const groundingPath = `${TEST_DIR}/login.ambercast.grounding.json`;
    const planBefore = await recordingStorage.storage.readText(planPath);
    const groundingBefore = await recordingStorage.storage.readText(groundingPath);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const report = buildRunReport({
      startedAt: '2026-08-20T00:00:00Z',
      durationMs: 0,
      options: { allowEmpty: false, list: false },
      outcome,
    });
    const planAfter = await recordingStorage.storage.readText(planPath);
    const groundingAfter = await recordingStorage.storage.readText(groundingPath);

    expect(outcome.results[0]?.error).toMatchObject({ kind: 'case-aborted', exitCode: 3, details: {
      reason: 'secret-fill-incomplete', stepId: 'recorded-ai',
    } });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      explanation: 'The replayed secret fill did not complete.',
      steps: [{ id: 'recorded-ai', status: 'error', kind: 'environment' }],
    });
    expect(report.exitCode).toBe(3);
    expect(report.envelope.errors).toEqual([{
      scope: 'case', kind: 'environment', code: 'CASE_ABORTED',
      caseId: outcome.results[0]!.result.id,
      message: 'The replayed secret fill did not complete.',
      details: { reason: 'secret-fill-incomplete', stepId: 'recorded-ai' },
    }]);
    assertDiagnosable(report.envelope);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(executeAgentic).not.toHaveBeenCalled();
    expect(executor.agenticRequests).toEqual([]);
    expect(aiCalls(events)).toEqual([]);
    expect(events.emitted()).toEqual([{ type: 'step-start', stepId: 'recorded-ai' }]);
    expect(session.operations().filter((operation) => operation.type === 'fill-secret')).toEqual([
      {
        type: 'fill-secret',
        target: boundTarget(PASSWORD, FINGERPRINT),
        value: secretValue,
        policy: baseUrlSecretPolicy(secretRef, TARGETS.web),
      },
    ]);
    expect(session.operations().filter((operation) => (
      operation.type === 'perform' && operation.action.type === 'navigate'
    ))).toEqual([]);
    expect(recordingStorage.writes).toEqual([]);
    expect(planAfter).toBe(planBefore);
    expect(groundingAfter).toBe(groundingBefore);

    const retainedSurfaces = JSON.stringify({
      result: outcome.results[0]?.result,
      error: outcome.results[0]?.error,
      events: events.emitted(),
      report,
      persisted: { plan: planAfter, grounding: groundingAfter, writes: recordingStorage.writes },
    });
    expect(retainedSurfaces).not.toContain(secretValue);
    expect(retainedSurfaces).not.toContain(browserDiagnostic);
  });

  it('issue 167 preserves a classified replayed fill-secret rejection without AI fallback', async () => {
    const secretRef = '{{secrets.ISSUE_167_CLASSIFIED}}';
    const secretValue = 'ISSUE_167_CLASSIFIED_VALUE';
    const message = 'The current page origin is not allowed to receive this secret.';
    const details = {
      secretRef,
      allowedOrigins: ['https://example.test'],
      source: 'target-base-url' as const,
    };
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onFillSecret() {
        throw new IntegrityViolationError(message, details);
      },
    });
    const executeAgentic = vi.fn(async () => ({ outcome: 'success' as const }));
    const executor = createFakeAiExecutor({ executeAgentic });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(coveredTrace(
        [{ type: 'fill-secret', element: PASSWORD, secretRef }],
        [passingText('Cached dashboard')],
      )),
    );
    const groundingBefore = await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const report = buildRunReport({
      startedAt: '2026-08-20T00:00:00Z',
      durationMs: 0,
      options: { allowEmpty: false, list: false },
      outcome,
    });
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error).toMatchObject({
      kind: 'integrity-violation',
      exitCode: 4,
      message,
      details,
    });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      explanation: message,
      steps: [{ id: 'recorded-ai', status: 'error', kind: 'environment' }],
    });
    expect(report.envelope.errors).toEqual([
      expect.objectContaining({ kind: 'usage', code: 'INTEGRITY_VIOLATION', message }),
    ]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(executeAgentic).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
    expect(recordingStorage.writes).toEqual([]);
    expect(await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`)).toBe(groundingBefore);
    expect(JSON.stringify({ outcome, report, events: events.emitted() })).not.toContain(secretValue);
  });

  it('issue 167 preserves the exact post-materialization SecretUnresolvedError without AI fallback', async () => {
    const secretRef = '{{secrets.ISSUE_167_POST_MATERIALIZATION_UNRESOLVED}}';
    const secretValue = 'ISSUE_167_POST_MATERIALIZATION_UNRESOLVED_VALUE';
    const message = 'The referenced secret became unavailable at browser invocation.';
    const details = { secretRef };
    const classifiedError = new SecretUnresolvedError(message, details);
    let errorAtCaseRedactionBoundary: unknown;
    let constructorReads = 0;
    Object.defineProperty(classifiedError, 'constructor', {
      configurable: true,
      get() {
        constructorReads += 1;
        errorAtCaseRedactionBoundary = classifiedError;
        return SecretUnresolvedError;
      },
    });
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onFillSecret() {
        throw classifiedError;
      },
    });
    const executeAgentic = vi.fn(async () => ({ outcome: 'success' as const }));
    const executor = createFakeAiExecutor({ executeAgentic });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(coveredTrace(
        [
          { type: 'fill-secret', element: PASSWORD, secretRef },
          { type: 'navigate', url: '/must-not-run-after-classified-error' },
        ],
        [passingText('Cached dashboard')],
      )),
    );
    const planPath = `${TEST_DIR}/login.ambercast.plan.json`;
    const groundingPath = `${TEST_DIR}/login.ambercast.grounding.json`;
    const planBefore = await recordingStorage.storage.readText(planPath);
    const groundingBefore = await recordingStorage.storage.readText(groundingPath);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const report = buildRunReport({
      startedAt: '2026-08-20T00:00:00Z',
      durationMs: 0,
      options: { allowEmpty: false, list: false },
      outcome,
    });
    const planAfter = await recordingStorage.storage.readText(planPath);
    const groundingAfter = await recordingStorage.storage.readText(groundingPath);
    const error = outcome.results[0]?.error;

    // Replay preserves identity up to the mandatory case-output redaction, which
    // then reconstructs classified errors so retained diagnostics cannot leak.
    expect(errorAtCaseRedactionBoundary).toBe(classifiedError);
    expect(constructorReads).toBeGreaterThan(0);
    expect(error).not.toBe(classifiedError);
    expect(error).toBeInstanceOf(SecretUnresolvedError);
    expect(error).toMatchObject({
      kind: 'secret-unresolved',
      exitCode: 2,
      message,
      details,
    });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      explanation: message,
      steps: [{ id: 'recorded-ai', status: 'error', kind: 'environment' }],
    });
    expect(report.exitCode).toBe(2);
    expect(report.envelope.errors).toEqual([
      expect.objectContaining({ kind: 'usage', code: 'SECRET_UNRESOLVED', message }),
    ]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(executeAgentic).not.toHaveBeenCalled();
    expect(executor.agenticRequests).toEqual([]);
    expect(aiCalls(events)).toEqual([]);
    expect(events.emitted()).toEqual([{ type: 'step-start', stepId: 'recorded-ai' }]);
    expect(session.operations().filter((operation) => operation.type === 'fill-secret')).toEqual([
      {
        type: 'fill-secret',
        target: boundTarget(PASSWORD, FINGERPRINT),
        value: secretValue,
        policy: baseUrlSecretPolicy(secretRef, TARGETS.web),
      },
    ]);
    expect(session.operations().filter((operation) => (
      operation.type === 'perform' && operation.action.type === 'navigate'
    ))).toEqual([]);
    expect(recordingStorage.writes).toEqual([]);
    expect(planAfter).toBe(planBefore);
    expect(groundingAfter).toBe(groundingBefore);

    const retainedSurfaces = JSON.stringify({
      outcome,
      report,
      events: events.emitted(),
      persisted: { plan: planAfter, grounding: groundingAfter, writes: recordingStorage.writes },
    });
    expect(retainedSurfaces).not.toContain(secretValue);
  });

  it('issue 167 keeps fallback for an ordinary trace rejection after a successful fill-secret', async () => {
    const secretRef = '{{secrets.ISSUE_167_LATER_FALLBACK}}';
    const secretValue = 'ISSUE_167_LATER_FALLBACK_VALUE';
    const priorTrace = coveredTrace(
      [
        { type: 'fill-secret', element: PASSWORD, secretRef },
        { type: 'navigate', url: '/cached-route' },
      ],
      [passingText('Cached dashboard')],
    );
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onPerform(action) {
        if (action.type === 'navigate' && action.url === '/cached-route') {
          throw new Error('The ordinary cached navigation failed.');
        }
      },
    });
    const executeAgentic = vi.fn(async (request: InstructionCoveredAiAgenticRequest) => {
      await request.controller.evaluateAssert(passingText('Recovered dashboard'), 'dashboard-reached');
      return { outcome: 'success' as const };
    });
    const executor = createFakeAiExecutor({ executeAgentic });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(priorTrace),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({ status: 'passed', aiCalls: 1 });
    expect(resolveAiExecutor).toHaveBeenCalledTimes(1);
    expect(executeAgentic).toHaveBeenCalledTimes(1);
    expect(executor.agenticRequests).toHaveLength(1);
    expect(executor.agenticRequests[0]).not.toHaveProperty('priorTrace');
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'recorded-ai')]);
    expect(session.operations().filter((operation) => operation.type === 'fill-secret')).toHaveLength(1);
    expect(session.operations()).toContainEqual({
      type: 'perform',
      action: { type: 'navigate', url: '/cached-route' },
    });
    expect(session.operations().filter((operation) => operation.type === 'evaluate-assert')).toEqual([
      {
        type: 'evaluate-assert',
        check: { check: 'text-visible', text: 'Recovered dashboard' },
      },
    ]);
  });

  it('issue 167 keeps fallback for a fill-secret target miss before browser invocation', async () => {
    const secretRef = '{{secrets.ISSUE_167_BIND_MISS}}';
    const secretValue = 'ISSUE_167_BIND_MISS_VALUE';
    const priorTrace = coveredTrace(
      [{ type: 'fill-secret', element: PASSWORD, secretRef }],
      [passingText('Cached dashboard')],
    );
    const session = createFakeBrowserSession(new Map());
    const fillSecret = vi.spyOn(session, 'fillSecret');
    const executeAgentic = vi.fn(async (request: InstructionCoveredAiAgenticRequest) => {
      await request.controller.evaluateAssert(passingText('Recovered after bind miss'), 'dashboard-reached');
      return { outcome: 'success' as const };
    });
    const executor = createFakeAiExecutor({ executeAgentic });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(priorTrace),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(fillSecret).not.toHaveBeenCalled();
    expect(resolveAiExecutor).toHaveBeenCalledTimes(1);
    expect(executeAgentic).toHaveBeenCalledTimes(1);
    expect(executor.agenticRequests[0]).not.toHaveProperty('priorTrace');
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'recorded-ai')]);
    expect(session.operations()).toContainEqual({
      type: 'resolve-grounded',
      target: PASSWORD,
      query: expect.objectContaining({ mode: 'compute' }),
    });
    expect(session.operations().filter((operation) => operation.type === 'fill-secret')).toEqual([]);
  });

  it('issue 167 leaves a fresh-agentic fill-secret rejection at the controller boundary', async () => {
    const secretRef = '{{secrets.ISSUE_167_FRESH_AGENTIC}}';
    const secretValue = 'ISSUE_167_FRESH_AGENTIC_VALUE';
    const browserMessage = `Fresh agentic browser rejected ${secretValue}.`;
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onFillSecret() {
        throw new Error(browserMessage);
      },
    });
    let controllerRejection: unknown;
    const executeAgentic = vi.fn(async (request: AiAgenticRequest) => {
      try {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
      } catch (error) {
        controllerRejection = error;
        return { outcome: 'failure' as const };
      }
      throw new Error('The fresh-agentic browser rejection was not delivered to the executor.');
    });
    const executor = createFakeAiExecutor({ executeAgentic });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
    );
    const groundingBefore = await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(controllerRejection).toBeInstanceOf(Error);
    expect((controllerRejection as Error).message).toBe(`Fresh agentic browser rejected ${secretRef}.`);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'agentic-step-failed' });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      explanation: 'The AI-directed interaction did not complete successfully.',
      steps: [{ id: 'recorded-ai', status: 'error', kind: 'environment' }],
    });
    expect(resolveAiExecutor).toHaveBeenCalledTimes(1);
    expect(executeAgentic).toHaveBeenCalledTimes(1);
    expect(executor.agenticRequests).toHaveLength(1);
    expect(executor.agenticRequests[0]).not.toHaveProperty('priorTrace');
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'recorded-ai')]);
    expect(recordingStorage.writes).toEqual([]);
    expect(await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`)).toBe(groundingBefore);
    expect(JSON.stringify({ outcome, events: events.emitted() })).not.toContain(secretValue);
    expect(JSON.stringify({ outcome, events: events.emitted() })).not.toContain(browserMessage);
  });

  it('rejects a cross-origin fresh agentic navigate before it reaches the browser', async () => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'navigate', url: 'https://evil.test/phish' });
        await request.controller.evaluateAssert(passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(session.operations()).toEqual([]);
  });

  it('uses exactly one agentic fallback for a covered behavioral trace miss without provider recovery context', async () => {
    const priorTrace = coveredTrace(
      [{ type: 'navigate', url: '/cached-route' }],
      [passingText('Cached dashboard')],
    );
    const session = createFakeBrowserSession(liveEntries([SUBMIT]), { assertOutcomes: [
      { passed: false, message: 'The cached dashboard is absent.' },
      { passed: true, message: 'The refreshed dashboard is visible.' },
    ] });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'press', element: SUBMIT, key: 'Enter' });
        await request.controller.evaluateAssert(passingText('Refreshed dashboard'), 'dashboard-reached');
        return { outcome: 'success' };
      },
    });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()], aiGrounding(priorTrace));

    const outcome = await run(withSingleAssertionObservation(deps), DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({ status: 'passed' });
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'recorded-ai')]);
    expect(executor.agenticRequests).toHaveLength(1);
    expect(executor.agenticRequests[0]).not.toHaveProperty('priorTrace');
    expect(session.operations()).toEqual([
      { type: 'perform', action: { type: 'navigate', url: '/cached-route' } },
      { type: 'evaluate-assert', check: { check: 'text-visible', text: 'Cached dashboard' } },
      expect.objectContaining({
        type: 'resolve-grounded',
        target: SUBMIT,
        query: expect.objectContaining({ mode: 'compute' }),
      }),
      { type: 'perform', action: { type: 'press', target: boundTarget(SUBMIT, FINGERPRINT), key: 'Enter' } },
      { type: 'evaluate-assert', check: { check: 'text-visible', text: 'Refreshed dashboard' } },
    ]);
    expect(events.emitted().filter((event) => event.type === 'step-result')).toEqual([
      { type: 'step-result', stepId: 'recorded-ai', via: 'ai-resolve' },
    ]);
  });

  it.each([
    ['a rejected cached action', (session: ReturnType<typeof createFakeBrowserSession>) => {
      let calls = 0;
      vi.spyOn(session, 'perform').mockImplementation(async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('cached target detached');
        }
      });
    }],
    ['a false cached assertion', () => undefined],
    ['a non-integrity cached assertion rejection', (session: ReturnType<typeof createFakeBrowserSession>) => {
      vi.spyOn(session, 'evaluateAssert').mockRejectedValueOnce(new Error('browser evaluation failed'));
    }],
  ] as const)('treats %s as a behavioral path-C miss rather than an integrity failure', async (_description, arrange) => {
    const priorTrace = coveredTrace([{ type: 'navigate', url: '/cached' }], [passingText('Cached')]);
    const session = createFakeBrowserSession(new Map(), { assertOutcomes: [
      { passed: false, message: 'Cached assertion failed.' },
      { passed: true },
    ] });
    arrange(session);
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.evaluateAssert(passingText('Recovered'), 'dashboard-reached');
        return { outcome: 'success' };
      },
    });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()], aiGrounding(priorTrace));

    const outcome = await run(withSingleAssertionObservation(deps), DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'recorded-ai')]);
    expect(executor.agenticRequests[0]).not.toHaveProperty('priorTrace');
  });

  it('continues from a replay compute-bind miss into fresh agentic execution through the same bind primitive', async () => {
    const priorTrace = coveredTrace([{ type: 'click', element: SUBMIT }], [passingText('Cached dashboard')]);
    const session = createFakeBrowserSession(liveEntries([SUBMIT]));
    const originalResolveGrounded = session.resolveGrounded.bind(session);
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded')
      .mockResolvedValueOnce({ kind: 'miss', reason: 'element-not-found' })
      .mockImplementation(originalResolveGrounded);
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'click', element: SUBMIT });
        await request.controller.evaluateAssert(passingText('Refreshed dashboard'), 'dashboard-reached');
        return { outcome: 'success' };
      },
    });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()], aiGrounding(priorTrace));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(executor.agenticRequests).toHaveLength(1);
    expect(executor.agenticRequests[0]).not.toHaveProperty('priorTrace');
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'recorded-ai')]);
    expect(resolveGrounded).toHaveBeenCalledTimes(2);
    expect(resolveGrounded.mock.calls.map(([, query]) => (query as unknown as { readonly mode: string }).mode)).toEqual([
      'compute',
      'compute',
    ]);
    expect(session.operations().filter((operation) => operation.type === 'perform')).toHaveLength(1);
  });

  // SPEC-2 covers MCP and pipeline origins here because the usecase wrap treats their rejections alike (TEST-6a).
  it.each([
    ['an action', 'ambercast_perform', async (request: AiAgenticRequest) => {
      await request.controller.perform({ type: 'click', element: SUBMIT });
    }],
    ['a target-scoped assertion', 'ambercast_evaluate_assert', async (request: AiAgenticRequest) => {
      await request.controller.evaluateAssert({
        type: 'assert',
        check: 'text-equals',
        element: SUBMIT,
        text: 'Dashboard',
      });
    }],
  ] as const)('reports a fresh agentic compute-bind miss for %s as a target rejection', async (_description, tool, script) => {
    // Count rejections caught across the fake executor boundary; the pipeline increments independently before throwing each one.
    let observedRejections = 0;
    const session = createFakeBrowserSession(liveEntries([SUBMIT]));
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded').mockResolvedValue({
      kind: 'miss',
      reason: 'element-not-found',
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        try {
          await script(request);
        } catch (error) {
          if (error instanceof AgenticTargetRejection) observedRejections += 1;
          throw error;
        }
        return { outcome: 'success' };
      },
    });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toMatchObject({ kind: 'agentic-step-failed', exitCode: 3, details: {
      stepId: 'recorded-ai', targetRejections: observedRejections,
    } });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      explanation: `The AI-directed interaction was rejected by a browser target it could not resolve (${tool}: element-not-found).`,
      steps: [{ id: 'recorded-ai', status: 'error', kind: 'environment' }],
    });
    expect(outcome.results[0]?.result.explanation).not.toBe(
      'The supplied locator has no matching element in the current accessibility evidence.',
    );
    expect(executor.agenticRequests).toHaveLength(1);
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'recorded-ai')]);
    expect(resolveGrounded).toHaveBeenCalledWith(SUBMIT, expect.objectContaining({ mode: 'compute' }));
    expect(session.operations().filter((operation) => operation.type === 'perform' || operation.type === 'evaluate-assert')).toEqual([]);
    expect(observedRejections).toBeGreaterThan(0);
    const report = buildRunReport({
      startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome,
    });
    expect(report.exitCode).toBe(3);
    expect(report.envelope.errors).toEqual([expect.objectContaining({
      scope: 'case', kind: 'environment', code: 'AGENTIC_STEP_FAILED',
      caseId: outcome.results[0]!.result.id,
      message: outcome.results[0]!.result.explanation,
      details: expect.objectContaining({ stepId: 'recorded-ai', targetRejections: observedRejections }),
    })]);
    assertDiagnosable(report.envelope);
  });

  // SPEC-2 covers MCP and pipeline origins here because the usecase wrap does not distinguish them (TEST-6a).
  it('TEST-2 reports the pipeline rejection count when the browser target budget is exhausted', async () => {
    let observedRejections = 0;
    const session = createFakeBrowserSession(liveEntries([SUBMIT]));
    vi.spyOn(session, 'resolveGrounded').mockResolvedValue({ kind: 'miss', reason: 'element-not-found' });
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await request.controller.perform({ type: 'click', element: SUBMIT });
        } catch (error) {
          if (!(error instanceof AgenticTargetRejection)) throw error;
          observedRejections += 1;
          if (attempt === 3) throw new AgenticTargetRejection(error.tool, error.reason, true);
        }
      }
      throw new Error('The fixture expected four browser target rejections.');
    } });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const report = buildRunReport({
      startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome,
    });

    // The shipped executor serializes tool calls; concurrent MCP latch accounting is outside this test's contract.
    expect(observedRejections).toBeGreaterThan(3);
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      explanation: 'The AI-directed interaction exhausted its browser target budget: ambercast_perform was rejected (element-not-found) after 3 recoverable rejections.',
    });
    expect(report.exitCode).toBe(3);
    expect(report.envelope.errors).toEqual([expect.objectContaining({
      scope: 'case', kind: 'environment', code: 'AGENTIC_STEP_FAILED',
      caseId: outcome.results[0]!.result.id,
      message: outcome.results[0]!.result.explanation,
      details: expect.objectContaining({ stepId: 'recorded-ai', targetRejections: observedRejections }),
    })]);
    assertDiagnosable(report.envelope);
  });

  it('TEST-3 reports an unclassified TypeError from the AI executor as a case crash', async () => {
    const executor = createFakeAiExecutor({ async executeAgentic() { throw new TypeError('provider failed'); } });
    const { deps, events, recordingStorage } = createScenario({ resolveAiExecutor: async () => executor });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const report = buildRunReport({
      startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome,
    });

    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      explanation: 'The browser session could not complete this case and no deterministic fallback is available (TypeError).',
    });
    expect(report.exitCode).toBe(3);
    expect(report.envelope.errors).toEqual([expect.objectContaining({
      scope: 'case', kind: 'environment', code: 'UNEXPECTED_CRASH',
      caseId: outcome.results[0]!.result.id,
      details: { cause: { name: 'TypeError' } },
    })]);
    expect(events.emitted().filter((event) => event.type === 'unclassified-rejection')).toEqual([
      expect.objectContaining({ name: 'TypeError', stepId: 'recorded-ai' }),
    ]);
    assertDiagnosable(report.envelope);
  });

  it.each(['browser Error', 'AI thrown value'] as const)('TEST-3 does not disclose a secret-bearing %s across crash surfaces', async (variant) => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY_CRASH}}';
    const secretValue = 'AMBERCAST_SECRET_DUMMY_CRASH_VALUE';
    const thrown = variant === 'browser Error'
      ? Object.assign(new Error(`Private browser failure ${secretValue}`), { name: secretValue })
      : { name: secretValue, message: `Private provider failure ${secretValue}` };
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onPerform(action) {
        if (variant === 'browser Error' && action.type === 'navigate') throw thrown;
      },
    });
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
      throw thrown;
    } });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const steps: TestStep[] = variant === 'browser Error'
      ? [
        { id: 'fill-crash-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
        { id: 'throw-crash', kind: 'action', action: 'navigate', url: '/dashboard' },
      ]
      : [aiStep('recorded-ai', [secretRef])];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps,
      variant === 'browser Error'
        ? elementGrounding(['fill-crash-secret'], {}, FINGERPRINT, intentDigestsFor(steps))
        : {});

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const report = buildRunReport({
      startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome,
    });
    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'unexpected-crash',
    });
    expect((outcome.results[0]?.error as { cause?: unknown })?.cause).toBe(thrown);
    expect(report.envelope.errors).toEqual([expect.objectContaining({
      scope: 'case', kind: 'environment', code: 'UNEXPECTED_CRASH',
      details: { cause: { name: 'Error' } },
    })]);
    assertDiagnosable(report.envelope);
    const rejection = events.emitted().filter((event) => event.type === 'unclassified-rejection');
    expect(rejection).toEqual([expect.objectContaining({ name: 'Error' })]);
    const artifacts = await collectStorageArtifacts(recordingStorage.storage, [
      deps.layout.runsDirFor(testPath, deps.runId),
      deps.layout.planPathFor(testPath),
      deps.layout.groundingPathFor(testPath),
    ]);
    assertNoSecretDisclosure({ secrets: { crash: secretValue }, report: report.envelope,
      artifacts: [...artifacts, { path: 'events.json', bytes: new TextEncoder().encode(JSON.stringify(events.emitted())) }] });
    assertNoSecretDisclosure({ secrets: { outcome: secretValue }, report: outcome });
  });

  it('stops a cancelled trace replay before resolving an agentic fallback', async () => {
    const abortController = new AbortController();
    const abortReason = new Error('Stop trace replay.');
    const session = createFakeBrowserSession(new Map(), {
      onPerform() {
        abortController.abort(abortReason);
        throw abortReason;
      },
    });
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
      signal: abortController.signal,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep()],
      aiGrounding(coveredTrace([{ type: 'navigate', url: '/cached' }], [passingText('Cached')])),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeUndefined();
    // SPEC-16: cancellation has its own case status while preserving the step error.
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [{ id: 'recorded-ai', status: 'error', kind: 'environment' }],
    });
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
    // SPEC-16: cancellation does not emit an ordinary rejection diagnostic.
    expect(events.emitted()).toEqual([{ type: 'step-start', stepId: 'recorded-ai' }]);
  });

  it('reports a grounding-unresolved error for a behavioral trace fallback in cache-only mode', async () => {
    const session = createFakeBrowserSession(new Map(), {
      assertOutcome: { passed: false, message: 'The cached page changed.' },
    });
    const { deps, events, recordingStorage, resolveAiExecutor } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep()],
      aiGrounding(coveredTrace([], [passingText('Cached dashboard')])),
    );

    const outcome = await run(withSingleAssertionObservation(deps), { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'grounding-unresolved',
      details: { stepId: 'recorded-ai', reason: 'recoverable-miss' },
    });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [{ id: 'recorded-ai', status: 'error', kind: 'environment' }],
    });
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
    expect(session.operations()).toEqual([
      { type: 'evaluate-assert', check: { check: 'text-visible', text: 'Cached dashboard' } },
    ]);
  });
});

describe('run path-B element recovery', () => {
  const clickDigest = computeIntentDigest({ stepKind: 'action', operation: 'click', intent: SUBMIT_INTENT });
  // These cases pin the order of a single stored check followed by recovery; repeated
  // stored checks (and the stable-observation wait they would add) are covered by the
  // stored-entry wait tests, so the step deadline is zero here.
  const withSingleStoredVerify = () => ({ config: { ...createScenario().deps.config, targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: 0 } } } });
  const pathBComponents = () => {
    const result = computeAccessibilityFingerprint(pathBSnapshot().accessibilityTree, SUBMIT, []);
    if (result.kind !== 'ok') throw new Error('The fixture requires unique component evidence.');
    return result.components;
  };
  const storedClick = (fingerprint: Fingerprint = FINGERPRINT) => elementGrounding(['click-submit'], {}, fingerprint, { 'click-submit': clickDigest });
  const foundSubmit = () => ({ data: { proposal: { outcome: 'found' as const, role: 'button', name: 'Submit' } }, raw: '{"proposal":{"outcome":"found","role":"button","name":"Submit"}}' });

  it('keeps a fingerprint hit deterministic and never resolves an AI executor', async () => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT]));
    const { deps, events, recordingStorage, resolveAiExecutor } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
      storedClick(),
    );
    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
    expect(events.emitted().filter((event) => event.type === 'step-result')).toEqual([
      { type: 'step-result', stepId: 'click-submit', via: 'grounding' },
    ]);
  });

  it('aborts a changed candidate through verify mode without writing grounding', async () => {
    const replacementFingerprint: Fingerprint = {
      algorithm: 'a11y-neighborhood-v2',
      hash: 'c'.repeat(64),
    };
    const entries = liveEntries([SUBMIT], DIFFERENT_FINGERPRINT);
    const session = createFakeBrowserSession(entries, { snapshot: pathBSnapshot() });
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const executor = createFakeAiExecutor({
      execute: () => {
        const entry = entries.get(elementRefKey(SUBMIT));
        if (entry === undefined) {
          throw new Error('The Path-B fixture must retain its unique replacement element.');
        }
        entry.currentFingerprint = replacementFingerprint;
        return foundSubmit();
      },
    });
    const { deps, events, recordingStorage } = createScenario({
      ...withSingleStoredVerify(),
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
      storedClick(),
    );
    const groundingBefore = await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toMatchObject({ kind: 'grounding-unresolved', details: { stepId: 'click-submit', reason: 'candidate-changed' } });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [{ id: 'click-submit', status: 'error', kind: 'environment' }],
    });
    expect(outcome.results[0]?.result.explanation).not.toBe(GENERIC_ABORT_EXPLANATION);
    expect(outcome.results[0]?.result.explanation).not.toBe(
      'The supplied locator has no matching element in the current accessibility evidence.',
    );
    expect(executor.structuredRequests).toHaveLength(1);
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'click-submit')]);
    expect(resolveGrounded).toHaveBeenNthCalledWith(1, SUBMIT, {
      mode: 'verify',
      fingerprint: FINGERPRINT,
    });
    expect(resolveGrounded).toHaveBeenNthCalledWith(2, SUBMIT, {
      mode: 'verify',
      fingerprint: pathBFingerprint(),
    });
    expect(recordingStorage.writes).toEqual([]);
    expect(await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`)).toBe(groundingBefore);
    expect(session.operations().filter((operation) => (
      operation.type === 'perform'
      || operation.type === 'evaluate-assert'
      || operation.type === 'capture-value'
    ))).toEqual([]);
    await expect(session.resolveGrounded(SUBMIT, { mode: 'compute', resolvedSecrets: [] })).resolves.toMatchObject({
      kind: 'hit',
      element: { ref: SUBMIT, fingerprint: replacementFingerprint },
    });
  });

  it.each([
    [
      'element-not-found',
      'The supplied locator has no matching element in the current accessibility evidence.',
    ],
    [
      'ambiguous-match',
      'The supplied locator matches more than one element in the current accessibility evidence. Add a distinguishing aria-label (or other accessible-name difference) to one of the matching elements so the locator can identify a single element.',
    ],
    [
      'snapshot-invalid',
      'The current accessibility evidence could not be parsed and cannot be trusted for this locator. Retry the run; if this persists, the page structure may use a form this parser does not recognize.',
    ],
  ] as const)('maps a post-proposal %s bind miss to candidate-changed', async (reason, _explanation) => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT), { snapshot: pathBSnapshot() });
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded')
      .mockResolvedValueOnce({ kind: 'miss', reason: 'fingerprint-mismatch' })
      .mockResolvedValueOnce({ kind: 'miss', reason });
    const executor = createFakeAiExecutor({
      execute: foundSubmit,
    });
    const { deps, recordingStorage } = createScenario({
      ...withSingleStoredVerify(),
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
      storedClick(),
    );
    const groundingBefore = await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toMatchObject({ kind: 'grounding-unresolved', details: { stepId: 'click-submit', reason: 'candidate-changed' } });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      explanation: 'The selected element changed before the operation.',
      steps: [{ id: 'click-submit', status: 'error', kind: 'environment' }],
    });
    expect(resolveGrounded).toHaveBeenNthCalledWith(2, SUBMIT, {
      mode: 'verify',
      fingerprint: pathBFingerprint(),
    });
    expect(recordingStorage.writes).toEqual([]);
    expect(await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`)).toBe(groundingBefore);
    expect(session.operations().filter((operation) => (
      operation.type === 'perform'
      || operation.type === 'evaluate-assert'
      || operation.type === 'capture-value'
    ))).toEqual([]);
  });

  it('re-resolves an element miss with exactly one AI proposal and persists only after confirmation', async () => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY}}';
    const secretValue = 'AMBERCAST_SECRET_DUMMY_VALUE';
    const expectedFingerprint = pathBFingerprint();
    const snapshot = pathBSnapshot(`The password field contains ${secretValue}.`);
    const entries = new Map([
      [elementRefKey(PASSWORD), { exists: true, currentFingerprint: FINGERPRINT }],
      [elementRefKey(SUBMIT), { exists: true, currentFingerprint: DIFFERENT_FINGERPRINT }],
    ]);
    const session = createFakeBrowserSession(entries, { snapshot });
    const executor = createFakeAiExecutor({
      execute: () => {
        const entry = entries.get(elementRefKey(SUBMIT));
        if (entry === undefined) {
          throw new Error('The post-confirmation fixture must retain Submit.');
        }
        entry.currentFingerprint = expectedFingerprint;
        return foundSubmit();
      },
    });
    const { deps, events, recordingStorage } = createScenario({
      ...withSingleStoredVerify(),
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'fill-password-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
        { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
        { id: 'confirm-submit', kind: 'assert', check: 'text-visible', text: 'Dashboard', confirms: ['click-submit'] },
      ],
      { ...elementGrounding(['fill-password-secret'], {}, FINGERPRINT, { 'fill-password-secret': PASSWORD_FILL_SECRET_DIGEST }), ...storedClick() },
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'click-submit')]);
    expect(executor.structuredRequests).toHaveLength(1);
    const requestContext = executor.structuredRequests[0]?.context as { readonly accessibilityTree: JsonValueT; readonly description: string; readonly roleHint: string; readonly excerpt: string };
    expect(requestContext).toMatchObject({
      description: SUBMIT_INTENT.description,
      roleHint: 'button',
      accessibilityTree: pathBAccessibilityTree(`The password field contains ${secretRef}.`),
    });
    expect(requestContext.excerpt).toContain('submit valid credentials');
    const responseSchema = executor.structuredRequests[0]?.responseSchema as unknown as {
      readonly type: string;
      readonly properties: { readonly proposal: { readonly anyOf: readonly unknown[] } };
    };
    expect(responseSchema.type).toBe('object');
    expect(responseSchema.properties.proposal.anyOf).toContainEqual(expect.objectContaining({
      additionalProperties: false,
      properties: { outcome: { type: 'string', const: 'found' }, role: { type: 'string', minLength: 1 }, name: { type: 'string' } },
      required: ['outcome', 'role', 'name'],
    }));
    expect(JSON.stringify(executor.structuredRequests[0]?.responseSchema)).not.toContain('fingerprint');
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual({
      ...elementGrounding(['fill-password-secret'], {}, FINGERPRINT, { 'fill-password-secret': PASSWORD_FILL_SECRET_DIGEST }),
      'click-submit': { ...storedClick(expectedFingerprint)['click-submit'], components: pathBComponents(), provenance: 'ai-proposed' },
    });
    expect(session.operations()).toEqual([
      { type: 'resolve-grounded', target: PASSWORD, query: { mode: 'verify', fingerprint: FINGERPRINT } },
      { type: 'fill-secret', target: boundTarget(PASSWORD, FINGERPRINT), value: secretValue, policy: baseUrlSecretPolicy(secretRef, TARGETS.web) },
      { type: 'resolve-grounded', target: SUBMIT, query: { mode: 'verify', fingerprint: FINGERPRINT } },
      { type: 'resolve-grounded', target: SUBMIT, query: { mode: 'verify', fingerprint: expectedFingerprint } },
      { type: 'perform', action: { type: 'click', target: { ...boundTarget(SUBMIT, expectedFingerprint), components: pathBComponents() } } },
      { type: 'evaluate-assert', check: { check: 'text-visible', text: 'Dashboard' } },
    ]);
    expect(events.emitted().filter((event) => event.type === 'step-result')).toEqual([
      { type: 'step-result', stepId: 'fill-password-secret', via: 'grounding' },
      { type: 'step-result', stepId: 'click-submit', via: 'ai-proposed' },
      { type: 'step-result', stepId: 'confirm-submit', via: 'grounding' },
    ]);
  });

  it('keeps the previous fingerprint when the refreshed action fails', async () => {
    const expectedFingerprint = pathBFingerprint();
    const entries = liveEntries([SUBMIT], DIFFERENT_FINGERPRINT);
    const session = createFakeBrowserSession(entries, {
      snapshot: pathBSnapshot(),
      onPerform() {
        throw new Error('The refreshed target detached before click.');
      },
    });
    const executor = createFakeAiExecutor({
      execute: () => {
        const entry = entries.get(elementRefKey(SUBMIT));
        if (entry === undefined) {
          throw new Error('The post-confirmation fixture must retain Submit.');
        }
        entry.currentFingerprint = expectedFingerprint;
        return foundSubmit();
      },
    });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
      storedClick(),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('error');
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'click-submit')]);
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual(storedClick());
  });

  it.each([
    ['a schema-invalid re-resolution response', 'The AI response did not match the confirmation schema.'],
    ['an AI refusal to confirm the authored locator', 'The AI cannot confirm the locator on this page.'],
  ] as const)('fails closed for %s without performing or replacing the previous fingerprint', async (_description, message) => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT), { snapshot: pathBSnapshot() });
    const executor = createFakeAiExecutor({
      execute: () => {
        throw new AiResponseInvalidError(message, { raw: '{"status":"unconfirmed"}', issues: [] });
      },
    });
    const { deps, recordingStorage } = createScenario({
      ...withSingleStoredVerify(),
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
      storedClick(),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(AiResponseInvalidError);
    expect(session.operations()).toEqual([
      { type: 'resolve-grounded', target: SUBMIT, query: { mode: 'verify', fingerprint: FINGERPRINT } },
    ]);
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual(storedClick());
  });

  it('computes, confirms, and persists on a genuine cold start without resolving stored grounding', async () => {
    const expectedFingerprint = pathBFingerprint();
    const session = createFakeBrowserSession(liveEntries([SUBMIT], expectedFingerprint), { snapshot: pathBSnapshot() });
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const executor = createFakeAiExecutor({
      execute: foundSubmit,
    });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
        { id: 'confirm-submit', kind: 'assert', check: 'text-visible', text: 'Dashboard', confirms: ['click-submit'] },
      ],
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(resolveGrounded).toHaveBeenCalledExactlyOnceWith(SUBMIT, {
      mode: 'verify',
      fingerprint: expectedFingerprint,
    });
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'click-submit')]);
    expect(executor.structuredRequests).toHaveLength(1);
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual({
      'click-submit': { ...storedClick(expectedFingerprint)['click-submit'], components: pathBComponents(), provenance: 'ai-proposed' },
    });
    expect(session.operations()).toEqual([
      { type: 'resolve-grounded', target: SUBMIT, query: { mode: 'verify', fingerprint: expectedFingerprint } },
      { type: 'perform', action: { type: 'click', target: { ...boundTarget(SUBMIT, expectedFingerprint), components: pathBComponents() } } },
      { type: 'evaluate-assert', check: { check: 'text-visible', text: 'Dashboard' } },
    ]);
  });

  it.each([
    ['an absent target', {
      role: 'root', name: '', children: [{ role: 'main', name: 'Application', children: [] }],
    }, 'The supplied locator has no matching element in the current accessibility evidence.'],
    ['ambiguous targets', {
      role: 'root', name: '', children: [{
        role: 'form', name: 'Sign in', children: [
          { role: 'button', name: 'Submit', children: [] },
          { role: 'button', name: 'Submit', children: [] },
        ],
      }],
    }, 'The supplied locator matches more than one element in the current accessibility evidence. Add a distinguishing aria-label (or other accessible-name difference) to one of the matching elements so the locator can identify a single element.'],
    [
      'parser-invalid evidence',
      SNAPSHOT_INVALID,
      'The current accessibility evidence could not be parsed and cannot be trusted for this locator. Retry the run; if this persists, the page structure may use a form this parser does not recognize.',
    ],
  ])('fails closed for %s in captured evidence', async (_description, accessibilityTree, explanation) => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT), {
      snapshot: { accessibilityTree, screenshot: new Uint8Array() },
    });
    const executor = createFakeAiExecutor({ execute: () => ({ data: { proposal: { outcome: 'none' } }, raw: '{"proposal":{"outcome":"none"}}' }) });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      ...withSingleStoredVerify(),
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
        { id: 'after-click', kind: 'action', action: 'navigate', url: '/after' },
      ],
      storedClick(),
    );
    const groundingBefore = await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({ status: 'error', steps: [
      { id: 'click-submit', status: 'error', kind: 'environment' },
      { id: 'after-click', status: 'skipped' },
    ] });
    const invalid = _description === 'parser-invalid evidence';
    if (invalid) {
      expect(outcome.results[0]?.result.explanation).toBe(explanation);
      expect(resolveAiExecutor).not.toHaveBeenCalled();
      expect(executor.structuredRequests).toEqual([]);
      expect(aiCalls(events)).toEqual([]);
    } else {
      expect(outcome.results[0]?.error).toMatchObject({ kind: 'grounding-unresolved', details: { reason: 'no-candidate' } });
      expect(resolveAiExecutor).toHaveBeenCalledOnce();
      expect(executor.structuredRequests).toHaveLength(1);
      expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'click-submit')]);
    }
    expect(recordingStorage.writes).toEqual([]);
    expect(await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`)).toBe(groundingBefore);
    expect(session.operations()).toEqual([
      { type: 'resolve-grounded', target: SUBMIT, query: { mode: 'verify', fingerprint: FINGERPRINT } },
    ]);
  });

  it('honors a no-candidate proposal and persists no locally recomputed fingerprint', async () => {
    const locallyComputedFingerprint = pathBFingerprint();
    expect(locallyComputedFingerprint).toMatchObject({ algorithm: 'a11y-neighborhood-v2' });
    const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT), { snapshot: pathBSnapshot() });
    const executor = createFakeAiExecutor({
      execute: () => ({ data: { proposal: { outcome: 'none' } }, raw: '{"proposal":{"outcome":"none"}}' }),
    });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
      storedClick(),
    );
    const groundingBefore = await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('error');
    expect(outcome.results[0]?.result.explanation).toBe('No unique element binding proposal was returned.');
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'grounding-unresolved', details: { reason: 'no-candidate' } });
    expect(executor.structuredRequests).toHaveLength(1);
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'click-submit')]);
    expect(recordingStorage.writes).toEqual([]);
    expect(await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`)).toBe(groundingBefore);
    expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
  });

  it('waits exactly once with the resolved default before cache verification, including when resolution is disabled', async () => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT));
    const awaitElementPresence = vi.spyOn(session, 'awaitElementPresence');
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }], storedClick());

    await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(awaitElementPresence).toHaveBeenCalledExactlyOnceWith(SUBMIT, 5000);
    expect(awaitElementPresenceCalls(session)).toEqual([{ ref: SUBMIT, timeoutMs: 5000 }]);
    expect(awaitElementPresence.mock.invocationCallOrder[0]).toBeLessThan(resolveGrounded.mock.invocationCallOrder[0]!);
  });

  it('uses the selected target\'s non-default resolve timeout for presence waiting', async () => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT));
    const awaitElementPresence = vi.spyOn(session, 'awaitElementPresence');
    const targets = { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: 1500 } } as const;
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      config: { ...createScenario().deps.config, targets },
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }], storedClick());

    await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(awaitElementPresence).toHaveBeenCalledExactlyOnceWith(SUBMIT, 1500);
    expect(awaitElementPresenceCalls(session)).toEqual([{ ref: SUBMIT, timeoutMs: 1500 }]);
  });

  it('does not wait for a stored locator on a cold start before the proposal re-bind', async () => {
    const tree = pathBAccessibilityTree();
    const fingerprint = pathBFingerprint(tree);
    const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprint), {
      snapshot: { accessibilityTree: tree, screenshot: new Uint8Array() },
    });
    const awaitElementPresence = vi.spyOn(session, 'awaitElementPresence');
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const accessibilitySnapshot = vi.spyOn(session, 'accessibilitySnapshot');
    const executor = createFakeAiExecutor({ execute: foundSubmit });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({ status: 'passed', aiCalls: 1 });
    expect(awaitElementPresence).not.toHaveBeenCalled();
    expect(accessibilitySnapshot).toHaveBeenCalled();
    expect(resolveGrounded).toHaveBeenCalledTimes(1);
    expect(accessibilitySnapshot.mock.invocationCallOrder[0]).toBeLessThan(resolveGrounded.mock.invocationCallOrder[0]!);
  });

  it('waits once before both cache verification and the second AI-confirmed re-bind', async () => {
    const tree = pathBAccessibilityTree();
    const fingerprint = pathBFingerprint(tree);
    const session = createFakeBrowserSession(liveEntries([SUBMIT], fingerprint), {
      snapshot: { accessibilityTree: tree, screenshot: new Uint8Array() },
    });
    const awaitElementPresence = vi.spyOn(session, 'awaitElementPresence');
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const executor = createFakeAiExecutor({ execute: foundSubmit });
    const { deps, recordingStorage } = createScenario({
      ...withSingleStoredVerify(),
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }], storedClick());

    await run(deps, DEFAULT_OPTIONS);

    expect(awaitElementPresence).toHaveBeenCalledTimes(1);
    expect(resolveGrounded).toHaveBeenCalledTimes(2);
    expect(awaitElementPresence.mock.invocationCallOrder[0]).toBeLessThan(resolveGrounded.mock.invocationCallOrder[1]!);
  });

  it('wins an appearance race through a cached grounding verify without an AI call', async () => {
    const entries = new Map<string, FakeBrowserSessionEntry>([[elementRefKey(SUBMIT), {
      exists: false,
      currentFingerprint: FINGERPRINT,
    }]]);
    const session = createFakeBrowserSession(entries);
    const awaitElementPresence = vi.spyOn(session, 'awaitElementPresence');
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    scheduleFakeAppearance(session, SUBMIT);
    const { deps, events, recordingStorage, resolveAiExecutor } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }], storedClick());

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({ status: 'passed', aiCalls: 0 });
    expect(events.emitted()).toContainEqual({ type: 'step-result', stepId: 'click-submit', via: 'grounding' });
    expect(awaitElementPresence).toHaveBeenCalledExactlyOnceWith(SUBMIT, 5000);
    expect(awaitElementPresence.mock.invocationCallOrder[0]).toBeLessThan(resolveGrounded.mock.invocationCallOrder[0]!);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it.each([
    ['without an appearance', 'element-not-found', 'The stored grounding for this locator has no matching element on the current page.'],
    ['with an appearance but ambiguous evidence', 'ambiguous-match', 'The supplied locator matches more than one element in the current accessibility evidence. Add a distinguishing aria-label (or other accessible-name difference) to one of the matching elements so the locator can identify a single element.'],
  ] as const)('reports a cached verify miss %s after presence waiting', async (description, reason, explanation) => {
    const entries = new Map<string, FakeBrowserSessionEntry>([[elementRefKey(SUBMIT), {
      exists: false,
      currentFingerprint: FINGERPRINT,
      scriptedMissReasons: { verify: reason },
    }]]);
    const session = createFakeBrowserSession(entries);
    const awaitElementPresence = vi.spyOn(session, 'awaitElementPresence');
    if (description.includes('ambiguous')) scheduleFakeAppearance(session, SUBMIT);
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }], storedClick());

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.result.explanation).toBe(explanation);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'grounding-unresolved', details: { reason: 'recoverable-miss' } });
    expect(awaitElementPresence).toHaveBeenCalledOnce();
  });

  it('reports the invalid selected tree rather than the fresh re-capture for a classification abort', async () => {
    const classificationTree: JsonValueT = SNAPSHOT_INVALID;
    const recaptureTree: JsonValueT = { role: 'root', name: 'recapture', children: [] };
    const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT), { snapshot: { accessibilityTree: classificationTree, screenshot: new Uint8Array() } });
    vi.spyOn(session, 'accessibilitySnapshot')
      .mockResolvedValueOnce({ tree: classificationTree, rawYaml: '', scalarValues: [] })
      .mockResolvedValue({ tree: recaptureTree, rawYaml: '', scalarValues: [] });
    const base = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const deps = { ...base.deps, config: { ...base.deps.config, targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: 0 } } } };
    const { recordingStorage } = base;
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    const report = buildRunReport({
      startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome,
    });

    expect(report.exitCode).toBe(3);
    expect(outcome.results[0]?.result.status).toBe('error');
    expect(report.envelope.errors).toEqual([{
      scope: 'case', kind: 'environment', code: 'CASE_ABORTED',
      caseId: outcome.results[0]!.result.id,
      message: outcome.results[0]!.result.explanation,
      details: { reason: 'grounding-snapshot-invalid', stepId: 'click-submit' },
    }]);
    assertDiagnosable(report.envelope);

    expect(JSON.parse(outcome.results[0]?.result.steps.at(-1)?.observed?.accessibilitySnapshot ?? 'null')).toEqual(classificationTree);
  });

  it('redacts a secret-bearing classification tree while screenshot policy uses the clean re-capture', async () => {
    const secretRef = '{{secrets.classification}}';
    const secretValue = 'CLASSIFICATION_SECRET_VALUE';
    const classificationTree: JsonValueT = {
      role: 'root', name: secretValue, children: [{ role: 'button', name: 'Submit', children: [] }],
    };
    const recaptureTree: JsonValueT = { role: 'root', name: 'clean re-capture', children: [] };
    const session = createFakeBrowserSession(new Map([
      [elementRefKey(PASSWORD), { exists: true, currentFingerprint: FINGERPRINT }],
      [elementRefKey(SUBMIT), { exists: true, currentFingerprint: DIFFERENT_FINGERPRINT }],
    ]), { snapshot: { accessibilityTree: classificationTree, screenshot: new Uint8Array() } });
    vi.spyOn(session, 'accessibilitySnapshot')
      .mockResolvedValueOnce({ tree: classificationTree, rawYaml: '', scalarValues: [] })
      .mockResolvedValue({ tree: recaptureTree, rawYaml: '', scalarValues: [] });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
    const steps: TestStep[] = [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_QUOTED_INTENT },
    ];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps,
      elementGrounding(['fill-secret'], {}, FINGERPRINT, intentDigestsFor(steps)));

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const step = outcome.results[0]?.result.steps.at(-1);

    expect(step?.observed?.accessibilitySnapshot).toContain(secretRef);
    expect(step?.observed?.accessibilitySnapshot).not.toContain(secretValue);
    expect(step?.screenshotOmitted).toBeUndefined();
  });

  it('omits screenshots when an invalid selected tree has a secret-bearing fresh re-capture', async () => {
    const secretRef = '{{secrets.fresh_recapture}}';
    const secretValue = 'FRESH_RECAPTURE_SECRET_VALUE';
    const classificationTree: JsonValueT = SNAPSHOT_INVALID;
    const recaptureTree: JsonValueT = { role: 'root', name: secretValue, children: [] };
    const session = createFakeBrowserSession(new Map([
      [elementRefKey(PASSWORD), { exists: true, currentFingerprint: FINGERPRINT }],
      [elementRefKey(SUBMIT), { exists: true, currentFingerprint: DIFFERENT_FINGERPRINT }],
    ]), { snapshot: { accessibilityTree: classificationTree, screenshot: new Uint8Array() } });
    vi.spyOn(session, 'accessibilitySnapshot')
      .mockResolvedValueOnce({ tree: classificationTree, rawYaml: '', scalarValues: [] })
      .mockResolvedValue({ tree: recaptureTree, rawYaml: `secret: ${secretValue}`, scalarValues: [secretValue] });
    const base = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const deps = { ...base.deps, config: { ...base.deps.config, targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: 0 } } } };
    const { recordingStorage } = base;
    const testPath = await writePrompt(recordingStorage.storage);
    const steps: TestStep[] = [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
    ];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps,
      elementGrounding(['fill-secret'], {}, FINGERPRINT, intentDigestsFor(steps)));

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const step = outcome.results[0]?.result.steps.at(-1);

    expect(JSON.parse(step?.observed?.accessibilitySnapshot ?? 'null')).toEqual(classificationTree);
    expect(step?.screenshotOmitted).toBe('secret-detected');
  });

  it('fails closed when fresh re-capture rejects after a secret-bearing classification abort', async () => {
    const secretRef = '{{secrets.failed_recapture}}';
    const secretValue = 'FAILED_RECAPTURE_SECRET_VALUE';
    const classificationTree: JsonValueT = {
      role: 'root', name: secretValue, children: [{ role: 'button', name: 'Submit', children: [] }],
    };
    const session = createFakeBrowserSession(new Map([
      [elementRefKey(PASSWORD), { exists: true, currentFingerprint: FINGERPRINT }],
      [elementRefKey(SUBMIT), { exists: true, currentFingerprint: DIFFERENT_FINGERPRINT }],
    ]), { snapshot: { accessibilityTree: classificationTree, screenshot: new Uint8Array() } });
    vi.spyOn(session, 'accessibilitySnapshot')
      .mockResolvedValueOnce({ tree: classificationTree, rawYaml: '', scalarValues: [] })
      .mockRejectedValue(new Error('fresh re-capture unavailable'));
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
    const steps: TestStep[] = [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_QUOTED_INTENT },
    ];
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps,
      elementGrounding(['fill-secret'], {}, FINGERPRINT, intentDigestsFor(steps)));

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const step = outcome.results[0]?.result.steps.at(-1);

    expect(step?.observed).toBeUndefined();
    expect(step?.screenshotOmitted).toBe('secret-detected');
  });

  it('keeps using the fresh re-capture for non-classification abort evidence', async () => {
    const recaptureTree: JsonValueT = { role: 'root', name: 'fresh non-classification re-capture', children: [] };
    const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT));
    vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue({ tree: recaptureTree, rawYaml: '', scalarValues: [] });
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }], elementGrounding(['click-submit']));

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(JSON.parse(outcome.results[0]?.result.steps.at(-1)?.observed?.accessibilitySnapshot ?? 'null')).toEqual(recaptureTree);
  });

  it('aborts secret-contaminated evidence without echoing or persisting the resolved secret', async () => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY}}';
    const secretValue = 'AMBERCAST_SECRET_DUMMY_VALUE';
    const rawTree: JsonValueT = {
      role: 'root',
      name: '',
      children: [{
        role: 'form',
        name: `Sign in ${secretValue}`,
        children: [
          { role: 'textbox', name: 'Email', children: [] },
          { role: 'button', name: 'Submit', children: [] },
        ],
      }],
    };
    const session = createFakeBrowserSession(new Map([
      [elementRefKey(PASSWORD), { exists: true, currentFingerprint: FINGERPRINT }],
      [elementRefKey(SUBMIT), { exists: true, currentFingerprint: DIFFERENT_FINGERPRINT }],
    ]), {
      snapshot: { accessibilityTree: rawTree, screenshot: new Uint8Array() },
    });
    const executor = createFakeAiExecutor({
      execute: () => ({ data: { confirmed: true }, raw: '{"confirmed":true}' }),
    });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
    const steps: TestStep[] = [
      { id: 'fill-password-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_QUOTED_INTENT },
      { id: 'after-click', kind: 'action', action: 'navigate', url: '/after' },
    ];
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      steps,
      elementGrounding(['fill-password-secret'], {}, FINGERPRINT, intentDigestsFor(steps)),
    );
    const groundingBefore = await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expectStopgapOutcome(outcome, 'click-submit', 'after-click', 'grounding-secret-contaminated', 'fill-password-secret');
    expect(outcome.results[0]?.result.explanation).toBe(
      'The supplied locator\'s accessibility evidence contains a resolved secret value and cannot be fingerprinted or cached. Add an aria-label that does not echo the secret value to the affected element.',
    );
    expect(outcome.results[0]?.result.explanation).not.toContain(secretValue);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(executor.structuredRequests).toEqual([]);
    expect(aiCalls(events)).toEqual([]);
    expect(recordingStorage.writes).toEqual([]);
    expect(await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`)).toBe(groundingBefore);
    expect(session.operations()).toEqual([
      { type: 'resolve-grounded', target: PASSWORD, query: { mode: 'verify', fingerprint: FINGERPRINT } },
      { type: 'fill-secret', target: boundTarget(PASSWORD, FINGERPRINT), value: secretValue, policy: baseUrlSecretPolicy(secretRef, TARGETS.web) },
    ]);
  });

  it('evicts a whole grounding document with one v1 entry, including its valid v2 sibling, before fresh resolution', async () => {
    const expectedFingerprint = pathBFingerprint();
    const session = createFakeBrowserSession(liveEntries([SUBMIT], expectedFingerprint), { snapshot: pathBSnapshot() });
    const executor = createFakeAiExecutor({
      execute: foundSubmit,
    });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const plan = await createFreshPlan(recordingStorage.storage, testPath, [
      { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
      { id: 'confirm-submit', kind: 'assert', check: 'text-visible', text: 'Dashboard', confirms: ['click-submit'] },
    ]);
    const layout = createLayoutResolver({ testDir: TEST_DIR, runsDir: RUNS_DIR });
    await recordingStorage.storage.writeText(layout.groundingPathFor(testPath), toCanonicalArtifactText({
      schemaVersion: 1,
      planDigest: computePlanDigest(plan),
      entries: {
        'click-submit': {
          kind: 'element',
          fingerprint: { algorithm: 'a11y-neighborhood-v1', hash: 'c'.repeat(64) },
        },
        'still-valid-v2': {
          kind: 'element',
          fingerprint: { algorithm: 'a11y-neighborhood-v2', hash: 'd'.repeat(64) },
        },
      },
    } as unknown as JsonValueT));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(resolveAiExecutor).toHaveBeenCalledTimes(1);
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'click-submit')]);
    expect(executor.structuredRequests).toHaveLength(1);
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toStrictEqual({
      'click-submit': { ...storedClick(expectedFingerprint)['click-submit'], components: pathBComponents(), provenance: 'ai-proposed' },
    });
    expect(session.operations()).toEqual([
      { type: 'resolve-grounded', target: SUBMIT, query: { mode: 'verify', fingerprint: expectedFingerprint } },
      { type: 'perform', action: { type: 'click', target: { ...boundTarget(SUBMIT, expectedFingerprint), components: pathBComponents() } } },
      { type: 'evaluate-assert', check: { check: 'text-visible', text: 'Dashboard' } },
    ]);
  });

  it('fails closed under cache-only for a well-formed legacy-shaped fingerprint', async () => {
    const correctedFingerprint = pathBFingerprint();
    const session = createFakeBrowserSession(liveEntries([SUBMIT], correctedFingerprint));
    const { deps, events, recordingStorage, resolveAiExecutor } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
      { 'click-submit': { kind: 'element', fingerprint: FINGERPRINT } } as unknown as GroundingDocument['entries'],
    );

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.result.status).toBe('error');
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
    expect(session.operations()).toEqual([]);
  });

  it('leaves the prior fingerprint untouched when the path-B snapshot fails before any AI request', async () => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT));
    vi.spyOn(session, 'accessibilitySnapshot').mockRejectedValueOnce(new Error('The browser could not capture evidence.'));
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
      storedClick(),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('error');
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(executor.structuredRequests).toEqual([]);
    expect(aiCalls(events)).toEqual([]);
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual(storedClick());
  });

  it('suppresses an element-miss fallback in cache-only mode with exactly zero AI calls', async () => {
    const session = createFakeBrowserSession(new Map());
    const { deps, events, recordingStorage, resolveAiExecutor } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
    );

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, resolve: false });

    expect(outcome.results[0]?.error).toBeInstanceOf(GroundingUnresolvedError);
    expect(outcome.results[0]?.error).toMatchObject({
      kind: 'grounding-unresolved',
      exitCode: 4,
      message: 'No grounding is stored for this locator.',
      details: { stepId: 'click-submit', reason: 'missing' },
    });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [{ id: 'click-submit', status: 'error', kind: 'environment' }],
    });
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
    expect(session.operations()).toEqual([]);
  });
});

describe('run element-count grounding boundary', () => {
  const countSnapshot = (count: number) => ({ accessibilityTree: {
    role: 'root', name: '', children: Array.from({ length: count }, () => ({ role: 'button', name: 'Submit', children: [] })),
  }, screenshot: new Uint8Array() });

  it('does not create grounding for a new page-scoped count assertion', async () => {
    const session = createFakeBrowserSession(new Map(), { snapshot: countSnapshot(0) });
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'count-submit', kind: 'assert', check: 'element-count', target: SUBMIT, intent: SUBMIT_QUOTED_INTENT, count: 0 }],
    );
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(resolveGrounded).not.toHaveBeenCalled();
    expect(session.operations()).toEqual([]);
    expect(recordingStorage.writes).toEqual([]);
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual({});
  });

  it('ignores a legacy count grounding entry instead of reading, replacing, or requiring it', async () => {
    const session = createFakeBrowserSession(new Map(), { snapshot: countSnapshot(2) });
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'count-submit', kind: 'assert', check: 'element-count', target: SUBMIT, intent: SUBMIT_QUOTED_INTENT, count: 2 }],
      elementGrounding(['count-submit']),
    );
    const groundingBefore = await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(resolveGrounded).not.toHaveBeenCalled();
    expect(session.operations()).toEqual([]);
    expect(recordingStorage.writes).toEqual([]);
    expect(await recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`)).toBe(groundingBefore);
  });

  it.each([0, 2] as const)('evaluates count %i without allowing a strict-bind ambiguous-match gate', async (count) => {
    const session = createFakeBrowserSession(new Map(), { snapshot: countSnapshot(count) });
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded').mockRejectedValue(
      new Error('element-count must not bind a single element.'),
    );
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'count-submit', kind: 'assert', check: 'element-count', target: SUBMIT, intent: SUBMIT_QUOTED_INTENT, count }],
      elementGrounding(['count-submit']),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(resolveGrounded).not.toHaveBeenCalled();
    expect(session.operations()).toEqual([]);
  });
});

describe('run grounding recovery-mode dispatch regression', () => {
  it.each([
    ['navigate', { id: 'navigate-dashboard', kind: 'action', action: 'navigate', url: '/dashboard' }],
    ['text-visible', { id: 'dashboard-visible', kind: 'assert', check: 'text-visible', text: 'Dashboard' }],
    ['url-matches', { id: 'dashboard-url', kind: 'assert', check: 'url-matches', pattern: '/dashboard' }],
    ['element-count', { id: 'submit-count', kind: 'assert', check: 'element-count', target: SUBMIT, intent: SUBMIT_QUOTED_INTENT, count: 0 }],
  ] as const)('does not consult a resolvable grounding entry for none-classified %s', async (_name, rawStep) => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT]), {
      snapshot: { accessibilityTree: { role: 'root', name: '', children: [] }, screenshot: new Uint8Array() },
      assertOutcome: { passed: true },
    });
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded').mockRejectedValue(new Error('none-classified steps must not resolve grounding'));
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', 'intent' in rawStep ? QUOTED_PROMPT : PROMPT);
    const step = rawStep as unknown as TestStep;
    await seedFreshArtifacts(recordingStorage.storage, testPath, [step], elementGrounding([step.id]));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(resolveGrounded).not.toHaveBeenCalled();
  });

  it.each([
    ['click', { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }, [SUBMIT], 'action.click'],
    ['press', { id: 'press-submit', kind: 'action', action: 'press', target: SUBMIT, intent: SUBMIT_INTENT, key: 'Enter' }, [SUBMIT], 'action.press'],
    ['fill', { id: 'fill-email', kind: 'action', action: 'fill', target: EMAIL, intent: EMAIL_INTENT, value: 'person@example.test' }, [EMAIL], 'action.fill'],
    ['fill-secret', { id: 'fill-password', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef: '{{secrets.password}}' }, [PASSWORD], 'action.fill-secret'],
    ['element-visible', { id: 'submit-visible', kind: 'assert', check: 'element-visible', target: SUBMIT, intent: SUBMIT_QUOTED_INTENT }, [SUBMIT], 'assert.element-visible'],
    ['text-equals', { id: 'submit-text', kind: 'assert', check: 'text-equals', target: SUBMIT, intent: SUBMIT_QUOTED_INTENT, text: 'Submit' }, [SUBMIT], 'assert.text-equals'],
    ['capture', { id: 'capture-email', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'email' }, [EMAIL], undefined],
  ] as const)('continues to resolve grounding for element-reground %s through the shared policy', async (_name, rawStep, refs, tableAccess) => {
    const session = createFakeBrowserSession(liveEntries(refs), {
      snapshot: { accessibilityTree: { role: 'root', name: '', children: [{ role: 'button', name: 'Submit', children: [] }] }, screenshot: new Uint8Array() },
      captureValues: new Map([[elementRefKey(SUBMIT), { text: 'Submit', value: '' }]]),
      assertOutcome: { passed: true },
    });
    const resolveGrounded = vi.spyOn(session, 'resolveGrounded');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([['{{secrets.password}}', 'not-in-the-plan']])),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', 'intent' in rawStep && 'quote' in rawStep.intent ? QUOTED_PROMPT : PROMPT);
    const step = rawStep as unknown as TestStep;
    await seedFreshArtifacts(recordingStorage.storage, testPath, [step], elementGrounding([step.id], {}, FINGERPRINT, intentDigestsFor([step])));
    groundingModeAccesses.accesses.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(resolveGrounded).toHaveBeenCalledTimes(_name === 'element-visible' ? 0 : 1);
    expect(groundingModeAccesses.accesses).toEqual([
      ...(step.kind === 'action' && tableAccess !== undefined ? [tableAccess] : []),
    ]);
  });
});

describe('run AI call timeout composition', () => {
  it('classifies a never-resolving path-C executor as a provider timeout', async () => {
    const executor = createFakeAiExecutor({
      executeAgentic: () => new Promise<never>(() => undefined),
    });
    const { deps, recordingStorage } = createScenario({
      config: configWithAiTimeout(1),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await runWithinAiTimeoutTestWindow(deps);

    expect(executor.agenticRequests).toHaveLength(1);
    expectAiTimeoutOutcome(outcome, 'recorded-ai');
  });

  it('classifies a never-resolving path-B executor as a provider timeout', async () => {
    const executor = createFakeAiExecutor({
      execute: () => new Promise<never>(() => undefined),
    });
    const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT), { snapshot: pathBSnapshot() });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      config: configWithAiTimeout(1),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
      elementGrounding(['click-submit']),
    );

    const outcome = await runWithinAiTimeoutTestWindow(deps);

    expect(executor.structuredRequests).toHaveLength(1);
    expectAiTimeoutOutcome(outcome, 'click-submit');
  });

  it('keeps a caller abort during a pending path-C call unclassified and forwards its exact reason', async () => {
    const controller = new AbortController();
    const reason = new Error('caller stopped the agentic call');
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const executor = createFakeAiExecutor({
      executeAgentic: () => {
        markStarted?.();
        return new Promise<never>(() => undefined);
      },
    });
    const { deps, recordingStorage } = createScenario({
      config: configWithAiTimeout(60_000),
      resolveAiExecutor: async () => executor,
      signal: controller.signal,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const running = run(deps, DEFAULT_OPTIONS);
    await started;
    controller.abort(reason);
    const outcome = await running;

    expectCallerAbortOutcome(outcome, 'recorded-ai');
    expect(executor.agenticRequests[0]?.signal).not.toBe(controller.signal);
    expect(executor.agenticRequests[0]?.signal?.reason).toBe(reason);
  });

  it('keeps a caller abort during a pending path-B call unclassified and forwards its exact reason', async () => {
    const controller = new AbortController();
    const reason = new Error('caller stopped the structured call');
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const executor = createFakeAiExecutor({
      execute: () => {
        markStarted?.();
        return new Promise<never>(() => undefined);
      },
    });
    const session = createFakeBrowserSession(liveEntries([SUBMIT], DIFFERENT_FINGERPRINT), { snapshot: pathBSnapshot() });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      config: configWithAiTimeout(60_000),
      resolveAiExecutor: async () => executor,
      signal: controller.signal,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [{ id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT }],
      elementGrounding(['click-submit']),
    );

    const running = run(deps, DEFAULT_OPTIONS);
    await started;
    controller.abort(reason);
    const outcome = await running;

    expectCallerAbortOutcome(outcome, 'click-submit');
    expect(executor.structuredRequests[0]?.signal).not.toBe(controller.signal);
    expect(executor.structuredRequests[0]?.signal?.reason).toBe(reason);
  });

  it('does not mistake a caller TimeoutError for a local timeout after both signals abort', async () => {
    const controller = new AbortController();
    const timeoutController = new AbortController();
    const callerReason = new DOMException('caller cancelled', 'TimeoutError');
    const fabricatedTimeoutReason = new DOMException('local timeout fabricated', 'TimeoutError');
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutController.signal);

    try {
      let markStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const executor = createFakeAiExecutor({
        executeAgentic: () => {
          markStarted?.();
          return new Promise<never>(() => undefined);
        },
      });
      const { deps, recordingStorage } = createScenario({
        config: configWithAiTimeout(60_000),
        resolveAiExecutor: async () => executor,
        signal: controller.signal,
      });
      const testPath = await writePrompt(recordingStorage.storage);
      await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

      const running = run(deps, DEFAULT_OPTIONS);
      await started;
      controller.abort(callerReason);
      timeoutController.abort(fabricatedTimeoutReason);
      const outcome = await running;

      expect(timeoutSpy).toHaveBeenCalledWith(60_000);
      expectCallerAbortOutcome(outcome, 'recorded-ai');
      expect(executor.agenticRequests[0]?.signal).not.toBe(controller.signal);
      expect(executor.agenticRequests[0]?.signal?.reason).toBe(callerReason);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('creates distinct timeout composites for two sequential path-B re-resolution calls', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

    try {
      let proposal = 0;
      const executor = createFakeAiExecutor({
        execute: () => {
          const data = proposal++ === 0
            ? { outcome: 'found' as const, role: 'textbox', name: 'Email' }
            : { outcome: 'found' as const, role: 'button', name: 'Submit' };
          return { data: { proposal: data }, raw: JSON.stringify({ proposal: data }) };
        },
      });
      const snapshot = pathBSnapshot();
      const session = createFakeBrowserSession(new Map([
        [elementRefKey(EMAIL), { exists: true, currentFingerprint: pathBFingerprint(snapshot.accessibilityTree, EMAIL) }],
        [elementRefKey(SUBMIT), { exists: true, currentFingerprint: pathBFingerprint(snapshot.accessibilityTree) }],
      ]), { snapshot });
      const { deps, recordingStorage } = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
        resolveAiExecutor: async () => executor,
      });
      const testPath = await writePrompt(recordingStorage.storage);
      await seedFreshArtifacts(
        recordingStorage.storage,
        testPath,
        [
          { id: 'fill-email', kind: 'action', action: 'fill', target: EMAIL, intent: EMAIL_INTENT, value: 'correct horse battery staple' },
          { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
        ],
        elementGrounding(['fill-email', 'click-submit']),
      );

      const outcome = await run(deps, DEFAULT_OPTIONS);

      expect(outcome.results[0]?.result.status).toBe('passed');
      expect(timeoutSpy).toHaveBeenCalledTimes(2);
      expect(executor.structuredRequests).toHaveLength(2);
      expect(executor.structuredRequests[0]?.signal).not.toBe(executor.structuredRequests[1]?.signal);
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});

describe('run path-C pre-scan', () => {
  it('does zero browser binds while validating a complete trace that later fails trust validation', async () => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT]));
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep()],
      aiGrounding(legacyTrace(
        [
          { type: 'click', element: SUBMIT },
          { type: 'navigate', url: '/users/{{run.never-captured}}' },
        ],
        [passingText('Verified')],
      )),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(executor.agenticRequests).toEqual([]);
    expect(aiCalls(events)).toEqual([]);
  });

  it.each([
    [
      'an ungranted secret reference in events after a valid action',
      legacyTrace(
        [
          { type: 'navigate', url: '/valid-first' },
          { type: 'fill-secret', element: PASSWORD, secretRef: '{{secrets.other.password}}' },
        ],
        [passingText('Verified')],
      ),
    ],
    [
      'an ungranted run reference in events after a valid action',
      legacyTrace(
        [
          { type: 'navigate', url: '/valid-first' },
          { type: 'navigate', url: '/users/{{run.ungranted}}' },
        ],
        [passingText('Verified')],
      ),
    ],
    [
      'a malformed run reference in events after a valid action',
      legacyTrace(
        [
          { type: 'navigate', url: '/valid-first' },
          { type: 'navigate', url: '/users/{{run.unclosed' },
        ],
        [passingText('Verified')],
      ),
    ],
    [
      'an ungranted run reference in verification after a valid assertion',
      legacyTrace(
        [{ type: 'navigate', url: '/valid-first' }],
        [passingText('Verified'), passingText('User {{run.ungranted}}')],
      ),
    ],
    [
      'a malformed run reference in verification after a valid assertion',
      legacyTrace(
        [{ type: 'navigate', url: '/valid-first' }],
        [passingText('Verified'), passingText('User {{run.unclosed')],
      ),
    ],
  ] as const)('rejects %s before any browser or executor operation', async (_description, priorTrace) => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()], aiGrounding(priorTrace));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(executor.agenticRequests).toEqual([]);
    expect(executor.structuredRequests).toEqual([]);
    expect(aiCalls(events)).toEqual([]);
  });

  it('rejects a cross-origin trace navigate before an earlier same-origin action can run', async () => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep()],
      aiGrounding(legacyTrace(
        [
          { type: 'navigate', url: '/valid-first' },
          { type: 'navigate', url: 'https://evil.test/phish' },
        ],
        [passingText('Verified')],
      )),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it('rejects a same-origin-looking blob: trace navigate before any browser action can run', async () => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep()],
      aiGrounding(legacyTrace(
        [
          { type: 'navigate', url: '/valid-first' },
          { type: 'navigate', url: 'blob:https://example.test/guard-test' },
        ],
        [passingText('Verified')],
      )),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.message).toBe('A navigation URL must use the replay target\'s HTTP(S) scheme.');
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it('rejects an opaque-origin trace navigate before any browser action can run', async () => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep()],
      aiGrounding(legacyTrace(
        [
          { type: 'navigate', url: '/valid-first' },
          { type: 'navigate', url: 'data:text/html,opaque-origin' },
        ],
        [passingText('Verified')],
      )),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.message).toBe('A navigation URL must use the replay target\'s HTTP(S) scheme.');
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it('rejects an ungranted run reference in a trace before a later capture could grant it', async () => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    const priorTrace = legacyTrace(
      [{ type: 'navigate', url: '/valid-first' }, { type: 'navigate', url: '/users/{{run.later}}' }],
      [passingText('Verified')],
    );
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      aiStep(),
      { id: 'capture-later', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'later' },
    ], aiGrounding(priorTrace));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it('treats an allowed but unresolved secret during replay as an integrity failure without agentic fallback', async () => {
    const secretRef = '{{secrets.auth.required}}';
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
      secrets: createFakeSecretsProvider(new Map()),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(coveredTrace([{ type: 'fill-secret', element: PASSWORD, secretRef }], [passingText('Verified')])),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toMatchObject({ kind: 'secret-unresolved' });
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(executor.agenticRequests).toEqual([]);
    expect(aiCalls(events)).toEqual([]);
  });

  it.each([
    ['navigate URL before fill-secret', (secretRef: string, secretValue: string) => legacyTrace(
      [
        { type: 'navigate', url: `/account/${secretValue}/settings` },
        { type: 'fill-secret', element: PASSWORD, secretRef },
      ],
      [passingText('Dashboard')],
    )],
    ['navigate URL', (secretRef: string, secretValue: string) => legacyTrace(
      [
        { type: 'fill-secret', element: PASSWORD, secretRef },
        { type: 'navigate', url: `/account/${secretValue}/settings` },
      ],
      [passingText('Dashboard')],
    )],
    ['fill value', (secretRef: string, secretValue: string) => legacyTrace(
      [
        { type: 'fill-secret', element: PASSWORD, secretRef },
        { type: 'fill', element: EMAIL, value: `token=${secretValue}` },
      ],
      [passingText('Dashboard')],
    )],
    ['assertion text', (secretRef: string, secretValue: string) => legacyTrace(
      [{ type: 'fill-secret', element: PASSWORD, secretRef }],
      [{ type: 'assert', check: 'text-visible', text: `Welcome ${secretValue}.` }],
    )],
    ['assertion text equals', (secretRef: string, secretValue: string) => legacyTrace(
      [{ type: 'fill-secret', element: PASSWORD, secretRef }],
      [{ type: 'assert', check: 'text-equals', element: PASSWORD, text: `Welcome ${secretValue}.` }],
    )],
    ['assertion URL pattern', (secretRef: string, secretValue: string) => legacyTrace(
      [{ type: 'fill-secret', element: PASSWORD, secretRef }],
      [{ type: 'assert', check: 'url-matches', pattern: `/account/${secretValue}/.*` }],
    )],
  ] as const)('rejects a materialized secret literal in a prior trace %s before replay begins', async (_description, buildTrace) => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY}}';
    const secretValue = 'sk-AMBERCAST_SECRET_DUMMY';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]));
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(buildTrace(secretRef, secretValue)),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(executor.agenticRequests).toEqual([]);
    expect(aiCalls(events)).toEqual([]);
  });

  it('rejects an unsafe trace before a replay miss could hand it to an AI adapter as priorTrace', async () => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY}}';
    const secretValue = 'sk-AMBERCAST_SECRET_DUMMY';
    const priorTrace = legacyTrace(
      [
        { type: 'fill-secret', element: PASSWORD, secretRef },
        { type: 'navigate', url: `/account/${secretValue}/settings` },
      ],
      [passingText('Cached dashboard')],
    );
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcomes: [{ passed: false, message: 'Cached dashboard changed.' }, { passed: true }],
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.evaluateAssert(passingText('Fresh dashboard'));
        return { outcome: 'success' };
      },
    });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(priorTrace),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(executor.agenticRequests).toEqual([]);
    expect(aiCalls(events)).toEqual([]);
  });

  it.each([
    ['click', (secretRef: string, target: ElementRef) => legacyTrace([
      { type: 'fill-secret', element: PASSWORD, secretRef },
      { type: 'click', element: target },
    ], [passingText('Dashboard')])],
    ['press', (secretRef: string, target: ElementRef) => legacyTrace([
      { type: 'fill-secret', element: PASSWORD, secretRef },
      { type: 'press', element: target, key: 'Enter' },
    ], [passingText('Dashboard')])],
    ['fill-secret', (secretRef: string, target: ElementRef) => legacyTrace([
      { type: 'fill-secret', element: PASSWORD, secretRef },
      { type: 'fill-secret', element: target, secretRef },
    ], [passingText('Dashboard')])],
    ['element-visible', (secretRef: string, target: ElementRef) => legacyTrace([
      { type: 'fill-secret', element: PASSWORD, secretRef },
    ], [{ type: 'assert', check: 'element-visible', element: target }])],
    ['element-count', (secretRef: string, target: ElementRef) => legacyTrace([
      { type: 'fill-secret', element: PASSWORD, secretRef },
    ], [{ type: 'assert', check: 'element-count', element: target, count: 1 }])],
  ] as const)('rejects a materialized secret in a stored-trace %s target role before replay', async (_description, buildTrace) => {
    const secretRef = '{{secrets.auth.target_role}}';
    const secretValue = 'TARGET-ROLE-SECRET-VALUE';
    const secretRoleTarget: ElementRef = { strategy: 'accessibility', role: secretValue, name: 'Secret-independent target' };
    const session = createFakeBrowserSession(liveEntries([PASSWORD, secretRoleTarget]));
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(buildTrace(secretRef, secretRoleTarget)),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.message).toBe('An AI trace contains a materialized secret value.');
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  /*
   * `assertTrustedRunReferences` is reached from both `materializeTraceAction`
   * and `materializeTraceAssert`, which back path C's replay and path B's
   * fresh-agentic materialization alike (#157). Path C's malformed and
   * ungranted rows above pre-scan a whole historical trace and so also prove
   * an ordering guarantee ("before any browser or executor operation") that
   * does not apply to path B, where each `perform`/`evaluateAssert` call is
   * validated independently at the moment it is issued — so one row per
   * failure mode is sufficient here. The two rows are spread across both
   * call sites the validator is reached from (`navigate` via `perform`,
   * `text-visible` via `evaluateAssert`) so both wirings are exercised
   * without adding a third row.
   *
   * Neither row involves secret resolution, so neither needs a priming
   * `fill-secret` call, and `session.operations()` stays empty in both —
   * the rejection happens during materialization, before any browser call.
   */
  it.each([
    [
      'a malformed run reference in a navigate action',
      async (request: AiAgenticRequest) => {
        await request.controller.perform({ type: 'navigate', url: '/users/{{run.unclosed' });
      },
      'An AI trace contains a malformed run reference.',
      undefined,
    ],
    [
      'an ungranted run reference in a text-visible assertion',
      async (request: AiAgenticRequest) => {
        await request.controller.evaluateAssert({ type: 'assert', check: 'text-visible', text: 'Welcome {{run.ungranted}}' });
      },
      'An AI trace references a run value that this step is not allowed to use.',
      { runRef: 'ungranted' },
    ],
  ] as const)('rejects %s before it reaches the browser', async (_description, performOffendingCall, expectedMessage, expectedDetails) => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await performOffendingCall(request);
        return { outcome: 'success' };
      },
    });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.message).toBe(expectedMessage);
    if (expectedDetails === undefined) {
      expect(error?.details).toBeUndefined();
    } else {
      expect(error?.details).toEqual(expectedDetails);
    }
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).toHaveBeenCalledTimes(1);
  });
});

describe('run agentic wrapper state machine', () => {
  it('TEST-B9 counts a fail-then-pass poll as one passed assertion without retaining its intermediate miss', async () => {
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
    const session = createFakeBrowserSession(new Map(), { assertOutcomes: [
      { passed: false, message: 'Not yet.' }, { passed: true },
    ] });
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      await request.controller.evaluateAssert(passingText('X'));
      return { outcome: 'failure' };
    } });
    const base = createScenario({ clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)), resolveAiExecutor: async () => executor });
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()]);
    const outcome = await run(base.deps, DEFAULT_OPTIONS);
    const report = buildRunReport({ startedAt: '2026-08-09T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false }, outcome });
    expect(report.envelope.errors[0]).toMatchObject({ code: 'AGENTIC_STEP_FAILED', details: {
      stepId: 'recorded-ai', actions: 0, assertions: 1, passedAssertions: 1, failedAssertions: 0, targetRejections: 0,
    } });
    const failure = report.envelope.errors.find((error) => error.code === 'AGENTIC_STEP_FAILED');
    if (failure?.code === 'AGENTIC_STEP_FAILED') expect(failure.details).not.toHaveProperty('lastFailedAssertion');
    expect(session.operations().filter((operation) => operation.type === 'evaluate-assert')).toHaveLength(2);
  });
  it('TEST-B9 retains an earlier failed call after a separate fail-then-pass call', async () => {
    let sleeps = 0;
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0, () => ++sleeps === 1 ? 5_000 : 100);
    const session = createFakeBrowserSession(new Map(), { assertOutcomes: [
      { passed: false, message: 'First call failed.' },
      { passed: false, message: 'Second call is waiting.' }, { passed: true },
    ] });
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      expect((await request.controller.evaluateAssert(passingText('First'))).passed).toBe(false);
      expect((await request.controller.evaluateAssert(passingText('Second'))).passed).toBe(true);
      return { outcome: 'failure' };
    } });
    const base = createScenario({ clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)), resolveAiExecutor: async () => executor });
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()]);
    const outcome = await run(base.deps, DEFAULT_OPTIONS);
    const report = buildRunReport({ startedAt: '2026-08-09T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false }, outcome });
    expect(report.envelope.errors[0]).toMatchObject({ code: 'AGENTIC_STEP_FAILED', details: {
      assertions: 2, passedAssertions: 1, failedAssertions: 1,
      lastFailedAssertion: { check: 'text-visible', expected: 'Text "First" is visible.' },
    } });
    expect(session.operations().filter((operation) => operation.type === 'evaluate-assert')).toHaveLength(3);
  });
  it('TEST-B3 classifies an AI deadline that aborts assertion polling as AI_EXECUTOR_UNAVAILABLE', async () => {
    vi.useFakeTimers();
    try {
      let entered!: () => void;
      const pollingEntered = new Promise<void>((resolve) => { entered = resolve; });
      const fixedClock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0, () => 0);
      const clock = {
        ...fixedClock,
        async sleep(ms: number, signal?: AbortSignal): Promise<void> {
          entered();
          await new Promise<void>((resolve) => setTimeout(resolve, ms));
          signal?.throwIfAborted();
        },
      };
      const session = createFakeBrowserSession(new Map(), { assertOutcome: { passed: false, message: 'Still missing.' } });
      let caughtAbort: unknown;
      let deadlineReason: unknown;
      const executor = createFakeAiExecutor({ async executeAgentic(request) {
        try { await request.controller.evaluateAssert(passingText('Dashboard')); }
        catch (error) {
          caughtAbort = error;
          deadlineReason = request.signal?.reason;
          throw error;
        }
        return { outcome: 'success' };
      } });
      const base = createScenario({ clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)), resolveAiExecutor: async () => executor });
      const deps = { ...base.deps, config: { ...base.deps.config, ai: { ...base.deps.config.ai, timeoutMs: 1_000 } } };
      const testPath = await writePrompt(base.recordingStorage.storage);
      await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()]);
      const pending = run(deps, DEFAULT_OPTIONS);
      await pollingEntered;
      await vi.advanceTimersByTimeAsync(1_000);
      const outcome = await pending;
      await vi.advanceTimersByTimeAsync(100);
      expectAiTimeoutOutcome(outcome, 'recorded-ai');
      expect(deadlineReason).toBeInstanceOf(Error);
      expect(caughtAbort).toBe(deadlineReason);
      expect(session.operations().filter((operation) => operation.type === 'evaluate-assert').length).toBeGreaterThan(0);
    } finally { vi.useRealTimers(); }
  });

  it('TEST-B3 preserves caller interruption while polling an assertion', async () => {
    const interruption = new AbortController();
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0, (ms) => {
      interruption.abort(new Error('Stop the run.'));
      return ms;
    });
    const session = createFakeBrowserSession(new Map(), { assertOutcome: { passed: false, message: 'Still missing.' } });
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      await request.controller.evaluateAssert(passingText('Dashboard'));
      return { outcome: 'success' };
    } });
    const base = createScenario({ signal: interruption.signal, clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)), resolveAiExecutor: async () => executor });
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()]);
    const outcome = await run(base.deps, DEFAULT_OPTIONS);
    expectCallerAbortOutcome(outcome, 'recorded-ai');
    expect(session.operations().filter((operation) => operation.type === 'evaluate-assert')).toHaveLength(1);
  });

  it('TEST-B3 returns a completed passing observation even if interruption fires during it', async () => {
    const interruption = new AbortController();
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
    let calls = 0;
    let observed: boolean | undefined;
    const session = createFakeBrowserSession(new Map(), {
      assertOutcomes: [{ passed: false, message: 'Waiting.' }, { passed: true }],
      onEvaluateAssert: () => { if (++calls === 2) interruption.abort(new Error('Stop after observation.')); },
    });
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      observed = (await request.controller.evaluateAssert(passingText('Dashboard'))).passed;
      return { outcome: 'failure' };
    } });
    const base = createScenario({ signal: interruption.signal, clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)), resolveAiExecutor: async () => executor });
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()]);
    await run(base.deps, DEFAULT_OPTIONS);
    expect(observed).toBe(true);
    expect(calls).toBe(2);
  });
  it('TEST-B11 excludes resolved secret text from explicit-failure report JSON', async () => {
    const secretRef = '{{secrets.AGENTIC_FAILURE_DUMMY}}';
    const secretValue = 'AGENTIC_FAILURE_DUMMY_SECRET_VALUE';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: `Visible text contained ${secretValue}.` },
    });
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
      await request.controller.evaluateAssert(passingText('X'));
      return { outcome: 'failure' };
    } });
    const base = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep('recorded-ai', [secretRef])]);
    const outcome = await run(base.deps, DEFAULT_OPTIONS);
    const report = buildRunReport({ startedAt: '2026-08-09T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false }, outcome });
    expect(report.envelope.errors[0]).toMatchObject({ code: 'AGENTIC_STEP_FAILED' });
    expect(JSON.stringify(report.envelope)).not.toContain(secretValue);
  });
  /*
   * A captured run value can enter the expected text of a failed assertion,
   * where error-detail redaction must replace the materialized value. Checking
   * the browser observation first ensures a broken template expansion cannot
   * make the report appear safe without exercising that redaction.
   */
  it('TEST-B11b redacts a captured run value from failed assertion details', async () => {
    const capturedValue = 'RUN-SENTINEL-VALUE';
    const session = createFakeBrowserSession(liveEntries([EMAIL]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: capturedValue, value: '' }]]),
      assertOutcome: { passed: false, message: 'Welcome was not visible.' },
    });
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      expect(request.allowedRunRefs).toContain('token');
      await request.controller.evaluateAssert({ type: 'assert', check: 'text-visible', text: 'Welcome {{run.token}}' });
      return { outcome: 'failure' };
    } });
    const base = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [
      { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
      aiStep(),
    ], elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }));
    const outcome = await run(base.deps, DEFAULT_OPTIONS);
    expect(session.operations()).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'evaluate-assert', check: expect.objectContaining({ text: `Welcome ${capturedValue}` }) }),
    ]));
    const report = buildRunReport({ startedAt: '2026-08-09T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false }, outcome });
    expect(report.envelope.errors[0]).toMatchObject({ code: 'AGENTIC_STEP_FAILED' });
    expect(report.envelope.errors[0]).toMatchObject({ details: { lastFailedAssertion: { expected: 'Text "Welcome {{run.token}}" is visible.' } } });
    expect(JSON.stringify(report.envelope)).not.toContain(capturedValue);
  });
  it('TEST-B5 returns target rejection before evaluation and without a polling wait', async () => {
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
    const session = createFakeBrowserSession(liveEntries([SUBMIT]));
    vi.spyOn(session, 'resolveGrounded').mockResolvedValue({ kind: 'miss', reason: 'element-not-found' });
    let caught: unknown;
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      try { await request.controller.evaluateAssert({ type: 'assert', check: 'element-visible', element: SUBMIT }); }
      catch (error) { caught = error; }
      return { outcome: 'success' };
    } });
    const base = createScenario({ clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)), resolveAiExecutor: async () => executor });
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()]);
    const outcome = await run(base.deps, DEFAULT_OPTIONS);
    expect(caught).toMatchObject({ tool: 'ambercast_evaluate_assert', reason: 'element-not-found' });
    expect(session.operations().filter((operation) => operation.type === 'evaluate-assert')).toHaveLength(0);
    expect(clock.sleepCalls).toEqual([]);
    expect(outcome.results[0]?.result).toMatchObject({ status: 'error', explanation: 'The AI-directed interaction completed without terminal verification evidence.' });
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'case-aborted', details: {
      reason: 'agentic-no-terminal-evidence', stepId: 'recorded-ai',
    } });
  });

  it('TEST-B5 includes four seconds of binding in the five-second evaluation deadline', async () => {
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
    const observations: number[] = [];
    const session = createFakeBrowserSession(liveEntries([SUBMIT]), {
      assertOutcome: { passed: false, message: 'Still missing.' },
      onEvaluateAssert: () => observations.push(clock.monotonicMs()),
    });
    const bind = session.resolveGrounded.bind(session);
    vi.spyOn(session, 'resolveGrounded').mockImplementation(async (...args) => {
      await clock.sleep(4_000);
      return bind(...args);
    });
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      await request.controller.evaluateAssert({ type: 'assert', check: 'element-visible', element: SUBMIT });
      return { outcome: 'failure' };
    } });
    const base = createScenario({ clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)), resolveAiExecutor: async () => executor });
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()]);
    await run(base.deps, DEFAULT_OPTIONS);
    expect(observations[0]).toBe(4_000);
    expect(observations.at(-1)).toBe(5_000);
    expect(clock.sleepCalls.reduce((sum, ms) => sum + ms, 0)).toBe(5_000);
  });
  it('TEST-B9 classifies explicit failure with completed-call counters and preserves grounding', async () => {
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
    const staleTrace = legacyTrace([], [passingText('Cached')]);
    const session = createFakeBrowserSession(liveEntries([SUBMIT]), { assertOutcomes: [
      { passed: false, message: 'Cached trace missed.' },
      { passed: true }, { passed: false, message: 'Missing A.' }, { passed: false, message: 'Missing B.' },
    ] });
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      await request.controller.perform({ type: 'navigate', url: '/dashboard' });
      try { await request.controller.perform({ type: 'click', element: PASSWORD }); } catch (error) {
        expect(error).toBeInstanceOf(AgenticTargetRejection);
      }
      await request.controller.evaluateAssert(passingText('Present'));
      await request.controller.evaluateAssert(passingText('Missing A'));
      await request.controller.evaluateAssert(passingText('X'));
      return { outcome: 'failure' };
    } });
    const base = createScenario({ clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)), resolveAiExecutor: async () => executor });
    const deps = { ...base.deps, config: { ...base.deps.config, targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: 0 } } } };
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()], aiGrounding(staleTrace));
    const groundingBefore = await base.recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`);
    const outcome = await run(deps, DEFAULT_OPTIONS);
    const report = buildRunReport({ startedAt: '2026-08-09T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false }, outcome });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error', explanation: 'The AI-directed interaction did not complete successfully.',
      steps: [{ id: 'recorded-ai', status: 'error', kind: 'environment' }],
    });
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'agentic-step-failed', exitCode: 3 });
    expect(report.exitCode).toBe(3);
    expect(report.envelope.errors).toEqual([{
      scope: 'case', kind: 'environment', code: 'AGENTIC_STEP_FAILED', caseId: outcome.results[0]!.result.id,
      message: 'The AI-directed interaction did not complete successfully.',
      details: { stepId: 'recorded-ai', actions: 1, assertions: 3, passedAssertions: 1,
        failedAssertions: 2, targetRejections: 1,
        lastFailedAssertion: { check: 'text-visible', expected: 'Text "X" is visible.' } },
    }]);
    expect(await base.recordingStorage.storage.readText(`${TEST_DIR}/login.ambercast.grounding.json`)).toBe(groundingBefore);
  });

  it('TEST-B10 omits the last-failure key when the child declares failure without tools', async () => {
    const executor = createFakeAiExecutor({ async executeAgentic() { return { outcome: 'failure' }; } });
    const base = createScenario({ resolveAiExecutor: async () => executor });
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()]);
    const outcome = await run(base.deps, DEFAULT_OPTIONS);
    const report = buildRunReport({ startedAt: '2026-08-09T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false }, outcome });
    expect(report.envelope.errors[0]).toMatchObject({ code: 'AGENTIC_STEP_FAILED', details: {
      stepId: 'recorded-ai', actions: 0, assertions: 0, passedAssertions: 0, failedAssertions: 0, targetRejections: 0,
    } });
    const failure = report.envelope.errors.find((error) => error.code === 'AGENTIC_STEP_FAILED');
    expect(failure).toBeDefined();
    if (failure?.code === 'AGENTIC_STEP_FAILED') expect(failure.details).not.toHaveProperty('lastFailedAssertion');
  });
  it.each([
    { name: 'TEST-B1 waits for a second passing observation', timeoutMs: 500, outcomes: [{ passed: false, message: 'Waiting.' }, { passed: true }], expected: true, calls: 2, elapsed: 100 },
    { name: 'TEST-B2 samples an always-failing assertion at the deadline', timeoutMs: 300, outcomes: undefined, expected: false, calls: 4, elapsed: 300 },
    { name: 'TEST-B4 performs one observation with a zero timeout', timeoutMs: 0, outcomes: undefined, expected: false, calls: 1, elapsed: 0 },
  ] as const)('$name', async ({ timeoutMs, outcomes, expected, calls, elapsed }) => {
    const clock = createFixedClock(new Date('2026-08-09T00:00:00Z'), 0);
    const observations: number[] = [];
    const session = createFakeBrowserSession(new Map(), {
      ...(outcomes === undefined ? { assertOutcome: { passed: false, message: 'Waiting.' } } : { assertOutcomes: outcomes }),
      onEvaluateAssert: () => observations.push(clock.monotonicMs()),
    });
    let observed: boolean | undefined;
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        observed = (await request.controller.evaluateAssert(passingText('Dashboard'))).passed;
        return { outcome: 'failure' };
      },
    });
    const base = createScenario({ clock, uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)), resolveAiExecutor: async () => executor });
    const deps = { ...base.deps, config: { ...base.deps.config, targets: { web: { ...RESOLVED_TARGETS.web, resolveTimeoutMs: timeoutMs } } } };
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()]);
    await run(deps, DEFAULT_OPTIONS);
    expect(observed).toBe(expected);
    expect(observations).toHaveLength(calls);
    expect(observations.at(-1)).toBe(elapsed);
    expect(clock.sleepCalls.reduce((sum, value) => sum + value, 0)).toBe(elapsed);
  });
  it('writes a trace with a single trailing passed assertion and retains earlier actions as events', async () => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'navigate', url: '/settings' });
        await request.controller.evaluateAssert(passingText('Settings'), 'dashboard-reached');
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    await expect(run(deps, DEFAULT_OPTIONS)).resolves.toMatchObject({
      results: [{ result: { status: 'passed' } }],
    });

    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual(aiGrounding(coveredTrace(
      [{ type: 'navigate', url: '/settings' }],
      [passingText('Settings')],
    )));
  });

  it('writes every final passed assertion as verification when the trailing run has length greater than one', async () => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'navigate', url: '/dashboard' });
        await request.controller.evaluateAssert(passingText('Dashboard'), 'credentials-submitted');
        await request.controller.evaluateAssert(passingText('Signed in as Ari'), 'dashboard-reached');
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{
      id: 'recorded-ai',
      kind: 'ai',
      instruction: 'Complete sign-in and reach the dashboard.',
      instructionCoverage: [
        {
          id: 'credentials-submitted',
          kind: 'success',
          sourceSpan: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 32 },
        },
        {
          id: 'dashboard-reached',
          kind: 'success',
          sourceSpan: { startLine: 3, startColumn: 34, endLine: 3, endColumn: 56 },
        },
      ],
    } as unknown as TestStep]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual(aiGrounding(coveredTrace(
      [{ type: 'navigate', url: '/dashboard' }],
      [passingText('Dashboard'), passingText('Signed in as Ari')],
      { 'credentials-submitted': 0, 'dashboard-reached': 1 },
    )));
  });

  it.each([
    [
      'an action',
      async (request: AiAgenticRequest) => request.controller.perform({ type: 'press', element: SUBMIT, key: 'Enter' }),
      [{ passed: true }, { passed: true }] as const,
      [
        { type: 'navigate', url: '/dashboard' },
        passingText('Earlier dashboard'),
        { type: 'press', element: SUBMIT, key: 'Enter' },
      ] as const,
    ],
    [
      'a snapshot',
      async (request: AiAgenticRequest) => request.controller.snapshotForResolution(),
      [{ passed: true }, { passed: true }] as const,
      [{ type: 'navigate', url: '/dashboard' }, passingText('Earlier dashboard')] as const,
    ],
    ['a failed assertion', async (request: AiAgenticRequest) => request.controller.evaluateAssert(passingText('Intermediate miss')), [
      { passed: true },
      { passed: false, message: 'Intermediate miss.' },
      { passed: true },
    ] as const, [{ type: 'navigate', url: '/dashboard' }, passingText('Earlier dashboard')] as const],
  ] as const)('resets a passed-assert run after %s and retains only the later terminal assertion as verification', async (_description, interrupt, assertOutcomes, expectedEvents) => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT], FINGERPRINT), { assertOutcomes });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'navigate', url: '/dashboard' });
        await request.controller.evaluateAssert(passingText('Earlier dashboard'));
        await interrupt(request);
        await request.controller.evaluateAssert(passingText('Terminal dashboard'), 'dashboard-reached');
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(withSingleAssertionObservation(deps), DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual(aiGrounding(coveredTrace(
      expectedEvents,
      [passingText('Terminal dashboard')],
    )));
  });

  it.each([
    ['a perform after an earlier passed assertion', async (request: AiAgenticRequest) => {
      await request.controller.perform({ type: 'navigate', url: '/dashboard' });
      await request.controller.evaluateAssert(passingText('Dashboard'));
      await request.controller.perform({ type: 'press', element: SUBMIT, key: 'Enter' });
    }],
    ['only a bare perform', async (request: AiAgenticRequest) => {
      await request.controller.perform({ type: 'navigate', url: '/dashboard' });
    }],
    ['zero observations', async () => undefined],
  ] as const)('rejects a nominal agentic success with %s instead of writing grounding', async (description, script) => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await script(request);
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    if (description === 'a perform after an earlier passed assertion') {
      expect(outcome.results[0]?.error).toMatchObject({
        kind: 'agentic-step-failed', exitCode: 3,
        details: expect.objectContaining({ stepId: 'recorded-ai', targetRejections: 1 }),
      });
      expect(outcome.results[0]?.result).toMatchObject({
        status: 'error',
        explanation: 'The AI-directed interaction was rejected by a browser target it could not resolve (ambercast_perform: element-not-found).',
        steps: [{ id: 'recorded-ai', status: 'error', kind: 'environment' }],
      });
    } else {
      expect(outcome.results[0]?.error).toMatchObject({ kind: 'case-aborted', exitCode: 3, details: {
        reason: 'agentic-no-terminal-evidence', stepId: 'recorded-ai',
      } });
    }
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [{ id: 'recorded-ai', status: 'error', kind: 'environment' }],
    });
    const report = buildRunReport({
      startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome,
    });
    expect(report.exitCode).toBe(3);
    if (description === 'a perform after an earlier passed assertion') {
      expect(report.envelope.errors).toEqual([{
        scope: 'case', kind: 'environment', code: 'AGENTIC_STEP_FAILED',
        caseId: outcome.results[0]!.result.id,
        message: outcome.results[0]!.result.explanation,
        details: {
          actions: 1, assertions: 1, failedAssertions: 0, passedAssertions: 1,
          stepId: 'recorded-ai', targetRejections: 1,
        },
      }]);
    } else {
      expect(report.envelope.errors).toEqual([{
        scope: 'case', kind: 'environment', code: 'CASE_ABORTED',
        caseId: outcome.results[0]!.result.id,
        message: outcome.results[0]!.result.explanation,
        details: { reason: 'agentic-no-terminal-evidence', stepId: 'recorded-ai' },
      }]);
    }
    assertDiagnosable(report.envelope);
    expect(recordingStorage.writes).toEqual([]);
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual({});
  });

  it.each([
    ['agentic-coverage-inexact', async (request: InstructionCoveredAiAgenticRequest) => {
      await request.controller.evaluateAssert(passingText('Dashboard'), 'unlisted-criterion');
    }, 'The AI-directed interaction did not provide exact terminal criterion coverage.'],
    ['agentic-proof-invalid', async (request: InstructionCoveredAiAgenticRequest) => {
      await request.controller.evaluateAssert(passingText('Dashboard'));
      await request.controller.perform({ type: 'navigate', url: '/dashboard' });
      await request.controller.evaluateAssert(passingText('Dashboard'), 'dashboard-reached');
    }, 'The AI-directed interaction produced invalid terminal verification proof.'],
  ] as const)('TEST-1 reports %s for an agentic terminal contract failure', async (reason, script, explanation) => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor({ async executeAgentic(request) {
      await script(request);
      return { outcome: 'success' };
    } });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const report = buildRunReport({
      startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome,
    });

    expect(outcome.results[0]?.result).toMatchObject({ status: 'error', explanation });
    expect(report.exitCode).toBe(3);
    expect(report.envelope.errors).toEqual([{
      scope: 'case', kind: 'environment', code: 'CASE_ABORTED',
      caseId: outcome.results[0]!.result.id, message: explanation,
      details: { reason, stepId: 'recorded-ai' },
    }]);
    assertDiagnosable(report.envelope);
  });

  describe('TEST-12 rejection barrier', () => {
    async function runAfterRecoverableRejection(
      after: (request: InstructionCoveredAiAgenticRequest) => Promise<void>,
      options: { readonly before?: (request: AiAgenticRequest) => Promise<void>; readonly fallback?: boolean; readonly assertOutcomes?: FakeBrowserSessionOptions['assertOutcomes'] } = {},
    ) {
      const session = createFakeBrowserSession(
        liveEntries([SUBMIT]),
        options.assertOutcomes === undefined ? {} : { assertOutcomes: options.assertOutcomes },
      );
      vi.spyOn(session, 'perform').mockRejectedValue(new AgenticTargetRejection('ambercast_perform', 'element-not-found'));
      const executor = createFakeAiExecutor({
        async executeAgentic(request) {
          if (options.before !== undefined) await options.before(request);
          try {
            await request.controller.perform({ type: 'press', element: SUBMIT, key: 'Enter' });
          } catch {
            // The recoverable controller error is intentionally handled by the provider script.
          }
          await after(request);
          return { outcome: 'success' };
        },
      });
      const { deps, recordingStorage } = createScenario({
        uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
        resolveAiExecutor: async () => executor,
      });
      const testPath = await writePrompt(recordingStorage.storage);
      const prior = options.fallback ? aiGrounding(legacyTrace([], [passingText('Cached trace')])) : {};
      await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()], prior);
      return { outcome: await run(withSingleAssertionObservation(deps), DEFAULT_OPTIONS), storage: recordingStorage.storage, testPath };
    }

    it('a: rejects success after a passing assertion and target rejection without changing grounding', async () => {
      const { outcome, storage, testPath } = await runAfterRecoverableRejection(
        async () => undefined,
        { before: (request) => request.controller.evaluateAssert(passingText('Dashboard')).then(() => undefined) },
      );
      expect(outcome.results[0]?.result.explanation).toBe('The AI-directed interaction completed without terminal verification evidence.');
      expect(outcome.results[0]?.error).toMatchObject({ kind: 'case-aborted', details: {
        reason: 'agentic-no-terminal-evidence', stepId: 'recorded-ai',
      } });
      expect((await readGrounding(storage, testPath)).entries).toEqual({});
    });

    it('b: preserves fallback grounding after a rejection followed by snapshot', async () => {
      const { outcome, storage, testPath } = await runAfterRecoverableRejection(
        (request) => request.controller.snapshotForResolution().then(() => undefined),
        { fallback: true, assertOutcomes: [{ passed: false, message: 'Cached trace missed.' }] },
      );
      expect(outcome.results[0]?.result.explanation).toBe('The AI-directed interaction completed without terminal verification evidence.');
      expect(outcome.results[0]?.error).toMatchObject({ kind: 'case-aborted', details: {
        reason: 'agentic-no-terminal-evidence', stepId: 'recorded-ai',
      } });
      expect((await readGrounding(storage, testPath)).entries).toEqual(aiGrounding(legacyTrace([], [passingText('Cached trace')])));
    });

    it('c: rejects success after a rejection followed by a failed assertion', async () => {
      const { outcome } = await runAfterRecoverableRejection(
        (request) => request.controller.evaluateAssert(passingText('Not yet visible')).then(() => undefined),
        { assertOutcomes: [{ passed: false, message: 'Not yet visible.' }] },
      );
      expect(outcome.results[0]?.result.explanation).toBe('The AI-directed interaction completed without terminal verification evidence.');
      expect(outcome.results[0]?.error).toMatchObject({ kind: 'case-aborted', details: {
        reason: 'agentic-no-terminal-evidence', stepId: 'recorded-ai',
      } });
    });

    it('d: clears the barrier only after a new tagged passing assertion and records its trace', async () => {
      const { outcome, storage, testPath } = await runAfterRecoverableRejection(
        (request) => request.controller.evaluateAssert(passingText('Dashboard'), 'dashboard-reached').then(() => undefined),
      );
      expect(outcome.results[0]?.result.status).toBe('passed');
      expect((await readGrounding(storage, testPath)).entries).toEqual(aiGrounding(coveredTrace([], [passingText('Dashboard')])));
    });
  });

  it.each([
    ['a terminal snapshot', async (request: AiAgenticRequest) => request.controller.snapshotForResolution()],
    ['a terminal failed assertion', async (request: AiAgenticRequest) => request.controller.evaluateAssert(passingText('Not yet visible'))],
  ] as const)('allows %s on a cold start without writing an empty grounding entry', async (_description, terminalObservation) => {
    const session = createFakeBrowserSession(new Map(), {
      assertOutcome: { passed: false, message: 'Not yet visible.' },
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await terminalObservation(request);
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(recordingStorage.writes).toEqual([]);
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual({});
  });

  it.each([
    ['a terminal snapshot', async (request: AiAgenticRequest) => request.controller.snapshotForResolution(), [{ passed: false, message: 'Cached trace missed.' }] as const],
    ['a terminal failed assertion', async (request: AiAgenticRequest) => request.controller.evaluateAssert(passingText('Fresh miss')), [
      { passed: false, message: 'Cached trace missed.' },
      { passed: false, message: 'Fresh miss.' },
    ] as const],
  ] as const)('deletes a stale replay trace when fallback ends with %s and no new replayable trace', async (_description, terminalObservation, assertOutcomes) => {
    const staleTrace = legacyTrace([], [passingText('Cached trace')]);
    const session = createFakeBrowserSession(new Map(), { assertOutcomes });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await terminalObservation(request);
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()], aiGrounding(staleTrace));
    recordingStorage.writes.length = 0;

    const outcome = await run(withSingleAssertionObservation(deps), DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(recordingStorage.writes).toHaveLength(1);
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual({});
  });

  it('overwrites a behavioral-miss trace with fresh terminal verification rather than merging journals', async () => {
    const staleTrace = coveredTrace([{ type: 'navigate', url: '/stale' }], [passingText('Stale')]);
    const session = createFakeBrowserSession(new Map(), { assertOutcomes: [
      { passed: false, message: 'Stale trace missed.' },
      { passed: true },
    ] });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'navigate', url: '/fresh' });
        await request.controller.evaluateAssert(passingText('Fresh'), 'dashboard-reached');
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()], aiGrounding(staleTrace));

    await expect(run(withSingleAssertionObservation(deps), DEFAULT_OPTIONS)).resolves.toMatchObject({ results: [{ result: { status: 'passed' } }] });

    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual(aiGrounding(coveredTrace(
      [{ type: 'navigate', url: '/fresh' }],
      [passingText('Fresh')],
    )));
  });

  it.each([
    ['a provider outcome of failure', async (_request: AiAgenticRequest) => ({ outcome: 'failure' as const })],
    ['a provider rejection', async () => {
      throw new Error('The provider transport disconnected.');
    }],
    ['cancellation after partial observations', async (request: AiAgenticRequest, controller: AbortController) => {
      controller.abort(new Error('Stop the agentic call.'));
      return { outcome: 'success' as const };
    }],
  ] as const)('discards partial journal observations and leaves prior grounding untouched after %s', async (_description, finish) => {
    const staleTrace = coveredTrace([], [passingText('Cached trace')]);
    const abortController = new AbortController();
    const session = createFakeBrowserSession(new Map(), { assertOutcomes: [
      { passed: false, message: 'Cached trace missed.' },
      { passed: true },
    ] });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'navigate', url: '/partial' });
        await request.controller.evaluateAssert(passingText('Partial success'));
        return finish(request, abortController);
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
      signal: abortController.signal,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()], aiGrounding(staleTrace));
    recordingStorage.writes.length = 0;

    const outcome = await run(withSingleAssertionObservation(deps), DEFAULT_OPTIONS);

    // SPEC-16: an explicit cancellation ends the case as interrupted.
    expect(outcome.results[0]?.result.status).toBe('error');
    expect(recordingStorage.writes).toEqual([]);
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual(aiGrounding(staleTrace));
  });
});

describe('run deterministic redaction boundary', () => {
  it('TEST-B14 keeps child stderr in DEBUG event only, out of reports and persisted run artifacts', async () => {
    const stderrValue = 'PRIVATE_CHILD_STDERR_CONTENT';
    const childError = new Error('Agentic provider did not complete successfully.');
    Object.defineProperty(childError, 'childProcess', {
      value: { exitCode: 1, signal: null, stderr: stderrValue }, enumerable: false,
    });
    const executor = createFakeAiExecutor({ async executeAgentic() { throw childError; } });
    const base = createScenario({ resolveAiExecutor: async () => executor });
    const testPath = await writePrompt(base.recordingStorage.storage);
    await seedFreshArtifacts(base.recordingStorage.storage, testPath, [aiStep()]);
    const outcome = await run(base.deps, DEFAULT_OPTIONS);
    const report = buildRunReport({ startedAt: '2026-08-09T00:00:00Z', durationMs: 0, options: { allowEmpty: false, list: false }, outcome });
    expect(base.events.emitted()).toContainEqual(expect.objectContaining({
      type: 'unclassified-rejection', childProcess: { exitCode: 1, signal: null, stderrTail: stderrValue },
    }));
    expect(JSON.stringify(report.envelope)).not.toContain(stderrValue);
    expect(JSON.stringify(base.recordingStorage.writes)).not.toContain(stderrValue);
  });
  it('TEST-B14 redacts before truncating child stderr at a 2,000-code-point boundary', () => {
    const secretRef = '{{secrets.X}}';
    const secretValue = 'A123456789B123456789C123456789';
    const rawStderr = 'A'.repeat(990) + secretValue + '😀' + 'B'.repeat(1979);
    expect([...rawStderr]).toHaveLength(3_000);
    const error = new Error('Child process failed.');
    Object.defineProperty(error, 'childProcess', {
      value: { exitCode: 1, signal: null, stderr: rawStderr }, enumerable: false,
    });
    const event = buildUnclassifiedRejectionEvent(
      `${TEST_DIR}/login.test.md`, aiStep(), error,
      new Map([[secretRef, new Set([secretValue])]]), new Map(),
    );
    expect(event).toMatchObject({
      type: 'unclassified-rejection',
      childProcess: { exitCode: 1, signal: null, stderrTail: 'A'.repeat(7) + secretRef + '😀' + 'B'.repeat(1979) },
    });
    expect(JSON.stringify(event)).not.toContain(secretValue);
    expect(JSON.stringify(error)).not.toContain(rawStderr);
  });
  it('TEST-B14 keeps a surrogate pair intact at the 2,000-code-point stderr cut', () => {
    const rawStderr = 'A'.repeat(1_000) + '😀' + 'B'.repeat(1_999);
    expect([...rawStderr]).toHaveLength(3_000);
    const error = new Error('Child process failed.');
    Object.defineProperty(error, 'childProcess', {
      value: { exitCode: 1, signal: null, stderr: rawStderr }, enumerable: false,
    });
    const event = buildUnclassifiedRejectionEvent(
      `${TEST_DIR}/login.test.md`, aiStep(), error, new Map(), new Map(),
    );
    expect(event).toMatchObject({ childProcess: {
      stderrTail: '😀' + 'B'.repeat(1_999),
    } });
    const childProcess = (event as unknown as { childProcess?: { stderrTail: string } }).childProcess;
    expect(childProcess).toBeDefined();
    if (childProcess !== undefined) {
      expect([...childProcess.stderrTail]).toHaveLength(2_000);
      expect(childProcess.stderrTail.charCodeAt(0)).toBe(0xd83d);
      expect(childProcess.stderrTail.charCodeAt(1)).toBe(0xde00);
    }
  });
  const passwordSnapshot = {
    accessibilityTree: { role: 'root', name: '', children: [{ role: 'textbox', name: 'Password', children: [] }] },
    screenshot: new Uint8Array(),
  };
  it('redacts a path-A fill-secret value from a later text-equals assertion failure', async () => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY_PATH_A}}';
    const secretValue = 'AMBERCAST_SECRET_DUMMY_PATH_A_VALUE';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: `The visible account is ${secretValue}.` },
      snapshot: passwordSnapshot,
      captureValues: new Map([[elementRefKey(PASSWORD), { text: `The visible account is ${secretValue}.`, value: '' }]]),
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-path-a-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'assert-path-a-account', kind: 'assert', check: 'text-equals', target: PASSWORD, intent: PASSWORD_QUOTED_INTENT, text: 'Signed in' },
    ], elementGrounding(['fill-path-a-secret', 'assert-path-a-account'], {}, FINGERPRINT, intentDigestsFor([
      { id: 'fill-path-a-secret', kind: 'action', action: 'fill-secret', intent: PASSWORD_INTENT, secretRef },
    ])));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({
      status: 'failed',
      explanation: `The visible account is ${secretRef}.`,
      steps: [
        { id: 'fill-path-a-secret', status: 'passed' },
        { id: 'assert-path-a-account', status: 'failed', kind: 'assertion' },
      ],
    });
  });

  it('redacts a deterministic IntegrityViolationError from both the case result and rendered report', async () => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY_INTEGRITY}}';
    const secretValue = 'AMBERCAST_SECRET_DUMMY_INTEGRITY_VALUE';
    const rawMessage = `Deterministic action rejected ${secretValue}.`;
    const redactedMessage = `Deterministic action rejected ${secretRef}.`;
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onPerform(action) {
        if (action.type === 'navigate') {
          throw new IntegrityViolationError(rawMessage, {
            materializedSecret: secretValue,
            observed: [secretValue],
          }, {
            cause: new Error(`Underlying browser diagnostic contains ${secretValue}.`),
          });
        }
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-integrity-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'throw-integrity-error', kind: 'action', action: 'navigate', url: '/dashboard' },
    ], elementGrounding(['fill-integrity-secret'], {}, FINGERPRINT, intentDigestsFor([
      { id: 'fill-integrity-secret', kind: 'action', action: 'fill-secret', intent: PASSWORD_INTENT, secretRef },
    ])));

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const caseOutcome = outcome.results[0];
    const report = buildRunReport({
      startedAt: '2026-08-10T00:00:00Z',
      durationMs: 0,
      options: { allowEmpty: false, list: false },
      outcome,
    });

    expect({
      explanation: caseOutcome?.result.explanation,
      errorMessage: caseOutcome?.error?.message,
      reportMessage: report.envelope.errors[0]?.message,
      details: caseOutcome?.error?.details,
      cause: caseOutcome?.error?.cause,
    }).toStrictEqual({
      explanation: redactedMessage,
      errorMessage: redactedMessage,
      reportMessage: redactedMessage,
      details: { materializedSecret: secretRef, observed: [secretRef] },
      cause: undefined,
    });
  });

  it('omits a function-valued detail before its own toJSON can serialize a resolved secret', async () => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY_UNSUPPORTED_DETAIL}}';
    const secretValue = 'AMBERCAST_SECRET_DUMMY_UNSUPPORTED_DETAIL_VALUE';
    const unsupportedValue = Object.assign(
      () => undefined,
      { toJSON: () => secretValue },
    );
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onPerform(action) {
        if (action.type === 'navigate') {
          throw new IntegrityViolationError('Deterministic action rejected an unsupported diagnostic value.', {
            unsupportedValue,
          });
        }
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-unsupported-detail-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'throw-unsupported-detail-error', kind: 'action', action: 'navigate', url: '/dashboard' },
    ], elementGrounding(['fill-unsupported-detail-secret'], {}, FINGERPRINT, intentDigestsFor([
      { id: 'fill-unsupported-detail-secret', kind: 'action', action: 'fill-secret', intent: PASSWORD_INTENT, secretRef },
    ])));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error?.details).toStrictEqual({
      unsupportedValue: '[unsupported-value-omitted]',
    });
    expect(JSON.stringify(outcome.results[0])).not.toContain(secretValue);
  });

  it('omits a cyclic detail reference without throwing while classifying the error', async () => {
    const cyclicDetails: Record<string, unknown> = {};
    cyclicDetails.self = cyclicDetails;
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onPerform(action) {
        if (action.type === 'navigate') {
          throw new IntegrityViolationError('Deterministic action rejected cyclic diagnostics.', cyclicDetails);
        }
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'throw-cyclic-detail-error', kind: 'action', action: 'navigate', url: '/dashboard' },
    ], elementGrounding([]));

    const runOutcome = run(deps, DEFAULT_OPTIONS);

    await expect(runOutcome).resolves.toMatchObject({
      results: [{ result: { status: 'error' } }],
    });
    const outcome = await runOutcome;
    expect(outcome.results[0]?.error?.details).toStrictEqual({
      self: '[unsupported-value-omitted]',
    });
  });

  it('omits details beyond the defensive redaction-depth limit without throwing', async () => {
    const deeplyNestedDetails: Record<string, unknown> = {};
    let current: Record<string, unknown> | unknown[] = deeplyNestedDetails;
    for (let depth = 0; depth < 25; depth += 1) {
      const next: Record<string, unknown> | unknown[] = depth % 2 === 0 ? {} : [];
      if (Array.isArray(current)) {
        current.push(next);
      } else {
        current.child = next;
      }
      current = next;
    }

    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onPerform(action) {
        if (action.type === 'navigate') {
          throw new IntegrityViolationError('Deterministic action rejected deeply nested diagnostics.', deeplyNestedDetails);
        }
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'throw-deep-detail-error', kind: 'action', action: 'navigate', url: '/dashboard' },
    ], elementGrounding([]));

    const runOutcome = run(deps, DEFAULT_OPTIONS);

    await expect(runOutcome).resolves.toMatchObject({
      results: [{ result: { status: 'error' } }],
    });
    const outcome = await runOutcome;
    let redactedDetail: unknown = outcome.results[0]?.error?.details;
    for (let depth = 0; depth <= 20; depth += 1) {
      expect(redactedDetail).toBeTypeOf('object');
      redactedDetail = Array.isArray(redactedDetail)
        ? redactedDetail[0]
        : (redactedDetail as Record<string, unknown>).child;
    }
    expect(redactedDetail).toBe('[unsupported-value-omitted]');
  });

  it('retains the fixed generic explanation for a plain deterministic Error without inspecting its secret-bearing message', async () => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY_GENERIC}}';
    const secretValue = 'AMBERCAST_SECRET_DUMMY_GENERIC_VALUE';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onPerform(action) {
        if (action.type === 'navigate') {
          throw Object.assign(new Error(`Plain browser error exposed ${secretValue}.`), { name: secretValue });
        }
      },
    });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-generic-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'throw-generic-error', kind: 'action', action: 'navigate', url: '/dashboard' },
    ], elementGrounding(['fill-generic-secret'], {}, FINGERPRINT, intentDigestsFor([
      { id: 'fill-generic-secret', kind: 'action', action: 'fill-secret', intent: PASSWORD_INTENT, secretRef },
    ])));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]).toMatchObject({
      result: {
        status: 'error',
        explanation: 'The browser session could not complete this case and no deterministic fallback is available (Error).',
      },
    });
    expect(outcome.results[0]?.error).toBeInstanceOf(UnexpectedCrashError);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'unexpected-crash', exitCode: 3 });
    expect(outcome.results[0]?.result.explanation).not.toContain(secretValue);
    const report = buildRunReport({
      startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome,
    });
    expect(report.exitCode).toBe(3);
    expect(report.envelope.errors).toEqual([expect.objectContaining({
      scope: 'case', kind: 'environment', code: 'UNEXPECTED_CRASH',
      caseId: outcome.results[0]!.result.id,
      details: { cause: { name: 'Error' } },
    })]);
    assertDiagnosable(report.envelope);
    const artifacts = await collectStorageArtifacts(recordingStorage.storage, [
      deps.layout.runsDirFor(testPath, deps.runId),
      deps.layout.planPathFor(testPath),
      deps.layout.groundingPathFor(testPath),
    ]);
    const eventArtifact = { path: 'events.json', bytes: new TextEncoder().encode(JSON.stringify(events.emitted())) };
    assertNoSecretDisclosure({ secrets: { browserError: secretValue }, report: report.envelope, artifacts: [...artifacts, eventArtifact] });
    assertNoSecretDisclosure({ secrets: { caseOutcome: secretValue }, report: outcome });
    const rejection = events.emitted().find((event) => event.type === 'unclassified-rejection');
    expect(rejection).toMatchObject({
      type: 'unclassified-rejection', file: `${TEST_DIR}/login.test.md`, stepId: 'throw-generic-error',
      name: 'Error', message: `Plain browser error exposed ${secretRef}.`,
    });
    expect(rejection).toMatchObject({ stack: expect.stringContaining(secretRef) });
    expect(JSON.stringify(rejection)).not.toContain(secretValue);
  });

  it.each([
    ['TimeoutError', new (class TimeoutError extends Error { constructor() { super('timeout'); this.name = 'TimeoutError'; } })(), 'TimeoutError', 'timeout'],
    ['disallowed FooError', new (class FooError extends Error { constructor() { super('foo'); this.name = 'FooError'; } })(), 'Error', 'foo'],
    ['empty Error name', Object.assign(new Error('empty'), { name: '' }), 'Error', 'empty'],
    ['non-Error throw', 'string', 'Error', 'string'],
    ['hostile message getter', Object.create(null, { name: { value: 'FooError' }, message: { get() { throw new Error('hostile'); } } }), 'Error', 'unavailable'],
  ] as const)('TEST-7 projects %s to a safe generic explanation and diagnostic event', async (_label, thrown, projectedName, message) => {
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      onPerform(action) {
        if (action.type === 'navigate') throw thrown;
      },
    });
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'throw-derived-generic-error', kind: 'action', action: 'navigate', url: '/dashboard' },
    ], elementGrounding([]));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.explanation).toBe(
      `The browser session could not complete this case and no deterministic fallback is available (${projectedName}).`,
    );
    expect(events.emitted()).toContainEqual(expect.objectContaining({
      type: 'unclassified-rejection', stepId: 'throw-derived-generic-error', name: projectedName, message,
    }));
    const report = buildRunReport({
      startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome,
    });
    expect(report.exitCode).toBe(3);
    expect(report.envelope.errors).toEqual([expect.objectContaining({
      scope: 'case', kind: 'environment', code: 'UNEXPECTED_CRASH',
      caseId: outcome.results[0]!.result.id,
      details: { cause: { name: projectedName } },
    })]);
    assertDiagnosable(report.envelope);
  });

  it('retains rotating path-A and first-pipeline secret values for a second independent AI pipeline', async () => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY_ROTATING_ACROSS_PIPELINES}}';
    const secretValues = [
      'AMBERCAST_SECRET_DUMMY_ROTATING_ACROSS_PIPELINES_FIRST_VALUE',
      'AMBERCAST_SECRET_DUMMY_ROTATING_ACROSS_PIPELINES_SECOND_VALUE',
    ] as const;
    let resolutionIndex = 0;
    const resolve = vi.fn((ref: string) => {
      expect(ref).toBe(secretRef);
      const value = secretValues[resolutionIndex];
      resolutionIndex += 1;
      return value;
    });
    let secondPipelineDiagnostic: string | undefined;
    let agenticInvocation = 0;
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      snapshot: passwordSnapshot,
      captureValues: new Map([[elementRefKey(PASSWORD), {
        text: `The final deterministic assertion observed ${secretValues[0]} before ${secretValues[1]}.`, value: '',
      }]]),
      assertOutcomes: [
        { passed: true, message: 'The first AI pipeline completed.' },
        {
          passed: true,
          message: `The second AI pipeline observed ${secretValues[0]} before ${secretValues[1]}.`,
        },
        {
          passed: false,
          message: `The final deterministic assertion observed ${secretValues[0]} before ${secretValues[1]}.`,
        },
      ],
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        if (agenticInvocation === 0) {
          agenticInvocation += 1;
          await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
          await evaluateTerminalAssert(request, passingText('First AI pipeline verification'));
          return { outcome: 'success' };
        }

        if (agenticInvocation === 1) {
          agenticInvocation += 1;
          const outcome = await evaluateTerminalAssert(request, passingText('Second AI pipeline diagnostic'));
          secondPipelineDiagnostic = outcome.message;
          return { outcome: 'success' };
        }

        throw new Error('The scenario permits exactly two agentic executions.');
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: { resolve },
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-path-a-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      aiStep('resolve-rotated-secret', [secretRef]),
      aiStep('observe-rotated-secrets'),
      // SPEC-17: keep this diagnostic fixture to its first failed observation.
      { id: 'assert-after-pipelines', kind: 'assert', check: 'text-equals', target: PASSWORD, intent: PASSWORD_QUOTED_INTENT, text: 'Signed in', timeoutMs: 0 },
    ], elementGrounding(['fill-path-a-secret', 'assert-after-pipelines'], {}, FINGERPRINT, intentDigestsFor([
      { id: 'fill-path-a-secret', kind: 'action', action: 'fill-secret', intent: PASSWORD_INTENT, secretRef },
    ])));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(executor.agenticRequests).toHaveLength(2);
    expect(executor.agenticRequests[0]?.controller).not.toBe(executor.agenticRequests[1]?.controller);
    expect(secondPipelineDiagnostic).toBe(`The second AI pipeline observed ${secretRef} before ${secretRef}.`);
    expect(outcome.results[0]?.result.explanation).toBe(`The final deterministic assertion observed ${secretRef} before ${secretRef}.`);
  });

  it('retains a trace-replay secret for a later deterministic assertion failure', async () => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY_TRACE_REPLAY}}';
    const secretValue = 'AMBERCAST_SECRET_DUMMY_TRACE_REPLAY_VALUE';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      snapshot: passwordSnapshot,
      captureValues: new Map([[elementRefKey(PASSWORD), { text: `Later deterministic observation contains ${secretValue}.`, value: '' }]]),
      assertOutcomes: [
        { passed: true, message: 'Cached trace verification passed.' },
        { passed: false, message: `Later deterministic observation contains ${secretValue}.` },
      ],
    });
    const { deps, recordingStorage, resolveAiExecutor } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', QUOTED_PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      aiStep('replay-secret-trace', [secretRef]),
      { id: 'assert-after-trace-replay', kind: 'assert', check: 'text-equals', target: PASSWORD, intent: PASSWORD_QUOTED_INTENT, text: 'Signed in', timeoutMs: 0 },
    ], {
      'replay-secret-trace': {
        kind: 'ai',
        trace: coveredTrace(
          [{ type: 'fill-secret', element: PASSWORD, secretRef }],
          [passingText('Cached trace verification')],
        ),
      },
      ...elementGrounding(['assert-after-trace-replay']),
    });

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(outcome.results[0]?.result.explanation).toBe(`Later deterministic observation contains ${secretRef}.`);
  });
});

describe('run agentic materialization boundary', () => {
  it('redacts secret and run values from an agentic resolution snapshot and omits screenshot bytes', async () => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY_SNAPSHOT}}';
    const secretValue = 'AMBERCAST_SECRET_DUMMY_SNAPSHOT_VALUE';
    const runValue = 'RUN_SNAPSHOT_VALUE';
    const snapshot = {
      accessibilityTree: {
        role: 'document',
        [`Secret label ${secretValue}`]: {
          name: `Visible ${secretValue} beside ${runValue}.`,
          children: [{
            role: 'text',
            name: 'Public content',
            count: 3,
            checked: false,
            nested: { empty: '', enabled: true },
          }],
        },
      },
      screenshot: new Uint8Array([4, 5, 6]),
    };
    let resolutionSnapshot: Awaited<ReturnType<AiAgenticRequest['controller']['snapshotForResolution']>> | undefined;
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: runValue, value: '' }]]),
      snapshot,
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        resolutionSnapshot = await request.controller.snapshotForResolution();
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
      aiStep('agentic-snapshot', [secretRef]),
    ], elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    if (resolutionSnapshot === undefined) {
      throw new Error('The agentic executor did not receive a resolution snapshot.');
    }
    expect(resolutionSnapshot).toStrictEqual({
      accessibilityTree: {
        role: 'document',
        [`Secret label ${secretRef}`]: {
          name: `Visible ${secretRef} beside {{run.token}}.`,
          children: [{
            role: 'text',
            name: 'Public content',
            count: 3,
            checked: false,
            nested: { empty: '', enabled: true },
          }],
        },
      },
    });
  });

  it('redacts overlapping secret and run values from grounding, results, errors, details, and events after proving each surface is populated', async () => {
    const secretRef = '{{secrets.auth.token}}';
    const secretValue = 'SECRET-RUN-SENTINEL';
    const runValue = 'RUN-SENTINEL';
    let adapterMessage: string | undefined;
    const successfulSession = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: runValue, value: '' }]]),
      assertOutcome: { passed: true, message: `Observed ${secretValue} beside ${runValue}.` },
    });
    const successfulExecutor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        const assertion = await evaluateTerminalAssert(request, {
          type: 'assert',
          check: 'text-visible',
          text: '{{run.token}}',
        });
        adapterMessage = assertion.message;
        return { outcome: 'success' };
      },
    });
    const successful = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => successfulSession)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => successfulExecutor,
    });
    const successfulPath = await writePrompt(
      successful.recordingStorage.storage,
      'login.test.md',
      PROMPT,
    );
    await seedFreshArtifacts(successful.recordingStorage.storage, successfulPath, [
      { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
      aiStep('recorded-ai', [secretRef]),
    ], elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }));

    const successfulOutcome = await run(successful.deps, DEFAULT_OPTIONS);
    const successfulGroundingText = await successful.recordingStorage.storage.readText(
      `${TEST_DIR}/login.ambercast.grounding.json`,
    );

    expect((await readGrounding(successful.recordingStorage.storage, successfulPath)).entries['recorded-ai']).toMatchObject({
      kind: 'ai',
      trace: {
        events: [{ type: 'fill-secret', secretRef }],
        verification: [passingText('{{run.token}}')],
        verificationCoverage: { 'dashboard-reached': 0 },
      },
    });
    expect(adapterMessage).toBe(`Observed ${secretRef} beside {{run.token}}.`);
    expect(successfulOutcome.results[0]?.result).toMatchObject({
      status: 'passed',
      steps: [
        { id: 'capture-token', status: 'passed' },
        { id: 'recorded-ai', status: 'passed' },
      ],
    });
    expect(aiCalls(successful.events)).toEqual([expectedAiCall('ai-1', 'recorded-ai')]);
    expect(successful.events.emitted().filter((event) => event.type === 'step-result' && event.stepId === 'recorded-ai')).toEqual([
      { type: 'step-result', stepId: 'recorded-ai', via: 'ai-resolve' },
    ]);

    const failingSession = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: runValue, value: '' }]]),
      onPerform(action) {
        if (action.type === 'fill') {
          throw new IntegrityViolationError(`Browser rejected ${secretValue} and ${runValue}.`, {
            secret: secretValue,
            run: runValue,
          });
        }
      },
    });
    const failingExecutor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        await request.controller.perform({ type: 'fill', element: EMAIL, value: '{{run.token}}' });
        return { outcome: 'success' };
      },
    });
    const failing = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => failingSession)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => failingExecutor,
    });
    const failingPath = await writePrompt(
      failing.recordingStorage.storage,
      'login.test.md',
      PROMPT,
    );
    await seedFreshArtifacts(failing.recordingStorage.storage, failingPath, [
      { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
      aiStep('recorded-ai', [secretRef]),
    ], elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }));

    const failingOutcome = await run(failing.deps, DEFAULT_OPTIONS);
    const failure = failingOutcome.results[0]?.error;

    expect(failure).toBeInstanceOf(IntegrityViolationError);
    expect(failure?.message).toBe(`Browser rejected ${secretRef} and {{run.token}}.`);
    expect(failure?.details).toEqual({ secret: secretRef, run: '{{run.token}}' });
    expect(failure?.cause).toBeUndefined();
    expect(failingOutcome.results[0]?.result).toMatchObject({
      status: 'error',
      explanation: `Browser rejected ${secretRef} and {{run.token}}.`,
      steps: [
        { id: 'capture-token', status: 'passed' },
        { id: 'recorded-ai', status: 'error', kind: 'environment' },
      ],
    });
    expect(aiCalls(failing.events)).toEqual([expectedAiCall('ai-1', 'recorded-ai')]);
    for (const surface of [
      successfulGroundingText,
      JSON.stringify(successfulOutcome.results[0]?.result),
      failure?.message ?? '',
      JSON.stringify(failure?.details ?? {}),
      JSON.stringify(failingOutcome.results[0]?.result),
      JSON.stringify(successful.events.emitted()),
      JSON.stringify(failing.events.emitted()),
    ]) {
      expect(surface).not.toContain(secretValue);
      expect(surface).not.toContain(runValue);
    }
  });

  it.each([
    ['a captured run value', async (request: AiAgenticRequest) => {
      await request.controller.perform({ type: 'navigate', url: 'RUN-LITERAL-SENTINEL' });
    }],
    ['a resolved secret value', async (request: AiAgenticRequest) => {
      await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: '{{secrets.auth.literal}}' });
      await request.controller.perform({ type: 'fill', element: EMAIL, value: 'SECRET-LITERAL-SENTINEL' });
    }],
  ] as const)('rejects a provider echo of %s as a literal before it reaches the browser journal', async (_description, script) => {
    const secretRef = '{{secrets.auth.literal}}';
    const runValue = 'RUN-LITERAL-SENTINEL';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: runValue, value: '' }]]),
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await script(request);
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, 'SECRET-LITERAL-SENTINEL']])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
      aiStep('recorded-ai', [secretRef]),
    ], elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }));
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(recordingStorage.writes).toEqual([]);
    expect(session.operations().filter((operation) => (
      operation.type === 'perform' || operation.type === 'fill-secret'
    ))).toEqual(
      _description === 'a captured run value'
        ? []
        : [{ type: 'fill-secret', target: boundTarget(PASSWORD, FINGERPRINT), value: 'SECRET-LITERAL-SENTINEL', policy: baseUrlSecretPolicy(secretRef, TARGETS.web) }],
    );
  });

  it.each([
    ['an empty secret', '', 'ordinary provider text', 'passed'],
    ['a one-character secret as a substring', 'x', 'prefix-xsuffix', 'passed'],
    ['a one-character secret as an exact value', 'x', 'x', 'rejected'],
    ['a two-character secret as a substring', 'xy', 'prefix-xysuffix', 'passed'],
    ['a two-character secret as an exact value', 'xy', 'xy', 'rejected'],
    ['a three-character secret as a substring', 'xyz', 'prefix-xyzsuffix', 'rejected'],
    ['a four-character secret as a substring', 'wxyz', 'prefix-wxyzsuffix', 'rejected'],
  ] as const)('applies the resolved-secret boundary matrix to %s', async (_description, secretValue, candidate, expectation) => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY}}';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        await request.controller.perform({ type: 'fill', element: EMAIL, value: candidate });
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep('recorded-ai', [secretRef])]);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    if (expectation === 'rejected') {
      expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
      expect(recordingStorage.writes).toEqual([]);
      expect(session.operations()).toEqual([
        expect.objectContaining({
          type: 'resolve-grounded',
          target: PASSWORD,
          query: expect.objectContaining({ mode: 'compute' }),
        }),
        { type: 'fill-secret', target: boundTarget(PASSWORD, FINGERPRINT), value: secretValue, policy: baseUrlSecretPolicy(secretRef, TARGETS.web) },
      ]);
      return;
    }

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(recordingStorage.writes).toHaveLength(1);
  });

  it.each([
    ['navigate URL', async (request: AiAgenticRequest, runValue: string) => {
      await request.controller.perform({ type: 'navigate', url: `/users/${runValue}/settings` });
    }],
    ['fill value', async (request: AiAgenticRequest, runValue: string) => {
      await request.controller.perform({ type: 'fill', element: PASSWORD, value: `welcome-${runValue}` });
    }],
    ['assertion text', async (request: AiAgenticRequest, runValue: string) => {
      await request.controller.evaluateAssert({ type: 'assert', check: 'text-visible', text: `Welcome ${runValue}.` });
    }],
    ['assertion URL pattern', async (request: AiAgenticRequest, runValue: string) => {
      await request.controller.evaluateAssert({ type: 'assert', check: 'url-matches', pattern: `/users/${runValue}/.*` });
    }],
  ] as const)('keeps captured run-state values exact-match-only for %s', async (_description, script) => {
    const runValue = 'AMBERCAST_SECRET_DUMMY_RUN_VALUE';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: runValue, value: '' }]]),
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await script(request, runValue);
        await request.controller.perform({ type: 'navigate', url: '/dashboard' });
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
        aiStep(),
      ],
      elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
  });

  it.each([
    ['an empty secret value', '', undefined, 'empty secret marker'],
    ['an empty run value', undefined, '', 'empty run marker'],
  ] as const)('does not template %s in an assertion diagnostic', async (_description, secretValue, runValue, message) => {
    const secretRef = '{{secrets.auth.empty}}';
    let adapterMessage: string | undefined;
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: runValue ?? 'unused', value: '' }]]),
      assertOutcome: { passed: true, message },
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        if (secretValue !== undefined) {
          await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        }
        const outcome = await evaluateTerminalAssert(request, passingText('Visible'));
        adapterMessage = outcome.message;
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue ?? 'unused']])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(
      recordingStorage.storage,
      'login.test.md',
      PROMPT,
    );
    const steps: TestStep[] = secretValue === undefined
      ? [
        { id: 'capture-empty', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'empty' },
        aiStep('recorded-ai'),
      ]
      : [aiStep('recorded-ai', [secretRef])];
    const entries = secretValue === undefined ? elementGrounding(['capture-empty'], {}, FINGERPRINT, { 'capture-empty': EMAIL_CAPTURE_DIGEST }) : {};
    await seedFreshArtifacts(recordingStorage.storage, testPath, steps, entries);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(adapterMessage).toBe(message);
  });

  it('templates repeated diagnostics longest-first with the secret-before-run tie-break', async () => {
    const shortRun = 'prefix';
    const tiedValue = 'same';
    const longValue = 'prefix-long';
    const tiedSecretRef = '{{secrets.auth.tied}}';
    const longSecretRef = '{{secrets.auth.long}}';
    let adapterMessage: string | undefined;
    const session = createFakeBrowserSession(liveEntries([EMAIL, SUBMIT, PASSWORD]), {
      captureValues: new Map([
        [elementRefKey(EMAIL), { text: shortRun, value: '' }],
        [elementRefKey(SUBMIT), { text: tiedValue, value: '' }],
      ]),
      assertOutcome: { passed: true, message: `${longValue} ${shortRun} ${tiedValue} ${tiedValue}` },
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: tiedSecretRef });
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: longSecretRef });
        const outcome = await evaluateTerminalAssert(request, passingText('Visible'));
        adapterMessage = outcome.message;
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([
        [tiedSecretRef, tiedValue],
        [longSecretRef, longValue],
      ])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(
      recordingStorage.storage,
      'login.test.md',
      PROMPT,
    );
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'capture-prefix', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'prefix' },
      { id: 'capture-same', kind: 'capture', target: SUBMIT, intent: SUBMIT_INTENT, variable: 'same' },
      aiStep('recorded-ai', [tiedSecretRef, longSecretRef]),
    ], elementGrounding(['capture-prefix', 'capture-same'], {}, FINGERPRINT, { 'capture-prefix': EMAIL_CAPTURE_DIGEST, 'capture-same': SUBMIT_CAPTURE_DIGEST }));

    await expect(run(deps, DEFAULT_OPTIONS)).resolves.toMatchObject({ results: [{ result: { status: 'passed' } }] });

    expect(adapterMessage).toBe(`${longSecretRef} {{run.prefix}} ${tiedSecretRef} ${tiedSecretRef}`);
  });
});

describe('run per-case grounding flush and dispatch wiring', () => {
  it.each([false, true])('surfaces a grounding flush failure after an otherwise-clean agentic case (saved state: %s)', async withState => {
    const session = createFakeBrowserSession(new Map());
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);
    await recordingStorage.storage.writeText(STATE_PATH, JSON.stringify(savedState()));
    const writeText = vi.spyOn(recordingStorage.storage, 'writeText').mockRejectedValueOnce(new Error('disk full'));
    const state = stateStorage(recordingStorage.storage);
    const launch = vi.fn(async () => session);
    const configuredDeps = withState ? {
      ...deps, ...state,
      config: { ...deps.config, targets: { web: { ...deps.config.targets.web!, storageState: STATE_PATH } } },
      uiExecutor: () => ({ ...createFakeUiExecutor(() => session), launch }),
    } : deps;
    const outcome = await run(configuredDeps, DEFAULT_OPTIONS);

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(outcome.results[0]?.error).toBeInstanceOf(FsIoError);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'fs-io-error', exitCode: 3 });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      explanation: 'The grounding cache could not be written.',
      steps: [{ id: 'recorded-ai', status: 'passed' }],
    });
    expect(outcome.results[0]?.result.steps[0]).not.toHaveProperty('screenshot');
    expect(outcome.results[0]?.result.steps[0]).not.toHaveProperty('screenshotOmitted');
    expect(outcome.results[0]?.result.steps[0]).not.toHaveProperty('observed');
    const built = buildRunReport({ startedAt: '2026-08-09T00:00:00Z', durationMs: 0, options: DEFAULT_OPTIONS, outcome });
    expect(built.exitCode).toBe(3);
    expect(built.envelope.errors).toHaveLength(1);
    expect(built.envelope.errors[0]).toMatchObject({ code: 'FS_IO_ERROR', kind: 'environment', scope: 'case' });
    expect(built.envelope.summary).toEqual({ total: 1, passed: 0, failed: 0, errored: 1, skipped: 0 });
    expect((built.envelope.results[0] as { warnings?: unknown[] }).warnings ?? []).toEqual(withState
      ? [{ kind: 'storage-state-unverified', target: 'web' }] : []);
    if (withState) expect(launch).toHaveBeenCalledWith(
      expect.anything(), { targetName: 'web', storageState: savedState() },
    );
    assertDiagnosable(built.envelope);
  });

  it('redacts a resolved secret and drops the cause when a grounding flush fails', async () => {
    const secretRef = '{{secrets.AMBERCAST_SECRET_DUMMY_GROUNDING_FLUSH}}';
    const secretValue = 'AMBERCAST_SECRET_DUMMY_GROUNDING_FLUSH_VALUE';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep('recorded-ai', [secretRef])]);
    const storageFailure = new Error(`The storage backend rejected ${secretValue}.`, {
      cause: new Error(`The filesystem diagnostic contains ${secretValue}.`),
    });
    const writeText = vi.spyOn(recordingStorage.storage, 'writeText').mockRejectedValueOnce(storageFailure);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const caseOutcome = outcome.results[0];

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(session.operations()).toContainEqual({
      type: 'fill-secret',
      target: boundTarget(PASSWORD, FINGERPRINT),
      value: secretValue,
      policy: baseUrlSecretPolicy(secretRef, TARGETS.web),
    });
    expect({
      errorMessage: caseOutcome?.error?.message,
      errorCause: caseOutcome?.error?.cause,
      explanation: caseOutcome?.result.explanation,
    }).toStrictEqual({
      errorMessage: 'The grounding cache could not be written.',
      errorCause: undefined,
      explanation: 'The grounding cache could not be written.',
    });
    expect(JSON.stringify(caseOutcome)).not.toContain(secretValue);
  });

  it('does not let a flush failure override an execution failure after a prior successful grounding mutation', async () => {
    const session = createFakeBrowserSession(new Map(), {
      onPerform(action) {
        if (action.type === 'navigate') {
          throw new Error('The next deterministic step failed.');
        }
      },
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      aiStep(),
      { id: 'later-failure', kind: 'action', action: 'navigate', url: '/later' },
    ]);
    const writeText = vi.spyOn(recordingStorage.storage, 'writeText').mockRejectedValueOnce(new Error('disk full'));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'unexpected-crash', exitCode: 3 });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      explanation: 'The browser session could not complete this case and no deterministic fallback is available (Error).',
      steps: [
        { id: 'recorded-ai', status: 'passed' },
        { id: 'later-failure', status: 'error', kind: 'environment' },
      ],
    });
  });

  it('flushes a successful earlier grounding mutation even when a later step in the same case fails', async () => {
    const session = createFakeBrowserSession(new Map(), {
      onPerform(action) {
        if (action.type === 'navigate') {
          throw new Error('The next deterministic step failed.');
        }
      },
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      aiStep(),
      { id: 'later-failure', kind: 'action', action: 'navigate', url: '/later' },
    ]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('error');
    expect((await readGrounding(recordingStorage.storage, testPath)).entries).toEqual(aiGrounding(coveredTrace(
      [],
      [passingText('Dashboard')],
    )));
  });

  it('memoizes one lazy executor across path-C and path-B fallbacks while incrementally granting earlier captures', async () => {
    const capturedValue = 'Ari';
    const snapshot = pathBSnapshot();
    const session = createFakeBrowserSession(new Map([
      [elementRefKey(EMAIL), { exists: true, currentFingerprint: FINGERPRINT }],
      [elementRefKey(SUBMIT), { exists: true, currentFingerprint: pathBFingerprint(snapshot.accessibilityTree) }],
    ]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: capturedValue, value: '' }]]),
      snapshot,
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        expect(request.allowedRunRefs).toEqual(['name']);
        await evaluateTerminalAssert(request, { type: 'assert', check: 'text-visible', text: '{{run.name}}' });
        return { outcome: 'success' };
      },
      execute: () => ({ data: { proposal: { outcome: 'found', role: 'button', name: 'Submit' } }, raw: '{"proposal":{"outcome":"found","role":"button","name":"Submit"}}' }),
    });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'capture-name', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'name' },
      aiStep(),
      { id: 'click-submit', kind: 'action', action: 'click', target: SUBMIT, intent: SUBMIT_INTENT },
    ], elementGrounding(['capture-name', 'click-submit'], {}, FINGERPRINT, { 'capture-name': EMAIL_CAPTURE_DIGEST, 'click-submit': computeIntentDigest({ stepKind: 'action', operation: 'click', intent: SUBMIT_INTENT }) }));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({ status: 'passed', aiCalls: 2 });
    expect(resolveAiExecutor).toHaveBeenCalledTimes(1);
    expect(executor.agenticRequests).toHaveLength(1);
    expect(executor.structuredRequests).toHaveLength(1);
    expect(aiCalls(events)).toEqual([
      expectedAiCall('ai-1', 'recorded-ai'),
      expectedAiCall('ai-2', 'click-submit'),
    ]);
    expect(aiResults(events)).toEqual([
      { type: 'ai-result', callId: 'ai-1', durationMs: 0, outcome: 'ok' },
      { type: 'ai-result', callId: 'ai-2', durationMs: 0, outcome: 'ok' },
    ]);
    expect(events.emitted().filter((event) => event.type === 'step-result')).toEqual([
      { type: 'step-result', stepId: 'capture-name', via: 'grounding' },
      { type: 'step-result', stepId: 'recorded-ai', via: 'ai-resolve' },
      { type: 'step-result', stepId: 'click-submit', via: 'ai-proposed' },
    ]);
  });
});

describe('run grounding write-back posture integration', () => {
  it.each([
    ['local auto without update', false, 'auto', false, false, true],
    ['local auto with update', false, 'auto', true, false, true],
    ['local explicit without update', false, 'explicit', false, false, false],
    ['local explicit with update', false, 'explicit', true, false, true],
    ['CI auto without an opt-in', true, 'auto', false, false, false],
    ['CI auto with update', true, 'auto', true, false, true],
    ['CI auto with configured opt-in', true, 'auto', false, true, true],
    ['CI explicit without an opt-in', true, 'explicit', false, false, false],
    ['local explicit ignores the CI config opt-in', false, 'explicit', false, true, false],
    ['CI explicit accepts the CI config opt-in', true, 'explicit', false, true, true],
  ] as const)('attempts grounding write-back only when allowed for %s', async (_name, isCI, localWriteBack, updateCache, updateGroundingCache, allowed) => {
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      isCI,
      config: {
        ...configWithAiTimeout(120_000),
        ci: { heal: false, updateGroundingCache },
        grounding: { repositoryPolicy: 'committed', localWriteBack },
      },
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, updateCache });
    const groundingWrites = recordingStorage.writes.filter(({ path }) => path === deps.layout.groundingPathFor(testPath));

    expect(groundingWrites).toHaveLength(allowed ? 1 : 0);
    expect(outcome.results[0]?.result.status).toBe('passed');
  });

  it('skips both the secret scan and write-error reclassification when explicit local write-back lacks --update-cache', async () => {
    const secretRef = '{{secrets.grounding_write_back}}';
    const secretValue = 'grounding-write-back-secret';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill', element: PASSWORD, value: secretValue });
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => executor,
      config: {
        ...configWithAiTimeout(120_000),
        secrets: { allow: ['grounding_write_back'] },
        grounding: { repositoryPolicy: 'committed', localWriteBack: 'explicit' },
      },
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep('recorded-ai', [secretRef])]);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(recordingStorage.writes.filter(({ path }) => path === deps.layout.groundingPathFor(testPath))).toHaveLength(0);
    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
  });

  it('keeps the not-dirty short-circuit ahead of every write-back gate input', async () => {
    const { deps, recordingStorage } = createScenario({
      isCI: true,
      config: {
        ...configWithAiTimeout(120_000),
        ci: { heal: false, updateGroundingCache: true },
        grounding: { repositoryPolicy: 'committed', localWriteBack: 'explicit' },
      },
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath);
    recordingStorage.writes.length = 0;

    await run(deps, { ...DEFAULT_OPTIONS, updateCache: true });

    expect(recordingStorage.writes.filter(({ path }) => path === deps.layout.groundingPathFor(testPath))).toHaveLength(0);
  });
});

describe('run failure evidence', () => {
  it('persists a normal assertion screenshot with real filesystem storage and a schema-valid result', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ambercast-run-evidence-'));
    const testDir = join(root, 'tests');
    const runsDir = join(root, '.runs');
    const testPath = join(testDir, 'login.test.md');
    const runId = '2026-08-10T000000Z-550e8400-e29b-41d4-a716-446655440000';
    const screenshotBytes = new Uint8Array([7, 8, 9]);
    const storage = createFsStorage();
    const layout = createLayoutResolver({ testDir, runsDir });
    const planTargets = { web: { surface: 'web', baseUrl: TARGETS.web.baseUrl } } as const;

    try {
      await storage.writeText(testPath, PROMPT);
      const plan = {
        schemaVersion: 5,
        source: {
          inputsDigest: computeInputsDigest({
            normalizedTestMd: normalizeTestMd(PROMPT), schemaVersion: 5,
            generatorPromptTemplateFingerprint: promptTemplateFingerprint(), planProducerBundleFingerprint: planProducerBundleFingerprint(), targetDefinitions: planTargets,
          }),
        },
        targets: planTargets,
        steps: [
          { id: 'assert-dashboard', kind: 'assert', target: 'web', check: 'text-visible', text: 'Dashboard' },
          { id: 'later-step', kind: 'action', target: 'web', action: 'navigate', url: '/later' },
        ],
      } as unknown as PlanDocument;
      await storage.writeText(layout.planPathFor(testPath), toCanonicalArtifactText(plan as unknown as JsonValueT));
      await storage.writeText(layout.groundingPathFor(testPath), toCanonicalArtifactText({
        schemaVersion: 4, planDigest: computePlanDigest(plan), entries: {},
      } as unknown as JsonValueT));
      const session = createFakeBrowserSession(new Map(), {
        assertOutcome: { passed: false, message: 'The dashboard is absent.' },
        snapshot: { accessibilityTree: { role: 'document', name: 'Sign in' }, screenshot: screenshotBytes },
      });
      const outcome = await run({
        storage, layout, clock: createFixedClock(new Date('2026-08-10T00:00:00.000Z'), 0), runId,
        allocateCallId: createCallIdAllocator(),
        uiExecutor: () => createFakeUiExecutor(() => session), secrets: createFakeSecretsProvider(new Map()),
        resolveAiExecutor: async () => createFakeAiExecutor(), events: createRecordingEventSink().sink,
        discoverTestFiles: async () => [],
        config: { testDir, testMatch: ['**/*.test.md'], testIgnore: ['**/.runs/**'], targets: RESOLVED_TARGETS, defaultTarget: 'web', ai: { provider: 'codex', timeoutMs: 120_000, maxGenerateAttempts: 2 }, ci: { heal: false, updateGroundingCache: false }, grounding: { repositoryPolicy: 'committed', localWriteBack: 'auto' } },
        isCI: false,
      }, { files: [testPath], resolve: true, updateCache: false, allowEmpty: false, list: false, stale: 'fail' });
      const result = outcome.results[0]?.result;
      const step = result?.steps[0];
      const screenshotPath = join(runsDir, runId, 'login', 'assert-dashboard.png');

      const parsed = RunResult.safeParse(result);
      expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
      expect(step).toMatchObject({
        expected: 'Text "Dashboard" is visible.', actual: 'The dashboard is absent.', screenshot: screenshotPath,
        observed: { note: OBSERVED_NOTE, accessibilitySnapshot: '{"role":"document","name":"Sign in"}' },
      });
      expect(step).not.toHaveProperty('screenshotOmitted');
      expect(result?.steps[1]).not.toHaveProperty('screenshot');
      expect(result?.steps[1]).not.toHaveProperty('screenshotOmitted');
      expect(result?.steps[1]).not.toHaveProperty('observed');
      expect(new Uint8Array(await readFile(screenshotPath))).toEqual(screenshotBytes);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    [{ id: 'text-visible', kind: 'assert', check: 'text-visible', text: 'Welcome' }, {}, 'Text "Welcome" is visible.'],
    [{ id: 'element-visible', kind: 'assert', check: 'element-visible', intent: SUBMIT_QUOTED_INTENT }, elementGrounding(['element-visible']), 'Element button "Submit" is visible.'],
    [{ id: 'text-equals', kind: 'assert', check: 'text-equals', intent: SUBMIT_QUOTED_INTENT, text: 'Continue' }, elementGrounding(['text-equals']), 'Element button "Submit" has text "Continue".'],
    [{ id: 'url-matches', kind: 'assert', check: 'url-matches', pattern: '/dashboard/.*' }, {}, 'URL matches "/dashboard/.*".'],
    [{ id: 'element-count', kind: 'assert', check: 'element-count', intent: SUBMIT_QUOTED_INTENT, count: 2 }, elementGrounding(['element-count']), 'Element button "Submit" has count 2.'],
  ] as const)('renders the materialized expected description for %s', async (step, entries, expected) => {
    const session = createFakeBrowserSession(liveEntries([SUBMIT]), {
      assertOutcome: { passed: false, message: 'The browser reported a mismatch.' },
      snapshot: { accessibilityTree: { role: 'root', name: '', children: [] }, screenshot: new Uint8Array() },
    });
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', 'intent' in step ? QUOTED_PROMPT : PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [step], entries);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.steps[0]).toMatchObject({
      expected,
      actual: 'intent' in step ? 'matched 0' : 'The browser reported a mismatch.',
    });
  });

  it('TEST-8 explains a text-visible failure when the browser gives no diagnostic', async () => {
    const session = createFakeBrowserSession(new Map(), {
      assertOutcome: { passed: false, message: '' },
    });
    const evaluateAssert = vi.spyOn(session, 'evaluateAssert');
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'assert-dashboard', kind: 'assert', check: 'text-visible', text: 'Dashboard', timeoutMs: 0 },
    ]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(evaluateAssert).toHaveBeenCalled();
    expect(await evaluateAssert.mock.results[0]?.value).toEqual({ passed: false, message: '' });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'failed', explanation: 'The browser returned no diagnostic.',
      steps: [{ id: 'assert-dashboard', status: 'failed', actual: 'The browser returned no diagnostic.' }],
    });
    expect(outcome.results[0]?.error).toBeUndefined();
    const report = buildRunReport({
      startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome,
    });
    expect(report.envelope.errors).toEqual([]);
    assertDiagnosable(report.envelope);
  });

  it('TEST-8 explains a url-matches failure when the browser gives no diagnostic', async () => {
    const session = createFakeBrowserSession(new Map(), {
      assertOutcome: { passed: false, message: '' },
    });
    const evaluateAssert = vi.spyOn(session, 'evaluateAssert');
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'assert-dashboard-url', kind: 'assert', check: 'url-matches', pattern: '/dashboard/.*', timeoutMs: 0 },
    ]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(evaluateAssert).toHaveBeenCalled();
    expect(await evaluateAssert.mock.results[0]?.value).toEqual({ passed: false, message: '' });
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'failed', explanation: 'The browser returned no diagnostic.',
      steps: [{ id: 'assert-dashboard-url', status: 'failed', actual: 'The browser returned no diagnostic.' }],
    });
    expect(outcome.results[0]?.error).toBeUndefined();
    const report = buildRunReport({
      startedAt: '2026-10-07T00:00:00Z', durationMs: 0,
      options: { allowEmpty: false, list: false }, outcome,
    });
    expect(report.envelope.errors).toEqual([]);
    assertDiagnosable(report.envelope);
  });

  it('restores a captured run reference in an expected assertion description exactly once', async () => {
    const session = createFakeBrowserSession(liveEntries([EMAIL]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: 'Ari', value: '' }]]),
      assertOutcome: { passed: false, message: 'Welcome, Ari was not visible.' },
    });
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'capture-name', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'name' },
      { id: 'assert-welcome', kind: 'assert', check: 'text-visible', text: 'Welcome, {{run.name}}' },
    ], elementGrounding(['capture-name'], {}, FINGERPRINT, { 'capture-name': EMAIL_CAPTURE_DIGEST }));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result).toMatchObject({
      explanation: 'Welcome, {{run.name}} was not visible.',
      steps: [{ status: 'passed' }, {
        expected: 'Text "Welcome, {{run.name}}" is visible.', actual: 'Welcome, {{run.name}} was not visible.',
      }],
    });
  });

  it('omits screenshots without touching browser or storage when raw accessibility evidence contains a resolved secret', async () => {
    const secretRef = '{{secrets.evidence}}';
    const secretValue = 'AMBERCAST_SECRET_EVIDENCE_VALUE';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: { text: `token=${secretValue}` }, screenshot: new Uint8Array([1]) },
    });
    const screenshot = vi.spyOn(session, 'screenshot');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const writeBinary = vi.spyOn(recordingStorage.storage, 'writeBinary');
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'assert-dashboard', kind: 'assert', check: 'text-visible', text: 'Dashboard' },
    ], elementGrounding(['fill-secret'], {}, FINGERPRINT, { 'fill-secret': PASSWORD_FILL_SECRET_DIGEST }));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(outcome.results[0]?.result.steps.at(-1)).not.toHaveProperty('screenshot');
    expect(screenshot).not.toHaveBeenCalled();
    expect(writeBinary).not.toHaveBeenCalled();
  });

  it('omits screenshots when only the parsed tree exactly contains a two-character resolved secret', async () => {
    const secretRef = '{{secrets.tree_only}}';
    const rawYaml = '- text: xy';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: {
        accessibilityTree: parseAriaSnapshot(rawYaml),
        screenshot: new Uint8Array([11]),
      },
      accessibilityCapture: { rawYaml },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map([[secretRef, 'xy']]));

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(screenshot).not.toHaveBeenCalled();
  });

  it('omits screenshots for a depth-24 parsed tree that contains a two-character resolved secret', async () => {
    const secretRef = '{{secrets.deep_tree}}';
    const rawYaml = [
      ...Array.from(
        { length: 23 },
        (_, index) => `${'  '.repeat(index)}- group "Level ${index}":`,
      ),
      `${'  '.repeat(23)}- text: xy`,
    ].join('\n');
    const accessibilityTree = parseAriaSnapshot(rawYaml);

    expect(accessibilityTree).not.toBe(SNAPSHOT_INVALID);
    let deepestNode: JsonValueT = accessibilityTree;
    for (let level = 0; level < 24; level += 1) {
      expect(deepestNode).toMatchObject({ children: [expect.anything()] });
      deepestNode = (deepestNode as unknown as { readonly children: readonly JsonValueT[] }).children[0] as JsonValueT;
    }
    expect(deepestNode).toMatchObject({ name: 'xy' });

    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree, screenshot: new Uint8Array([21]) },
      accessibilityCapture: { rawYaml },
    });
    const screenshot = vi.spyOn(session, 'screenshot');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, 'xy']])),
    });
    const writeBinary = vi.spyOn(recordingStorage.storage, 'writeBinary');
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'assert-dashboard', kind: 'assert', check: 'text-visible', text: 'Dashboard' },
    ], elementGrounding(['fill-secret'], {}, FINGERPRINT, { 'fill-secret': PASSWORD_FILL_SECRET_DIGEST }));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(outcome.results[0]?.result.steps.at(-1)).not.toHaveProperty('screenshot');
    expect(screenshot).not.toHaveBeenCalled();
    expect(writeBinary).not.toHaveBeenCalled();
  });

  it('captures a screenshot for a clean depth-24 parsed tree despite a nonmatching resolved secret', async () => {
    const secretRef = '{{secrets.clean_deep_tree}}';
    const rawYaml = [
      ...Array.from(
        { length: 23 },
        (_, index) => `${'  '.repeat(index)}- group "Level ${index}":`,
      ),
      `${'  '.repeat(23)}- text: clean leaf`,
    ].join('\n');
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: parseAriaSnapshot(rawYaml), screenshot: new Uint8Array([22]) },
      accessibilityCapture: { rawYaml },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map([[secretRef, 'not-present-in-tree']]));

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshot: expect.any(String) });
    expect(outcome.results[0]?.result.steps.at(-1)).not.toHaveProperty('screenshotOmitted');
    expect(screenshot).toHaveBeenCalledOnce();
  });

  it('permits screenshot capture for a cyclic plain-object accessibility tree without a matching secret', async () => {
    const secretRef = '{{secrets.cyclic_tree}}';
    const accessibilityTree: { self?: unknown } = {};
    accessibilityTree.self = accessibilityTree;
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: accessibilityTree as JsonValueT, screenshot: new Uint8Array([23]) },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map([[secretRef, 'not-present-in-tree']]));

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshot: expect.any(String) });
    expect(outcome.results[0]?.result.steps.at(-1)).not.toHaveProperty('screenshotOmitted');
    expect(screenshot).toHaveBeenCalledOnce();
  });

  it('traverses null-prototype accessibility objects when detecting secrets', async () => {
    const secretRef = '{{secrets.null_prototype_tree}}';
    const secretValue = 'NULL-PROTOTYPE-SECRET';
    const accessibilityTree = Object.create(null) as Record<string, unknown>;
    accessibilityTree.text = secretValue;
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: accessibilityTree as JsonValueT, screenshot: new Uint8Array([24]) },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map([[secretRef, secretValue]]));

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(screenshot).not.toHaveBeenCalled();
  });

  it('excludes secret-bearing non-plain accessibility objects from detection', async () => {
    const secretRef = '{{secrets.non_plain_tree}}';
    const secretValue = 'NON-PLAIN-OBJECT-SECRET';
    class SecretCarrier {
      readonly text = secretValue;
    }
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: new SecretCarrier() as unknown as JsonValueT, screenshot: new Uint8Array([25]) },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map([[secretRef, secretValue]]));

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshot: expect.any(String) });
    expect(outcome.results[0]?.result.steps.at(-1)).not.toHaveProperty('screenshotOmitted');
    expect(screenshot).toHaveBeenCalledOnce();
  });

  it('omits screenshots when the accessibility tree exceeds the JSON scan container budget', async () => {
    const accessibilityTree: JsonValueT = Array.from({ length: 1_000_000 }, () => ({}));
    const session = createFakeBrowserSession(new Map(), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree, screenshot: new Uint8Array([26]) },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map());

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(screenshot).not.toHaveBeenCalled();
  });

  it('omits screenshots when only decoded scalar values contain a quoting-forced backslash secret', async () => {
    const secretRef = '{{secrets.scalar_only}}';
    const secretValue = '#scalar\\secret';
    const rawYaml = '- textbox: "#scalar\\\\secret"';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: { role: 'root', name: '', children: [] }, screenshot: new Uint8Array([12]) },
      accessibilityCapture: { rawYaml, scalarValues: [secretValue] },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map([[secretRef, secretValue]]));

    expect(rawYaml).not.toContain(secretValue);
    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(screenshot).not.toHaveBeenCalled();
  });

  it('omits screenshots when only raw YAML contains an attribute-token secret', async () => {
    const secretRef = '{{secrets.raw_yaml_only}}';
    const secretValue = 'raw-attribute-secret';
    const rawYaml = '- button "Continue" [data-token=raw-attribute-secret]';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: { role: 'button', name: 'Continue' }, screenshot: new Uint8Array([13]) },
      accessibilityCapture: {
        rawYaml,
        scalarValues: [],
      },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map([[secretRef, secretValue]]));

    expect(extractDiscardedScalarValues(rawYaml)).toEqual([]);
    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(screenshot).not.toHaveBeenCalled();
  });

  it('keeps persisted observed evidence limited to the parsed tree when non-tree channels trigger omission', async () => {
    const rawSecretRef = '{{secrets.raw_sentinel}}';
    const scalarSecretRef = '{{secrets.scalar_sentinel}}';
    const rawSentinel = 'RAW-CHANNEL-SENTINEL';
    const scalarSentinel = 'SCALAR-CHANNEL-SENTINEL';
    const tree = { role: 'document', name: 'Tree evidence only' } as const;
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: tree, screenshot: new Uint8Array([14]) },
      accessibilityCapture: {
        rawYaml: `- button "Continue" [data-token=${rawSentinel}]`,
        scalarValues: [scalarSentinel],
      },
    });

    const outcome = await runFailureEvidenceScenario(session, new Map([
      [rawSecretRef, rawSentinel],
      [scalarSecretRef, scalarSentinel],
    ]));
    const observed = outcome.results[0]?.result.steps.at(-1)?.observed?.accessibilitySnapshot;

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(observed).toBeDefined();
    const persistedTree = JSON.parse(observed ?? '{}') as JsonValueT;
    expect(JSON.stringify(persistedTree)).toContain('Tree evidence only');
    expect(JSON.stringify(persistedTree)).not.toContain(rawSentinel);
    expect(JSON.stringify(persistedTree)).not.toContain(scalarSentinel);
  });

  it('permits screenshot capture when all three channels are empty despite a nonempty resolved secret', async () => {
    const secretRef = '{{secrets.empty_capture}}';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: { role: 'root', name: '', children: [] }, screenshot: new Uint8Array([15]) },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map([[secretRef, 'not-present']]));

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshot: expect.any(String) });
    expect(outcome.results[0]?.result.steps.at(-1)).not.toHaveProperty('screenshotOmitted');
    expect(screenshot).toHaveBeenCalledOnce();
  });

  it('excludes empty resolved secret values from every accessibility detection channel', async () => {
    const secretRef = '{{secrets.empty_value}}';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: { role: '', name: '', children: [] }, screenshot: new Uint8Array([16]) },
      accessibilityCapture: { rawYaml: '', scalarValues: [''] },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map([[secretRef, '']]));

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshot: expect.any(String) });
    expect(outcome.results[0]?.result.steps.at(-1)).not.toHaveProperty('screenshotOmitted');
    expect(screenshot).toHaveBeenCalledOnce();
  });

  it('uses the three-character substring branch for the first duplicate scalar match', async () => {
    const secretRef = '{{secrets.scalar_substring}}';
    const secretValue = 'abc';
    let secondScalarReads = 0;
    const scalarValues = ['prefix-abcsuffix'] as string[];
    Object.defineProperty(scalarValues, 1, {
      enumerable: true,
      get(): string {
        secondScalarReads += 1;
        return 'second scalar must not be read';
      },
    });
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: { role: 'root', name: '', children: [] }, screenshot: new Uint8Array([17]) },
      accessibilityCapture: {
        rawYaml: '',
        scalarValues,
      },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map([[secretRef, secretValue]]));

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(secondScalarReads).toBe(0);
    expect(screenshot).not.toHaveBeenCalled();
  });

  it('fails closed for an invalid parsed tree when a resolved secret exists', async () => {
    const secretRef = '{{secrets.invalid_tree}}';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: SNAPSHOT_INVALID, screenshot: new Uint8Array([18]) },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map([[secretRef, 'not-in-tree']]));

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(screenshot).not.toHaveBeenCalled();
  });

  it('permits screenshot capture for an invalid parsed tree when the case has no resolved secret', async () => {
    const session = createFakeBrowserSession(new Map(), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: SNAPSHOT_INVALID, screenshot: new Uint8Array([19]) },
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map());

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshot: expect.any(String) });
    expect(outcome.results[0]?.result.steps.at(-1)).not.toHaveProperty('screenshotOmitted');
    expect(screenshot).toHaveBeenCalledOnce();
  });

  it('fails closed when the three-channel detector itself throws, even without a resolved secret', async () => {
    const session = createFakeBrowserSession(new Map(), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: { role: 'document', name: 'Clean tree' }, screenshot: new Uint8Array([20]) },
    });
    vi.spyOn(session, 'accessibilitySnapshot').mockResolvedValue({
      get rawYaml(): string {
        throw new Error('Raw YAML detector access failed.');
      },
      tree: { role: 'document', name: 'Clean tree' },
      scalarValues: [],
    });
    const screenshot = vi.spyOn(session, 'screenshot');

    const outcome = await runFailureEvidenceScenario(session, new Map());

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(screenshot).not.toHaveBeenCalled();
  });

  it('omits screenshots when accessibility capture fails after an earlier fill-secret', async () => {
    const secretRef = '{{secrets.snapshot_evidence}}';
    const secretValue = 'AMBERCAST_SECRET_SNAPSHOT_EVIDENCE_VALUE';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: { role: 'document' }, screenshot: new Uint8Array([1]) },
    });
    vi.spyOn(session, 'accessibilitySnapshot').mockRejectedValue(new Error('a11y unavailable'));
    const screenshot = vi.spyOn(session, 'screenshot');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const writeBinary = vi.spyOn(recordingStorage.storage, 'writeBinary');
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'assert-dashboard', kind: 'assert', check: 'text-visible', text: 'Dashboard' },
    ], elementGrounding(['fill-secret'], {}, FINGERPRINT, { 'fill-secret': PASSWORD_FILL_SECRET_DIGEST }));

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const step = outcome.results[0]?.result.steps.at(-1);

    expect(step).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(step).not.toHaveProperty('screenshot');
    expect(screenshot).not.toHaveBeenCalled();
    expect(writeBinary).not.toHaveBeenCalled();
  });

  it('captures screenshots when accessibility capture fails without any resolved secret', async () => {
    const session = createFakeBrowserSession(new Map(), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: { role: 'document' }, screenshot: new Uint8Array([1]) },
    });
    vi.spyOn(session, 'accessibilitySnapshot').mockRejectedValue(new Error('a11y unavailable'));
    const screenshot = vi.spyOn(session, 'screenshot');
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const writeBinary = vi.spyOn(recordingStorage.storage, 'writeBinary');
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'assert-dashboard', kind: 'assert', check: 'text-visible', text: 'Dashboard' },
    ]);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const step = outcome.results[0]?.result.steps[0];

    expect(step).toMatchObject({ screenshot: expect.any(String) });
    expect(step).not.toHaveProperty('screenshotOmitted');
    expect(screenshot).toHaveBeenCalledOnce();
    expect(writeBinary).toHaveBeenCalledOnce();
  });

  it('still omits screenshots when redacted secret-bearing accessibility evidence cannot be serialized', async () => {
    const secretRef = '{{secrets.rendering_evidence}}';
    const secretValue = 'AMBERCAST_SECRET_RENDERING_EVIDENCE_VALUE';
    let textReads = 0;
    const accessibilityTree: { readonly text: string } = {} as { readonly text: string };
    Object.defineProperty(accessibilityTree, 'text', {
      enumerable: true,
      get() {
        textReads += 1;
        if (textReads === 1) {
          return `token=${secretValue}`;
        }

        throw new Error('observed evidence rendering failed');
      },
    });
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: {
        accessibilityTree,
        screenshot: new Uint8Array([1]),
      },
    });
    const screenshot = vi.spyOn(session, 'screenshot');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const writeBinary = vi.spyOn(recordingStorage.storage, 'writeBinary');
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'assert-dashboard', kind: 'assert', check: 'text-visible', text: 'Dashboard' },
    ], elementGrounding(['fill-secret'], {}, FINGERPRINT, { 'fill-secret': PASSWORD_FILL_SECRET_DIGEST }));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(outcome.results[0]?.result.steps.at(-1)).not.toHaveProperty('screenshot');
    expect(screenshot).not.toHaveBeenCalled();
    expect(writeBinary).not.toHaveBeenCalled();
  });

  it('omits an assertion screenshot when its raw diagnostic contains a resolved secret despite a clean tree', async () => {
    const secretRef = '{{secrets.evidence}}';
    const secretValue = 'AMBERCAST_SECRET_EVIDENCE_VALUE';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      assertOutcome: { passed: false, message: `The page exposed ${secretValue}.` },
      snapshot: { accessibilityTree: { text: 'Clean accessibility evidence' }, screenshot: new Uint8Array([1]) },
    });
    const screenshot = vi.spyOn(session, 'screenshot');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const writeBinary = vi.spyOn(recordingStorage.storage, 'writeBinary');
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'assert-dashboard', kind: 'assert', check: 'text-visible', text: 'Dashboard' },
    ], elementGrounding(['fill-secret'], {}, FINGERPRINT, { 'fill-secret': PASSWORD_FILL_SECRET_DIGEST }));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({
      actual: `The page exposed ${secretRef}.`, screenshotOmitted: 'secret-detected',
    });
    expect(screenshot).not.toHaveBeenCalled();
    expect(writeBinary).not.toHaveBeenCalled();
  });

  it('omits an assertion screenshot when only its raw expected text contains a resolved secret', async () => {
    const secretRef = '{{secrets.expected_evidence}}';
    const secretValue = 'AMBERCAST_SECRET_EXPECTED_EVIDENCE_VALUE';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: secretValue, value: '' }]]),
      assertOutcome: { passed: false, message: 'The ordinary diagnostic is clean.' },
      snapshot: { accessibilityTree: { text: 'Clean accessibility evidence' }, screenshot: new Uint8Array([2]) },
    });
    const screenshot = vi.spyOn(session, 'screenshot');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const writeBinary = vi.spyOn(recordingStorage.storage, 'writeBinary');
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
      { id: 'assert-token', kind: 'assert', check: 'text-visible', text: 'Token {{run.token}}' },
    ], elementGrounding(['fill-secret', 'capture-token'], {}, FINGERPRINT, { 'fill-secret': PASSWORD_FILL_SECRET_DIGEST, 'capture-token': EMAIL_CAPTURE_DIGEST }));

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.steps.at(-1)).toMatchObject({ screenshotOmitted: 'secret-detected' });
    expect(screenshot).not.toHaveBeenCalled();
    expect(writeBinary).not.toHaveBeenCalled();
  });

  it('attaches best-effort evidence to a caught dispatch error without assertion-only fields', async () => {
    const session = createFakeBrowserSession(new Map(), {
      snapshot: { accessibilityTree: { role: 'document', name: 'Broken page' }, screenshot: new Uint8Array([3]) },
      onPerform(action) {
        if (action.type === 'navigate') {
          throw new Error('socket disconnected');
        }
      },
    });
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'open-dashboard', kind: 'action', action: 'navigate', url: '/dashboard' }]);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const step = outcome.results[0]?.result.steps[0];

    expect(outcome.results[0]?.result.explanation).toBe('The browser session could not complete this case and no deterministic fallback is available (Error).');
    expect(outcome.results[0]?.error).toMatchObject({ kind: 'unexpected-crash', exitCode: 3 });
    expect(step).toMatchObject({ id: 'open-dashboard', status: 'error', kind: 'environment', screenshot: expect.any(String), observed: expect.any(Object) });
    expect(step).not.toHaveProperty('expected');
    expect(step).not.toHaveProperty('actual');
  });

  it('sequences accessibility capture before screenshot and keeps their failure modes independent', async () => {
    const order: string[] = [];
    const session = createFakeBrowserSession(new Map(), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: { role: 'document' }, screenshot: new Uint8Array([4]) },
    });
    vi.spyOn(session, 'accessibilitySnapshot').mockImplementation(async () => {
      order.push('accessibility-start');
      await Promise.resolve();
      order.push('accessibility-end');
      throw new Error('a11y unavailable');
    });
    vi.spyOn(session, 'screenshot').mockImplementation(async () => {
      order.push('screenshot');
      return new Uint8Array([4]);
    });
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'assert-dashboard', kind: 'assert', check: 'text-visible', text: 'Dashboard' }]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(order).toEqual(['accessibility-start', 'accessibility-end', 'screenshot']);
    expect(outcome.results[0]?.result.steps[0]).toMatchObject({ screenshot: expect.any(String) });
    expect(outcome.results[0]?.result.steps[0]).not.toHaveProperty('observed');
    expect(outcome.results[0]?.result.steps[0]).not.toHaveProperty('screenshotOmitted');
  });

  it('absorbs screenshot capture or write failures without changing the original assertion result', async () => {
    for (const failure of ['capture', 'write'] as const) {
      const session = createFakeBrowserSession(new Map(), {
        assertOutcome: { passed: false, message: 'The dashboard is absent.' },
        snapshot: { accessibilityTree: { role: 'document' }, screenshot: new Uint8Array([5]) },
      });
      const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
      if (failure === 'capture') {
        vi.spyOn(session, 'screenshot').mockImplementation(() => { throw new Error('synchronous screenshot failure'); });
      } else {
        vi.spyOn(recordingStorage.storage, 'writeBinary').mockRejectedValue(new Error('disk full'));
      }
      const testPath = await writePrompt(recordingStorage.storage, `${failure}.test.md`);
      await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'assert-dashboard', kind: 'assert', check: 'text-visible', text: 'Dashboard' }]);

      const outcome = await run(deps, { ...DEFAULT_OPTIONS, files: [testPath] });
      const step = outcome.results[0]?.result.steps[0];

      expect(outcome.results[0]?.result).toMatchObject({ status: 'failed', explanation: 'The dashboard is absent.' });
      expect(step).not.toHaveProperty('screenshot');
      expect(step).toHaveProperty('observed');
    }
  });

  it('fails closed when assertion evidence storage rejects the screenshot with an integrity violation', async () => {
    const violation = new IntegrityViolationError('Evidence path escaped its containment boundary.');
    const session = createFakeBrowserSession(new Map(), {
      assertOutcome: { passed: false, message: 'The dashboard is absent.' },
      snapshot: { accessibilityTree: { role: 'document' }, screenshot: new Uint8Array([61]) },
    });
    const accessibilitySnapshot = vi.spyOn(session, 'accessibilitySnapshot');
    const screenshot = vi.spyOn(session, 'screenshot');
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    const writeBinary = vi.spyOn(recordingStorage.storage, 'writeBinary').mockRejectedValue(violation);
    const testPath = await writePrompt(recordingStorage.storage, 'integrity-evidence.test.md');
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'assert-dashboard', kind: 'assert', check: 'text-visible', text: 'Dashboard' },
    ]);

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, files: [testPath] });
    const result = outcome.results[0];

    expect(result?.result).toMatchObject({ status: 'error' });
    // run() reconstructs case-level errors through redactedError()'s secret-redaction contract,
    // so it promises a same-class, same-message, same-details rebuild rather than object identity.
    expect(result?.error).toStrictEqual(violation);
    expect(result?.result.steps[0]).not.toHaveProperty('screenshot');
    expect(accessibilitySnapshot).toHaveBeenCalledOnce();
    expect(screenshot).toHaveBeenCalledOnce();
    expect(writeBinary).toHaveBeenCalledOnce();
  });

  it('lets an integrity violation from outer-catch evidence supersede the original dispatch failure', async () => {
    const original = new Error('Browser disconnected during dispatch.');
    const violation = new IntegrityViolationError('Evidence path escaped its containment boundary.');
    const session = createFakeBrowserSession(new Map(), {
      snapshot: { accessibilityTree: { role: 'document' }, screenshot: new Uint8Array([62]) },
      onPerform() { throw original; },
    });
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)) });
    vi.spyOn(recordingStorage.storage, 'writeBinary').mockRejectedValue(violation);
    const testPath = await writePrompt(recordingStorage.storage, 'integrity-outer-catch.test.md');
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'navigate', kind: 'action', action: 'navigate', url: '/dashboard' },
    ]);

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, files: [testPath] });

    expect(outcome.results[0]?.result).toMatchObject({ status: 'error' });
    // run() reconstructs case-level errors through redactedError()'s secret-redaction contract,
    // so it promises a same-class, same-message, same-details rebuild rather than object identity.
    expect(outcome.results[0]?.error).toStrictEqual(violation);
    expect(outcome.results[0]?.error).not.toBe(original);
  });

  it('omits a caught-error screenshot when only its raw accessibility tree contains a resolved secret', async () => {
    const secretRef = '{{secrets.catch_evidence}}';
    const secretValue = 'AMBERCAST_SECRET_CATCH_EVIDENCE_VALUE';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]), {
      snapshot: { accessibilityTree: { text: `token=${secretValue}` }, screenshot: new Uint8Array([6]) },
      onPerform(action) {
        if (action.type === 'navigate') {
          throw new Error('detached page');
        }
      },
    });
    const screenshot = vi.spyOn(session, 'screenshot');
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const writeBinary = vi.spyOn(recordingStorage.storage, 'writeBinary');
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'open-dashboard', kind: 'action', action: 'navigate', url: '/dashboard' },
    ], elementGrounding(['fill-secret'], {}, FINGERPRINT, { 'fill-secret': PASSWORD_FILL_SECRET_DIGEST }));

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const step = outcome.results[0]?.result.steps.at(-1);

    expect(step).toMatchObject({ kind: 'environment', screenshotOmitted: 'secret-detected' });
    expect(step).not.toHaveProperty('screenshot');
    expect(step).not.toHaveProperty('expected');
    expect(step).not.toHaveProperty('actual');
    expect(screenshot).not.toHaveBeenCalled();
    expect(writeBinary).not.toHaveBeenCalled();
  });

  it('redacts raw assertion and accessibility evidence before it reaches the result', async () => {
    const secretRef = '{{secrets.redaction_evidence}}';
    const secretValue = 'secret-"quoted\\value';
    const capturedValue = 'captured-value';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: capturedValue, value: '' }]]),
      assertOutcome: { passed: false, message: `actual ${secretValue} ${capturedValue}` },
      snapshot: {
        accessibilityTree: { [`key ${secretValue}`]: `value ${capturedValue} ${secretValue}` },
        screenshot: new Uint8Array([7]),
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [
      { id: 'fill-secret', kind: 'action', action: 'fill-secret', target: PASSWORD, intent: PASSWORD_INTENT, secretRef },
      { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
      { id: 'assert-token', kind: 'assert', check: 'text-visible', text: 'Token {{run.token}}' },
    ], elementGrounding(['fill-secret', 'capture-token'], {}, FINGERPRINT, { 'fill-secret': PASSWORD_FILL_SECRET_DIGEST, 'capture-token': EMAIL_CAPTURE_DIGEST }));

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const result = outcome.results[0]?.result;
    const step = result?.steps.at(-1);

    expect(step).toMatchObject({
      expected: 'Text "Token {{run.token}}" is visible.',
      actual: `actual ${secretRef} {{run.token}}`,
      screenshotOmitted: 'secret-detected',
      observed: { accessibilitySnapshot: expect.any(String) },
    });
    expect(step?.observed?.accessibilitySnapshot).toContain(secretRef);
    expect(step?.observed?.accessibilitySnapshot).toContain('{{run.token}}');
    expect(JSON.stringify(result)).not.toContain(secretValue);
    expect(JSON.stringify(result)).not.toContain(capturedValue);
    const parsed = RunResult.safeParse(result);
    expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
  });

  it('returns a pre-launch error without attempting to attach browser evidence', async () => {
    const driver = createFakeUiExecutor(() => createFakeBrowserSession(new Map()));
    vi.spyOn(driver, 'launch').mockRejectedValue(new BrowserLaunchFailedError('launch failed'));
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => driver) });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'open-dashboard', kind: 'action', action: 'navigate', url: '/dashboard' }]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    // SPEC-14: launch is attempted at the first step, so that step owns the error.
    expect(outcome.results[0]?.result).toMatchObject({
      status: 'error',
      steps: [{ id: 'open-dashboard', status: 'error', kind: 'environment', target: 'web' }],
    });
  });

  it('does not capture failure evidence for passing or duplicate literal cases', async () => {
    const passingSession = createFakeBrowserSession(new Map());
    const screenshot = vi.spyOn(passingSession, 'screenshot');
    const accessibilitySnapshot = vi.spyOn(passingSession, 'accessibilitySnapshot');
    const { deps, recordingStorage } = createScenario({ uiExecutor: vi.fn(() => createFakeUiExecutor(() => passingSession)) });
    const writeBinary = vi.spyOn(recordingStorage.storage, 'writeBinary');
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [{ id: 'open-dashboard', kind: 'action', action: 'navigate', url: '/dashboard' }]);

    const outcome = await run(deps, { ...DEFAULT_OPTIONS, files: [testPath, testPath] });

    expect(outcome.results).toHaveLength(1);
    expect(screenshot).not.toHaveBeenCalled();
    expect(accessibilitySnapshot).not.toHaveBeenCalled();
    expect(writeBinary).not.toHaveBeenCalled();
  });
});

describe('run credential-literal symmetry', () => {
  it.each(CREDENTIAL_LITERALS)('rejects a fresh-agentic fill with %s before the browser action', async (_description, value, detector) => {
    const session = createFakeBrowserSession(liveEntries([EMAIL]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill', element: EMAIL, value });
        await request.controller.evaluateAssert(passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);
    recordingStorage.writes.length = 0;

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.details).toEqual({ detector });
    expect(JSON.stringify(error?.details ?? {})).not.toContain(value);
    expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
    expect(recordingStorage.writes).toEqual([]);
  });

  it.each(CREDENTIAL_LITERALS)('rejects a stored fill with %s before replay or fresh-agentic fallback', async (_description, value, detector) => {
    const session = createFakeBrowserSession(liveEntries([EMAIL]));
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep()],
      aiGrounding(legacyTrace([{ type: 'fill', element: EMAIL, value }], [passingText('Dashboard')])),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.details).toEqual({ detector });
    expect(JSON.stringify(error?.details ?? {})).not.toContain(value);
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it('accepts a fresh-agentic fill with the original symbol-containing literal outside the token shape', async () => {
    const value = 'aB3!dE5@fG7#hI9$jK2%mN4^pQ6&rS8T';
    const session = createFakeBrowserSession(liveEntries([EMAIL]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill', element: EMAIL, value });
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).not.toBeInstanceOf(IntegrityViolationError);
  });

  it.each([
    ['navigate URL', async (request: AiAgenticRequest, target: ElementRef, literal: string) => {
      await request.controller.perform({ type: 'navigate', url: literal });
    }],
    ['text-visible assertion text', async (request: AiAgenticRequest, target: ElementRef, literal: string) => {
      await request.controller.evaluateAssert({ type: 'assert', check: 'text-visible', text: literal });
    }],
    ['text-equals assertion text', async (request: AiAgenticRequest, target: ElementRef, literal: string) => {
      await request.controller.evaluateAssert({ type: 'assert', check: 'text-equals', element: target, text: literal });
    }],
    ['URL-match assertion pattern', async (request: AiAgenticRequest, _target: ElementRef, literal: string) => {
      await request.controller.evaluateAssert({ type: 'assert', check: 'url-matches', pattern: literal });
    }],
    ['fill target name', async (request: AiAgenticRequest, target: ElementRef) => {
      await request.controller.perform({ type: 'fill', element: target, value: 'ordinary fill value' });
    }],
  ] as const)('does not apply the fill-value heuristic to fresh-agentic %s', async (_description, script) => {
    const literal = 'sk-scope-exclusion-value';
    const credentialShapedTarget: ElementRef = { ...EMAIL, name: literal };
    const session = createFakeBrowserSession(liveEntries([EMAIL, credentialShapedTarget]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await script(request, credentialShapedTarget, literal);
        await request.controller.perform({ type: 'navigate', url: '/dashboard' });
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep()]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
  });

  it.each([
    ['navigate URL', (target: ElementRef, literal: string) => coveredTrace(
      [{ type: 'navigate', url: literal }],
      [passingText('Dashboard')],
    )],
    ['text-visible assertion text', (_target: ElementRef, literal: string) => coveredTrace(
      [],
      [{ type: 'assert', check: 'text-visible', text: literal }],
    )],
    ['text-equals assertion text', (target: ElementRef, literal: string) => coveredTrace(
      [],
      [{ type: 'assert', check: 'text-equals', element: target, text: literal }],
    )],
    ['URL-match assertion pattern', (_target: ElementRef, literal: string) => coveredTrace(
      [{ type: 'assert', check: 'url-matches', pattern: literal }],
      [passingText('Dashboard')],
    )],
    ['fill target name', (target: ElementRef) => coveredTrace(
      [{ type: 'fill', element: target, value: 'ordinary fill value' }],
      [passingText('Dashboard')],
    )],
  ] as const)('does not apply the fill-value heuristic to stored-trace %s', async (_description, buildTrace) => {
    const literal = 'sk-scope-exclusion-value';
    const credentialShapedTarget: ElementRef = { ...EMAIL, name: literal };
    const session = createFakeBrowserSession(liveEntries([EMAIL, credentialShapedTarget]));
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep()],
      aiGrounding(buildTrace(credentialShapedTarget, literal)),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it('keeps the known-resolved-secret rejection ahead of the fresh-agentic fill heuristic', async () => {
    const secretRef = '{{secrets.auth.overlap}}';
    const secretValue = 'sk-overlap-secret-value';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        await request.controller.perform({ type: 'fill', element: EMAIL, value: secretValue });
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep('recorded-ai', [secretRef])]);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.message).toBe('The AI adapter supplied a materialized value instead of an unresolved reference.');
    expect(error?.details).toBeUndefined();
  });

  it('keeps the known-resolved-secret rejection ahead of the stored-trace fill heuristic', async () => {
    const secretRef = '{{secrets.auth.overlap}}';
    const secretValue = 'sk-overlap-secret-value';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]));
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(legacyTrace([
        { type: 'fill-secret', element: PASSWORD, secretRef },
        { type: 'fill', element: EMAIL, value: secretValue },
      ], [passingText('Dashboard')])),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.message).toBe('An AI trace contains a materialized secret value.');
    expect(error?.details).toBeUndefined();
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it.each([
    ['click', async (request: AiAgenticRequest, target: ElementRef) => {
      await request.controller.perform({ type: 'click', element: target });
    }],
    ['press', async (request: AiAgenticRequest, target: ElementRef) => {
      await request.controller.perform({ type: 'press', element: target, key: 'Enter' });
    }],
  ] as const)('rejects a resolved secret echoed in a fresh-agentic %s target name', async (_description, perform) => {
    const secretRef = '{{secrets.auth.target_name}}';
    const secretValue = 'TARGET-NAME-SECRET-VALUE';
    const secretNamedTarget: ElementRef = { strategy: 'accessibility', role: 'button', name: secretValue };
    const session = createFakeBrowserSession(liveEntries([PASSWORD, secretNamedTarget]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        await perform(request, secretNamedTarget);
        await request.controller.evaluateAssert(passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep('recorded-ai', [secretRef])]);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.message).toBe('The AI adapter supplied a materialized value instead of an unresolved reference.');
    expect(error?.details).toBeUndefined();
    expect(JSON.stringify(error?.details ?? {})).not.toContain(secretValue);
    expect(session.operations().filter((operation) => operation.type === 'perform')).toEqual([]);
  });

  it.each([
    ['click', (target: ElementRef) => legacyTrace([
      { type: 'fill-secret', element: PASSWORD, secretRef: '{{secrets.auth.target_name}}' },
      { type: 'click', element: target },
    ], [passingText('Dashboard')])],
    ['press', (target: ElementRef) => legacyTrace([
      { type: 'fill-secret', element: PASSWORD, secretRef: '{{secrets.auth.target_name}}' },
      { type: 'press', element: target, key: 'Enter' },
    ], [passingText('Dashboard')])],
  ] as const)('rejects a resolved secret echoed in a stored-trace %s target name before replay', async (_description, buildTrace) => {
    const secretRef = '{{secrets.auth.target_name}}';
    const secretValue = 'TARGET-NAME-SECRET-VALUE';
    const secretNamedTarget: ElementRef = { strategy: 'accessibility', role: 'button', name: secretValue };
    const session = createFakeBrowserSession(liveEntries([PASSWORD, secretNamedTarget]));
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(buildTrace(secretNamedTarget)),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.message).toBe('An AI trace contains a materialized secret value.');
    expect(error?.details).toBeUndefined();
    expect(JSON.stringify(error?.details ?? {})).not.toContain(secretValue);
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it.each([
    [
      'type',
      new Map([['{{secrets.trace.type}}', 'click']]),
      coveredTrace([
        { type: 'fill-secret', element: PASSWORD, secretRef: '{{secrets.trace.type}}' },
        { type: 'click', element: SUBMIT },
      ], [passingText('Dashboard')]),
    ],
    [
      'check',
      new Map([['{{secrets.trace.check}}', 'element-visible']]),
      coveredTrace([
        { type: 'fill-secret', element: PASSWORD, secretRef: '{{secrets.trace.check}}' },
      ], [{ type: 'assert', check: 'element-visible', element: SUBMIT }]),
    ],
    [
      'target.strategy',
      new Map([['{{secrets.trace.strategy}}', 'accessibility']]),
      coveredTrace([
        { type: 'fill-secret', element: PASSWORD, secretRef: '{{secrets.trace.strategy}}' },
        { type: 'click', element: SUBMIT },
      ], [passingText('Dashboard')]),
    ],
    [
      'key',
      new Map([['{{secrets.trace.key}}', 'Enter']]),
      coveredTrace([
        { type: 'fill-secret', element: PASSWORD, secretRef: '{{secrets.trace.key}}' },
        { type: 'press', element: SUBMIT, key: 'Enter' },
      ], [passingText('Dashboard')]),
    ],
    [
      'secretRef',
      new Map([
        ['{{secrets.trace.token}}', 'first-secret-value'],
        ['{{secrets.trace.tok}}', 'tok'],
      ]),
      coveredTrace([
        { type: 'fill-secret', element: PASSWORD, secretRef: '{{secrets.trace.token}}' },
        { type: 'fill-secret', element: PASSWORD, secretRef: '{{secrets.trace.tok}}' },
      ], [passingText('Dashboard')]),
    ],
  ] as const)('permits incidental resolved-secret matches in stored-trace %s closed vocabulary', async (_path, secretValues, priorTrace) => {
    const secretRefs = [...secretValues.keys()];
    const session = createFakeBrowserSession(liveEntries([PASSWORD, SUBMIT]));
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(secretValues),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', secretRefs)],
      aiGrounding(priorTrace),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  /*
   * The same `TRACE_ENTRY_CLOSED_VOCABULARY_PATHS` exclusion backs both call
   * sites of `traceEntryContainsResolvedSecret`, so a resolved secret that
   * happens to equal a `type`/`check`/`target.strategy`/`key`/`secretRef`
   * literal must not be misread as a leaked secret on path B either (#157).
   *
   * Every row ends with `snapshotForResolution()` rather than a passing
   * trailing assertion. `finalize()` only persists a new grounding entry
   * after a passing, trailing assertion; the grounding-persistence boundary's
   * own `jsonContainsResolvedSecret` call has no closed-vocabulary exclusion
   * (unlike the trace-entry scan), so a passing row would be correctly waved
   * through the check this test targets and then incorrectly rejected by the
   * unrelated, unexcluded persistence check — defeating the test. Ending in a
   * snapshot keeps the journal unpersisted, isolating the trace-entry-level
   * contract under test.
   *
   * The `secretRef` row resolves its two secrets in the reverse order from
   * the stored-trace version: path B has no whole-trace pre-resolution pass,
   * so the shorter secret (`'tok'`) must already be resolved by an earlier
   * `fill-secret` call before the entry whose own `secretRef` field text
   * contains it as a substring (`'{{secrets.trace.token}}'`) is scanned —
   * otherwise the row would pass even without the exclusion.
   */
  it.each([
    [
      'type',
      new Map([['{{secrets.trace.type}}', 'click']]),
      async (request: AiAgenticRequest, secretRefs: readonly string[]) => {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: secretRefs[0]! });
        await request.controller.perform({ type: 'click', element: SUBMIT });
      },
    ],
    [
      'check',
      new Map([['{{secrets.trace.check}}', 'element-visible']]),
      async (request: AiAgenticRequest, secretRefs: readonly string[]) => {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: secretRefs[0]! });
        await request.controller.evaluateAssert({ type: 'assert', check: 'element-visible', element: SUBMIT });
      },
    ],
    [
      'target.strategy',
      new Map([['{{secrets.trace.strategy}}', 'accessibility']]),
      async (request: AiAgenticRequest, secretRefs: readonly string[]) => {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: secretRefs[0]! });
        await request.controller.perform({ type: 'click', element: SUBMIT });
      },
    ],
    [
      'key',
      new Map([['{{secrets.trace.key}}', 'Enter']]),
      async (request: AiAgenticRequest, secretRefs: readonly string[]) => {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: secretRefs[0]! });
        await request.controller.perform({ type: 'press', element: SUBMIT, key: 'Enter' });
      },
    ],
    [
      'secretRef',
      new Map([
        ['{{secrets.trace.tok}}', 'tok'],
        ['{{secrets.trace.token}}', 'first-secret-value'],
      ]),
      async (request: AiAgenticRequest, secretRefs: readonly string[]) => {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: secretRefs[0]! });
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef: secretRefs[1]! });
      },
    ],
  ] as const)('permits incidental resolved-secret matches in fresh-agentic %s closed vocabulary', async (_path, secretValues, performOffendingCalls) => {
    const secretRefs = [...secretValues.keys()];
    const session = createFakeBrowserSession(liveEntries([PASSWORD, SUBMIT]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await performOffendingCalls(request, secretRefs);
        await request.controller.snapshotForResolution();
        return { outcome: 'success' };
      },
    });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(secretValues),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep('recorded-ai', secretRefs)]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
    expect(resolveAiExecutor).toHaveBeenCalledTimes(1);
    expect(aiCalls(events)).toEqual([expectedAiCall('ai-1', 'recorded-ai')]);
  });

  it('does not scan object keys while inspecting stored traces', async () => {
    const secretRef = '{{secrets.trace.object_key}}';
    const secretValue = 'target';
    const priorTrace = coveredTrace([
      { type: 'fill-secret', element: PASSWORD, secretRef },
      { type: 'click', element: SUBMIT },
    ], [passingText('Dashboard')]);
    const scannedValues = [
      'fill-secret', PASSWORD.strategy, PASSWORD.role, PASSWORD.name, secretRef,
      'click', SUBMIT.strategy, SUBMIT.role, SUBMIT.name,
      'assert', 'text-visible', 'Dashboard',
    ];
    expect(scannedValues.some((value) => value.includes(secretValue))).toBe(false);
    const session = createFakeBrowserSession(liveEntries([PASSWORD, SUBMIT]));
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(priorTrace),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it('does not treat a fill-secret reference name containing its resolved value as materialized in fresh-agentic execution', async () => {
    const secretRef = '{{secrets.auth.tok}}';
    const secretValue = 'tok';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        await request.controller.snapshotForResolution();
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep('recorded-ai', [secretRef])]);

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
  });

  it('does not treat a fill-secret reference name containing its resolved value as materialized before stored-trace replay', async () => {
    const secretRef = '{{secrets.auth.tok}}';
    const secretValue = 'tok';
    const session = createFakeBrowserSession(liveEntries([PASSWORD]));
    const executor = createFakeAiExecutor();
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(coveredTrace([
        { type: 'fill-secret', element: PASSWORD, secretRef },
      ], [passingText('Dashboard')])),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
  });

  it('rejects a resolved secret echoed in a fresh-agentic fill-secret target name', async () => {
    const secretRef = '{{secrets.auth.fill_secret_target_name}}';
    const secretValue = 'FILL-SECRET-TARGET-NAME-VALUE';
    const secretNamedTarget: ElementRef = { strategy: 'accessibility', role: 'textbox', name: secretValue };
    const session = createFakeBrowserSession(liveEntries([PASSWORD, secretNamedTarget]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        await request.controller.perform({ type: 'fill-secret', element: secretNamedTarget, secretRef });
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep('recorded-ai', [secretRef])]);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.message).toBe('The AI adapter supplied a materialized value instead of an unresolved reference.');
    expect(error?.details).toBeUndefined();
    expect(JSON.stringify(error?.details ?? {})).not.toContain(secretValue);
    expect(session.operations().filter((operation) => operation.type === 'fill-secret')).toHaveLength(1);
  });

  /*
   * `target.role` is scanned like any other trace field — it is not in
   * `TRACE_ENTRY_CLOSED_VOCABULARY_PATHS` — so a resolved secret echoed into
   * an ARIA role must be rejected the same way on both replay paths, because
   * `traceEntryContainsResolvedSecret` backs `preScanTraceEntry` (path C) and
   * `assertNoMaterializedLiteral` (path B) alike (#157).
   *
   * Unlike path C, which pre-scans a whole historical trace before any
   * browser operation, path B has no such pre-pass: the secret must already
   * be resolved by an earlier `fill-secret` call before the role-echoing
   * action can even be attempted, so every row primes `resolvedSecrets` with
   * one `fill-secret` first. That priming call is itself a real session
   * operation, so a plain `session.operations()` toEqual([]) assertion
   * (path C's shape) would not hold here; each row instead carries the
   * operation-type its own offending call would have produced, plus the
   * count expected to have completed before the rejection, and the shared
   * assertion body filters on that rather than hard-coding per-row logic.
   */
  it.each([
    [
      'click',
      (secretRef: string, target: ElementRef) => async (request: AiAgenticRequest) => {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        await request.controller.perform({ type: 'click', element: target });
      },
      'perform',
      0,
    ],
    [
      'press',
      (secretRef: string, target: ElementRef) => async (request: AiAgenticRequest) => {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        await request.controller.perform({ type: 'press', element: target, key: 'Enter' });
      },
      'perform',
      0,
    ],
    [
      'fill-secret',
      (secretRef: string, target: ElementRef) => async (request: AiAgenticRequest) => {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        await request.controller.perform({ type: 'fill-secret', element: target, secretRef });
      },
      'fill-secret',
      1,
    ],
    [
      'element-visible',
      (secretRef: string, target: ElementRef) => async (request: AiAgenticRequest) => {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        await request.controller.evaluateAssert({ type: 'assert', check: 'element-visible', element: target });
      },
      'evaluate-assert',
      0,
    ],
    [
      'element-count',
      (secretRef: string, target: ElementRef) => async (request: AiAgenticRequest) => {
        await request.controller.perform({ type: 'fill-secret', element: PASSWORD, secretRef });
        await request.controller.evaluateAssert({ type: 'assert', check: 'element-count', element: target, count: 1 });
      },
      'evaluate-assert',
      0,
    ],
  ] as const)('rejects a materialized secret in a fresh-agentic %s target role', async (_description, buildActions, operationType, expectedCount) => {
    const secretRef = '{{secrets.auth.target_role}}';
    const secretValue = 'TARGET-ROLE-SECRET-VALUE';
    const secretRoleTarget: ElementRef = { strategy: 'accessibility', role: secretValue, name: 'Secret-independent target' };
    const session = createFakeBrowserSession(liveEntries([PASSWORD, secretRoleTarget]));
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await buildActions(secretRef, secretRoleTarget)(request);
        return { outcome: 'success' };
      },
    });
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(recordingStorage.storage, testPath, [aiStep('recorded-ai', [secretRef])]);

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.message).toBe('The AI adapter supplied a materialized value instead of an unresolved reference.');
    expect(error?.details).toBeUndefined();
    expect(JSON.stringify(error?.details ?? {})).not.toContain(secretValue);
    expect(session.operations().filter((operation) => operation.type === operationType)).toHaveLength(expectedCount);
    expect(resolveAiExecutor).toHaveBeenCalledTimes(1);
  });

  it('rejects a resolved secret echoed in a stored fill-secret target name before replay', async () => {
    const secretRef = '{{secrets.auth.fill_secret_target_name}}';
    const secretValue = 'FILL-SECRET-TARGET-NAME-VALUE';
    const secretNamedTarget: ElementRef = { strategy: 'accessibility', role: 'textbox', name: secretValue };
    const session = createFakeBrowserSession(liveEntries([PASSWORD, secretNamedTarget]));
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      secrets: createFakeSecretsProvider(new Map([[secretRef, secretValue]])),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage, 'login.test.md', PROMPT);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [aiStep('recorded-ai', [secretRef])],
      aiGrounding(legacyTrace([
        { type: 'fill-secret', element: PASSWORD, secretRef },
        { type: 'fill-secret', element: secretNamedTarget, secretRef },
      ], [passingText('Dashboard')])),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);
    const error = outcome.results[0]?.error;

    expect(error).toBeInstanceOf(IntegrityViolationError);
    expect(error?.message).toBe('An AI trace contains a materialized secret value.');
    expect(error?.details).toBeUndefined();
    expect(JSON.stringify(error?.details ?? {})).not.toContain(secretValue);
    expect(session.operations()).toEqual([]);
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it.each([
    ['fill value', async (request: AiAgenticRequest, runValue: string) => {
      await request.controller.perform({ type: 'fill', element: PASSWORD, value: runValue });
    }],
    ['text-visible assertion text', async (request: AiAgenticRequest, runValue: string) => {
      await request.controller.evaluateAssert({ type: 'assert', check: 'text-visible', text: runValue });
    }],
    ['text-equals assertion text', async (request: AiAgenticRequest, runValue: string) => {
      await request.controller.evaluateAssert({ type: 'assert', check: 'text-equals', element: PASSWORD, text: runValue });
    }],
    ['URL-match assertion pattern', async (request: AiAgenticRequest, runValue: string) => {
      await request.controller.evaluateAssert({ type: 'assert', check: 'url-matches', pattern: runValue });
    }],
  ] as const)('continues to reject an exact captured run value in fresh-agentic %s', async (_description, emit) => {
    const runValue = 'CAPTURED-RUN-EXACT-VALUE';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: runValue, value: '' }]]),
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await emit(request, runValue);
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
        aiStep(),
      ],
      elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(outcome.results[0]?.error?.message).toBe('The AI adapter supplied a materialized value instead of an unresolved reference.');
  });

  it('permits a fresh-agentic fill whose high-entropy content is fully explained by a captured run value', async () => {
    const runValue = 'aB3!dE5@fG7#hI9$jK2%mN4^pQ6&rS8T';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: runValue, value: '' }]]),
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill', element: PASSWORD, value: `welcome-${runValue}` });
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
        aiStep(),
      ],
      elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
  });

  it('permits a fresh-agentic fill whose overlapping captured value is stripped longest-first', async () => {
    const capturedPrefix = 'aB3!dE5@';
    const capturedToken = `${capturedPrefix}fG7#hI9$jK2%mN4^pQ6&rS8T`;
    const session = createFakeBrowserSession(liveEntries([EMAIL, SUBMIT, PASSWORD]), {
      captureValues: new Map([
        [elementRefKey(EMAIL), { text: capturedPrefix, value: '' }],
        [elementRefKey(SUBMIT), { text: capturedToken, value: '' }],
      ]),
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill', element: PASSWORD, value: `welcome-${capturedToken}` });
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'capture-prefix', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'prefix' },
        { id: 'capture-token', kind: 'capture', target: SUBMIT, intent: SUBMIT_INTENT, variable: 'token' },
        aiStep(),
      ],
      elementGrounding(['capture-prefix', 'capture-token'], { 'capture-token': SUBMIT }, FINGERPRINT, { 'capture-prefix': EMAIL_CAPTURE_DIGEST, 'capture-token': SUBMIT_CAPTURE_DIGEST }),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
  });

  it('permits a stored fill whose high-entropy content is fully explained by a captured run value', async () => {
    const runValue = 'aB3!dE5@fG7#hI9$jK2%mN4^pQ6&rS8T';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: runValue, value: '' }]]),
    });
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
        aiStep(),
      ],
      {
        ...elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }),
        ...aiGrounding(coveredTrace([
          { type: 'fill', element: PASSWORD, value: `welcome-${runValue}` },
        ], [passingText('Dashboard')])),
      },
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it.each([
    ['sk prefix', 'sk-live-secret-value', 'credential-prefix-sk'],
    ['GitHub token prefix', 'ghp_secret-value', 'credential-prefix-ghp'],
    ['AWS access-key prefix', 'AKIASECRET123456789', 'credential-prefix-aws-access-key'],
  ] as const)('does not exempt a fresh-agentic %s fill when it also contains a captured run value', async (_description, literal, detector) => {
    const runValue = 'captured-run-value';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: runValue, value: '' }]]),
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill', element: PASSWORD, value: `${literal}-${runValue}` });
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
        aiStep(),
      ],
      elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(outcome.results[0]?.error?.details).toEqual({ detector });
  });

  it.each([
    ['sk prefix', 'sk-live-secret-value', 'credential-prefix-sk'],
    ['GitHub token prefix', 'ghp_secret-value', 'credential-prefix-ghp'],
    ['AWS access-key prefix', 'AKIASECRET123456789', 'credential-prefix-aws-access-key'],
  ] as const)('does not exempt a stored %s fill when it also contains a captured run value', async (_description, literal, detector) => {
    const runValue = 'captured-run-value';
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: runValue, value: '' }]]),
    });
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
        aiStep(),
      ],
      {
        ...elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }),
        ...aiGrounding(legacyTrace([
          { type: 'fill', element: PASSWORD, value: `${literal}-${runValue}` },
        ], [passingText('Dashboard')])),
      },
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(outcome.results[0]?.error?.details).toEqual({ detector });
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  it('rejects a fresh-agentic high-entropy fill whose residue is not a captured run value', async () => {
    const capturedValue = 'ordinary-case-value';
    const fabricatedValue = HIGH_ENTROPY_TOKEN_LITERAL;
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: capturedValue, value: '' }]]),
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill', element: PASSWORD, value: `${capturedValue}${fabricatedValue}` });
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
        aiStep(),
      ],
      elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(outcome.results[0]?.error?.details).toEqual({ detector: 'high-entropy-token' });
  });

  it('rejects a stored high-entropy fill whose residue is not a captured run value', async () => {
    const capturedValue = 'ordinary-case-value';
    const fabricatedValue = HIGH_ENTROPY_TOKEN_LITERAL;
    const session = createFakeBrowserSession(liveEntries([EMAIL, PASSWORD]), {
      captureValues: new Map([[elementRefKey(EMAIL), { text: capturedValue, value: '' }]]),
    });
    const executor = createFakeAiExecutor();
    const resolveAiExecutor = vi.fn<RunDeps['resolveAiExecutor']>(async () => executor);
    const { deps, events, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'capture-token', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'token' },
        aiStep(),
      ],
      {
        ...elementGrounding(['capture-token'], {}, FINGERPRINT, { 'capture-token': EMAIL_CAPTURE_DIGEST }),
        ...aiGrounding(legacyTrace([
          { type: 'fill', element: PASSWORD, value: `${capturedValue}${fabricatedValue}` },
        ], [passingText('Dashboard')])),
      },
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.error).toBeInstanceOf(IntegrityViolationError);
    expect(outcome.results[0]?.error?.details).toEqual({ detector: 'high-entropy-token' });
    expect(resolveAiExecutor).not.toHaveBeenCalled();
    expect(aiCalls(events)).toEqual([]);
  });

  // The heuristic intentionally permits values assembled entirely from trusted captured partitions; the separate trace-entry scan is the hard boundary for known resolved secrets.
  it('permits a fresh-agentic fill reassembled from two captured high-entropy-token partitions', async () => {
    const secretShapedValue = HIGH_ENTROPY_TOKEN_LITERAL;
    const firstPartition = secretShapedValue.slice(0, secretShapedValue.length / 2);
    const secondPartition = secretShapedValue.slice(secretShapedValue.length / 2);
    const session = createFakeBrowserSession(liveEntries([EMAIL, SUBMIT, PASSWORD]), {
      captureValues: new Map([
        [elementRefKey(EMAIL), { text: firstPartition, value: '' }],
        [elementRefKey(SUBMIT), { text: secondPartition, value: '' }],
      ]),
    });
    const executor = createFakeAiExecutor({
      async executeAgentic(request) {
        await request.controller.perform({ type: 'fill', element: PASSWORD, value: secretShapedValue });
        await evaluateTerminalAssert(request, passingText('Dashboard'));
        return { outcome: 'success' };
      },
    });
    const { deps, recordingStorage } = createScenario({
      uiExecutor: vi.fn(() => createFakeUiExecutor(() => session)),
      resolveAiExecutor: async () => executor,
    });
    const testPath = await writePrompt(recordingStorage.storage);
    await seedFreshArtifacts(
      recordingStorage.storage,
      testPath,
      [
        { id: 'capture-first', kind: 'capture', target: EMAIL, intent: EMAIL_INTENT, variable: 'first' },
        { id: 'capture-second', kind: 'capture', target: SUBMIT, intent: SUBMIT_INTENT, variable: 'second' },
        aiStep(),
      ],
      elementGrounding(['capture-first', 'capture-second'], {}, FINGERPRINT, { 'capture-first': EMAIL_CAPTURE_DIGEST, 'capture-second': SUBMIT_CAPTURE_DIGEST }),
    );

    const outcome = await run(deps, DEFAULT_OPTIONS);

    expect(outcome.results[0]?.result.status).toBe('passed');
    expect(outcome.results[0]?.error).toBeUndefined();
  });
});
