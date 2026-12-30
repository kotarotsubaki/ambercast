import { basename } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computePlanProducerBundleFingerprint, liveProducerBundleInputs, planProducerBundleFingerprint, planProducerBundleManifest } from '#core/ai/plan-producer-bundle.js';
import { GENERATE_PLAN_TASK_INSTRUCTION, promptTemplateFingerprint } from '#core/ai/prompt-envelope.js';
import { toCanonicalArtifactText } from '#core/ir/canonical-json.js';
import { AiResponseInvalidError } from '#core/errors/ai-response-invalid-error.js';
import { computeInputsDigest, computePlanDigest } from '#core/ir/digest.js';
import { normalizeTestMd } from '#core/ir/normalize.js';
import { PLAN_SCHEMA_VERSION, PlanDocument, Step, type GeneratedPlanResponse, type JsonValueT } from '#core/ir/schema.js';
import type { AiExecuteRequest } from '#ports/ai.js';
import { check } from '#usecases/check.js';
import { generate, type GenerateDeps, type GenerateOptions } from '#usecases/generate.js';
import { buildGenerateReport } from '#usecases/generate-report.js';
import { heal } from '#usecases/heal.js';
import { buildHealReport } from '#usecases/heal-report.js';
import { createFakeAiExecutor } from '../../doubles/fake-ai-executor.js';
import { createRecordingEventSink } from '../../doubles/create-recording-event-sink.js';
import { createScenario, DEFAULT_OPTIONS, RESOLVED_TARGETS, RUNS_DIR, seedFreshArtifacts, TARGETS, writePrompt } from '../../support/generate-scenario.js';
import { createScenario as createHealScenario, OPTIONS as HEAL_OPTIONS } from '../../support/heal-scenario.js';
import { assertDiagnosable, assertNoSecretDisclosure, collectStorageArtifacts } from '../../support/report-assertions.js';
import { savedState, STATE_PATH, stateStorage } from '../../support/storage-state-scenario.js';

const INSTRUCTION = 'If the prompt requires a browser state that the plan does not establish, such as being signed out after an earlier step signed in on the same target, add one item to assumptions that starts with "Not covered by this plan: " and names that requirement. A target with savedBrowserState: true loads a saved browser state; whether it is signed in is unknown.';
const OLD_TEMPLATE = 'eaab184adf65c09f280fea2da24d60ce0fe7d75f5d1a228acdb1ce0683a51193';
const OLD_BUNDLE = '7edad69d3c071ac4acbf39a7c4637dea55ce59ba9d557cf3d23b53c1cd424693';
const PROMPT = '# Dashboard\n\nOpen the dashboard, then verify it while signed out.\n';
const GUEST = { ...TARGETS.web, description: 'A signed-out visitor' };
const SINGLE = RESOLVED_TARGETS;
const MULTIPLE = { web: SINGLE.web, guest: { ...SINGLE.web, ...GUEST } };
const WITH_STATE = { ...SINGLE.web, storageState: STATE_PATH };
const UNUSED_STATE_PATH = '/workspace/private/marker-unused-state-xyz.json';
const sharedState = savedState();
const STATE = {
  cookies: [{ ...sharedState.cookies[0]!, domain: 'marker-cookie-domain.test' }],
  origins: [{ ...sharedState.origins[0]!, origin: 'https://marker-storage-origin.test' }],
};
const STATE_MARKERS = {
  configuredPath: STATE_PATH,
  fileName: basename(STATE_PATH),
  cookieName: STATE.cookies[0]!.name,
  cookieValue: STATE.cookies[0]!.value,
  cookieDomain: STATE.cookies[0]!.domain,
  origin: STATE.origins[0]!.origin,
  localKey: STATE.origins[0]!.localStorage[0]!.name,
  localValue: STATE.origins[0]!.localStorage[0]!.value,
};
const TARGET_CASES = [
  { label: 'single target', targets: SINGLE },
  { label: 'several targets', targets: MULTIPLE },
];

function navigate(target: string, url = '/dashboard') {
  return { id: `open-${target}`, kind: 'action', action: 'navigate', target, url } as const;
}

async function generationFixture(targets: GenerateDeps['config']['targets'], assumptions?: string[], retry = false, target = 'web') {
  const base = createScenario();
  const scenario = createScenario({ config: { ...base.deps.config, targets } });
  const file = await writePrompt(scenario.deps.storage, 'login.test.md', PROMPT);
  const data: GeneratedPlanResponse = { steps: [navigate(target)], ambiguities: [], ...(assumptions === undefined ? {} : { assumptions }) };
  if (retry) {
    scenario.execute.mockRejectedValueOnce(new AiResponseInvalidError('The provider returned an invalid plan.'));
  }
  scenario.execute.mockResolvedValue({ data, raw: JSON.stringify(data) });
  return { ...scenario, file, planPath: scenario.deps.layout.planPathFor(file) };
}

function count(text: string) {
  return text.split(INSTRUCTION).length - 1;
}

function expectInstruction(prompt: string) {
  expect.soft(count(prompt), 'browser-state instruction occurrences').toBe(1);
  expect.soft(prompt.endsWith(`assumptions. ${INSTRUCTION}`), 'browser-state instruction at the end').toBe(true);
}

function requestTargets(request: AiExecuteRequest<unknown>) {
  expect(request.context).toHaveProperty('targets');
  return (request.context as { targets: Record<string, object> }).targets;
}

async function stage3Fixture(several: boolean, withState = false, assumptions?: string[], candidatePasses = true) {
  const planTargets = several ? { web: TARGETS.web, guest: TARGETS.web } : TARGETS;
  const candidate = {
    steps: Object.keys(planTargets).map(name => navigate(name, !candidatePasses && name === 'web' ? 'http://[' : '/dashboard')),
    ambiguities: [],
    ...(assumptions === undefined ? {} : { assumptions }),
  };
  const executor = createFakeAiExecutor({
    execute: (request) => {
      const data = request.prompt.includes(GENERATE_PLAN_TASK_INSTRUCTION) ? candidate : { steps: [], ambiguities: [] };
      return { data, raw: JSON.stringify(data) };
    },
  });
  const scenario = await createHealScenario({
    prompt: PROMPT,
    steps: Object.keys(planTargets).map(name => Step.parse(navigate(name, name === 'web' ? 'http://[' : '/dashboard'))),
    grounding: {},
    targets: planTargets,
    aiExecutor: executor,
  });
  const events = createRecordingEventSink();
  const targets = {
    ...scenario.deps.config.targets,
    ...(several ? { guest: { ...scenario.deps.config.targets.guest!, ...GUEST } } : {}),
    ...(withState ? {
      web: { ...scenario.deps.config.targets.web!, storageState: STATE_PATH },
      unused: { ...scenario.deps.config.targets.web!, storageState: UNUSED_STATE_PATH },
    } : {}),
  };
  const state = stateStorage(scenario.storage);
  if (withState) {
    await scenario.storage.writeText(STATE_PATH, JSON.stringify(STATE));
    await scenario.storage.writeText(UNUSED_STATE_PATH, JSON.stringify(STATE));
  }
  const result = await heal({
    ...scenario.deps,
    config: { ...scenario.deps.config, targets },
    events: events.sink,
    ...(withState ? { storageStates: state.storageStates } : {}),
  }, HEAL_OPTIONS);
  expect(result.outcome.results[0]).toMatchObject({
    repairTrace: expect.arrayContaining([candidatePasses
      ? { stage: 'stage3', outcome: 'accepted' }
      : { stage: 'stage3', outcome: 'not-passing', firstFailureIndex: 0 }]),
  });
  const requests = executor.structuredRequests.filter(request => request.prompt.includes(GENERATE_PLAN_TASK_INSTRUCTION));
  expect(requests).toHaveLength(1);
  return { request: requests[0]!, events: events.emitted(), result };
}

describe('browser-state guidance', () => {
  it.each(TARGET_CASES)('TEST-755-1 appends the instruction on the first attempt and retry for $label', async ({ targets }) => {
    const fixture = await generationFixture(targets, undefined, true);
    const outcome = await generate(fixture.deps, DEFAULT_OPTIONS);
    expect(outcome.results).toMatchObject([{ status: 'generated', aiCalls: 2 }]);
    expect(fixture.execute).toHaveBeenCalledTimes(2);
    for (const [request] of fixture.execute.mock.calls) expectInstruction(request.prompt);
  });

  it.each([false, true])('TEST-755-1 appends the instruction during heal Stage 3 (several targets: %s)', async (several) => {
    expectInstruction((await stage3Fixture(several)).request.prompt);
  });

  it('TEST-755-1 mirrors the instruction only at the end of both manifest branches', () => {
    const inputs = liveProducerBundleInputs();
    const manifest = planProducerBundleManifest(inputs);
    const entries = JSON.parse(inputs.generatorTaskInstruction) as string[];
    expect(entries).toHaveLength(4);
    expect.soft(entries.slice(0, 2).map(count)).toStrictEqual([0, 0]);
    for (const branch of entries.slice(2)) expectInstruction(branch);
    for (const [name, entry] of Object.entries(manifest)) {
      if (name !== 'generatorTaskInstruction') expect(JSON.stringify(entry)).not.toContain(JSON.stringify(INSTRUCTION).slice(1, -1));
    }
  });
});

describe('browser-state freshness', () => {
  it('TEST-755-2 changes the producer bundle fingerprint', () => {
    expect.soft(planProducerBundleFingerprint()).not.toBe(OLD_BUNDLE);
    const inputs = liveProducerBundleInputs();
    const entries = JSON.parse(inputs.generatorTaskInstruction) as string[];
    expect(entries).toHaveLength(4);
    const suffix = ` ${INSTRUCTION}`;
    const oldEntries = entries.map((entry, index) => {
      if (index < 2) return entry;
      expect(entry.endsWith(suffix)).toBe(true);
      return entry.slice(0, -suffix.length);
    });
    expect(computePlanProducerBundleFingerprint({
      ...inputs,
      generatorTaskInstruction: JSON.stringify(oldEntries),
    })).toBe(OLD_BUNDLE);
  });

  it('TEST-755-2 preserves the template fingerprint', () => {
    expect(promptTemplateFingerprint()).toBe(OLD_TEMPLATE);
  });

  it('TEST-755-2 checks the old plan as stale and regenerates it', async () => {
    const fixture = await generationFixture(SINGLE);
    const { deps, file, planPath } = fixture;
    await seedFreshArtifacts(deps.storage, file, [navigate('web')]);
    const plan = PlanDocument.parse(JSON.parse(await deps.storage.readText(planPath)));
    const oldDigest = computeInputsDigest({
      normalizedTestMd: normalizeTestMd(PROMPT),
      schemaVersion: PLAN_SCHEMA_VERSION,
      generatorPromptTemplateFingerprint: OLD_TEMPLATE,
      planProducerBundleFingerprint: OLD_BUNDLE,
      targetDefinitions: plan.targets,
    });
    const oldPlan = { ...plan, source: { inputsDigest: oldDigest } };
    await deps.storage.writeText(planPath, toCanonicalArtifactText(oldPlan as JsonValueT));
    const groundingPath = deps.layout.groundingPathFor(file);
    await deps.storage.writeText(groundingPath, toCanonicalArtifactText({
      schemaVersion: PLAN_SCHEMA_VERSION,
      planDigest: computePlanDigest(oldPlan),
      entries: {},
    }));
    const filesByPattern: Record<string, readonly string[]> = {
      '**/*.test.md': [basename(file)],
      '**/*.ambercast.plan.json': [basename(planPath)],
      '**/*.ambercast.grounding.json': [basename(groundingPath)],
    };
    const inspect = () => check({
      ...deps,
      discoverTestFiles: async ({ testMatch }) => testMatch.flatMap(pattern => filesByPattern[pattern] ?? []),
      config: { ...deps.config, grounding: { repositoryPolicy: 'committed', localWriteBack: 'auto' } },
    }, { files: [file], allowEmpty: false, list: false });
    const inspected = await inspect();
    expect(inspected.errors).toStrictEqual([]);
    expect.soft(inspected.results).toMatchObject([{
      id: file,
      status: 'stale',
      reason: 'The plan is stale for the current prompt or target.',
    }]);
    const outcome = await generate(deps, DEFAULT_OPTIONS);
    expect.soft(outcome.results).toMatchObject([{ file, status: 'generated', aiCalls: 1 }]);
    expect.soft(fixture.execute).toHaveBeenCalledOnce();
    const updated = PlanDocument.parse(JSON.parse(await deps.storage.readText(planPath)));
    expect.soft(updated.source.inputsDigest).not.toBe(oldDigest);
    const rechecked = await inspect();
    expect(rechecked.errors).toStrictEqual([]);
    expect(rechecked.results).toMatchObject([{ id: file, status: 'fresh' }]);
  });

  it('TEST-755-2 preserves inputsDigest and skips a fresh plan when storageState is added', async () => {
    const fixture = await generationFixture(SINGLE);
    const withState = await generationFixture({ web: WITH_STATE });
    for (const { deps } of [fixture, withState]) {
      expect((await generate(deps, DEFAULT_OPTIONS)).results).toMatchObject([{ status: 'generated' }]);
    }
    const originalText = await fixture.deps.storage.readText(fixture.planPath);
    const original = PlanDocument.parse(JSON.parse(originalText));
    const configured = PlanDocument.parse(JSON.parse(await withState.deps.storage.readText(withState.planPath)));
    expect(configured.source.inputsDigest).toBe(original.source.inputsDigest);

    fixture.execute.mockClear();
    const deps = { ...fixture.deps, config: withState.deps.config };
    expect((await generate(deps, DEFAULT_OPTIONS)).results).toMatchObject([{ status: 'skipped-fresh', aiCalls: 0 }]);
    expect(fixture.execute).not.toHaveBeenCalled();
    expect(await deps.storage.readText(fixture.planPath)).toBe(originalText);
  });
});

function report(outcome: Awaited<ReturnType<typeof generate>>, options: GenerateOptions) {
  const built = buildGenerateReport({ outcome, options, startedAt: '2026-12-23T00:00:00Z', durationMs: 0 });
  assertDiagnosable(built.envelope);
  expect(built.exitCode).toBe(0);
  return built;
}

describe('saved browser-state context', () => {
  const savedWeb = { ...TARGETS.web, savedBrowserState: true };
  const cases = [
    { label: 'without storageState', targets: MULTIPLE, expected: { ...TARGETS, guest: GUEST }, absent: ['web', 'guest'] },
    { label: 'with storageState', targets: { web: WITH_STATE }, expected: { web: savedWeb }, absent: [] },
    { label: 'mixed storageState', targets: { ...MULTIPLE, web: WITH_STATE }, expected: { web: savedWeb, guest: GUEST }, absent: ['guest'] },
    { label: 'explicit target with storageState', targets: { ...MULTIPLE, web: WITH_STATE }, expected: { web: savedWeb }, absent: [], target: 'web' },
    { label: 'explicit plain target with a saved-state default', targets: { ...MULTIPLE, web: WITH_STATE }, expected: { guest: GUEST }, absent: ['guest'], target: 'guest' },
  ];

  it.each(cases)('TEST-755-3 sends exact target metadata on both attempts for $label', async ({ targets, expected, absent, target }) => {
    const fixture = await generationFixture(targets, undefined, true, target);
    const { deps, file, planPath, recordingStorage } = fixture;
    expect(deps.config.defaultTarget).toBe('web');
    await deps.storage.writeText(STATE_PATH, JSON.stringify(STATE));
    recordingStorage.reset();
    const options = { ...DEFAULT_OPTIONS, ...(target === undefined ? {} : { target }) };
    const outcome = await generate(deps, options);
    expect(outcome.results).toMatchObject([{ status: 'generated', aiCalls: 2 }]);
    expect(fixture.execute).toHaveBeenCalledTimes(2);
    expect(recordingStorage.reads).not.toContain(STATE_PATH);
    for (const [request] of fixture.execute.mock.calls) {
      const actual = requestTargets(request);
      expect.soft(actual).toStrictEqual(expected);
      for (const name of absent) expect(Object.hasOwn(actual[name]!, 'savedBrowserState')).toBe(false);
      if (target !== undefined) expect(request.context).not.toHaveProperty('defaultTarget');
      assertNoSecretDisclosure({ secrets: STATE_MARKERS, report: request });
    }
    const { envelope } = report(outcome, options);
    await deps.storage.writeText(`${RUNS_DIR}/browser-state/report.json`, JSON.stringify(envelope));
    const artifacts = await collectStorageArtifacts(deps.storage, [RUNS_DIR, planPath, deps.layout.groundingPathFor(file)]);
    expect(artifacts).toHaveLength(3);
    assertNoSecretDisclosure({ secrets: STATE_MARKERS, report: envelope, artifacts });
    assertNoSecretDisclosure({ secrets: STATE_MARKERS, report: fixture.events.emitted() });
  });

  it('TEST-755-3 limits Stage 3 state metadata to the referenced targets', async () => {
    const { request, events } = await stage3Fixture(true, true);
    const actual = requestTargets(request);
    expect.soft(actual).toStrictEqual({ web: savedWeb, guest: GUEST });
    expect(Object.hasOwn(actual.guest!, 'savedBrowserState')).toBe(false);
    expect(Object.hasOwn(actual, 'unused')).toBe(false);
    const secrets = { ...STATE_MARKERS, unusedPath: UNUSED_STATE_PATH, unusedFileName: basename(UNUSED_STATE_PATH) };
    assertNoSecretDisclosure({ secrets, report: request });
    assertNoSecretDisclosure({ secrets, report: events });
  });
});

describe('browser-state assumptions', () => {
  const prefix = 'Not covered by this plan: ';
  const warning = `${prefix}Verify the dashboard while signed out.`;
  const ordinary = 'The dashboard is at /dashboard.';
  const secret = '{{secrets.password}}';
  const omitted = 'An assumption was omitted because it looked like a secret.';
  const cases = [
    { variant: 'one fixed-phrase assumption', assumptions: [warning], expected: [warning] },
    { variant: 'a secret-shaped assumption', assumptions: [`${prefix}${secret}`], expected: [omitted] },
    {
      variant: 'embedded secret references in provider order',
      assumptions: [ordinary, `${prefix}Verify the field containing ${secret} while signed out.`, warning, `The field contains ${secret} by default.`],
      expected: [ordinary, omitted, warning, omitted],
    },
    { variant: 'ordinary and fixed-phrase assumptions in provider order', assumptions: [ordinary, warning], expected: [ordinary, warning] },
    { variant: 'no provider assumption', assumptions: undefined, expected: [] },
  ];
  const matrix = TARGET_CASES.flatMap(targetCase => cases.map(testCase => ({ ...targetCase, ...testCase })));

  it.each(matrix)('TEST-755-4 reports $variant for $label', async ({ targets, assumptions, expected }) => {
    const { deps, execute, events, file, planPath } = await generationFixture(targets, assumptions);
    const outcome = await generate(deps, DEFAULT_OPTIONS);
    expect(outcome.results).toMatchObject([{ status: 'generated', aiCalls: 1 }]);
    expect(execute).toHaveBeenCalledOnce();
    const { envelope, exitCode } = report(outcome, DEFAULT_OPTIONS);
    const row = envelope.results[0];
    expect(row).toMatchObject({ status: 'generated' });
    const warnings = row !== undefined && 'warnings' in row ? row.warnings ?? [] : [];
    expect(warnings).toStrictEqual(
      expected.map(message => ({ kind: 'generator-assumption', message })),
    );
    const planText = await deps.storage.readText(planPath);
    if (assumptions !== undefined) {
      const baseline = await generationFixture(targets);
      const baselineOutcome = await generate(baseline.deps, DEFAULT_OPTIONS);
      expect(baselineOutcome.results).toMatchObject([{ status: 'generated' }]);
      const baselineReport = report(baselineOutcome, DEFAULT_OPTIONS);
      expect(envelope.summary).toStrictEqual(baselineReport.envelope.summary);
      expect(envelope.errors).toStrictEqual(baselineReport.envelope.errors);
      expect(exitCode).toBe(baselineReport.exitCode);
      expect(planText).toBe(await baseline.deps.storage.readText(baseline.planPath));
    }
    expect(JSON.parse(planText)).not.toHaveProperty('assumptions');
    expect(JSON.parse(planText)).not.toHaveProperty('warnings');
    for (const message of [prefix, ordinary, omitted]) expect(planText).not.toContain(message);
    await deps.storage.writeText(`${RUNS_DIR}/browser-state/report.json`, JSON.stringify(envelope));
    const artifacts = await collectStorageArtifacts(deps.storage, [RUNS_DIR, planPath, deps.layout.groundingPathFor(file)]);
    expect(artifacts).toHaveLength(3);
    assertNoSecretDisclosure({ secrets: { assumptionValue: secret }, report: envelope, artifacts });
    assertNoSecretDisclosure({ secrets: { assumptionValue: secret }, report: events.emitted() });
    assertNoSecretDisclosure({ secrets: { assumptionValue: secret }, report: execute.mock.calls[0]?.[0] });
  });

  it.each([true, false])('TEST-755-4 reports the fixed-phrase assumption only on Stage 3 acceptance (accepted: %s)', async (accepted) => {
    const { result } = await stage3Fixture(false, false, [warning], accepted);
    const row = result.outcome.results[0];
    expect(row?.repairOutcome).toBe(accepted ? 'healed' : 'unresolved');
    expect(result.commits.size).toBe(accepted ? 1 : 0);
    const reportFor = (outcome: typeof result.outcome) => buildHealReport({
      startedAt: '2026-12-23T00:00:00Z',
      durationMs: 0,
      options: HEAL_OPTIONS,
      outcome: {
        ...outcome,
        results: outcome.results.map(item => ({
          ...item,
          application: accepted ? 'preview-only' : 'no-artifact-change',
        })),
      },
    });
    const { envelope, exitCode } = reportFor(result.outcome);
    const baseline = await stage3Fixture(false, false, undefined, accepted);
    const baselineReport = reportFor(baseline.result.outcome);
    expect(envelope.results[0]?.status).toBe(baselineReport.envelope.results[0]?.status);
    expect(envelope.summary).toStrictEqual(baselineReport.envelope.summary);
    expect(exitCode).toBe(baselineReport.exitCode);
    assertDiagnosable(envelope);
    for (const resultRow of [row, envelope.results[0]]) {
      if (accepted) {
        expect(resultRow).toHaveProperty('warnings', [{ kind: 'generator-assumption', message: warning }]);
      } else {
        expect(resultRow).not.toHaveProperty('warnings');
      }
    }
  });
});
