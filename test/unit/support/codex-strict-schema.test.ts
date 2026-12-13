import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { typedJsonSchema } from '#core/ai/typed-json-schema.js';
import { GeneratedPlanResponse, GeneratedPlanResponseRequest } from '#core/ir/schema.js';
import { AiExecutorUnavailableError } from '#core/errors/ai-executor-unavailable-error.js';
import { validateAiResponse } from '#adapters/ai/shared/response-validator.js';
import { encodeCodexStrictValue } from '../../support/codex-strict-encoding.js';
import { loadCorpus } from '../../support/corpus.js';
import { ProviderFixtureValue, scanProviderOutputCorpus } from '../../support/provider-fixture.js';
import { validResponse } from '../../support/provider-fault-builders.js';
import { replayExecute, replayThroughUseCase, repeatFixture } from '../../support/provider-replay.js';
import { assertDiagnosable } from '../../support/report-assertions.js';

const requestSchema = typedJsonSchema(GeneratedPlanResponseRequest);
const healSchema = typedJsonSchema(GeneratedPlanResponse);
const common = { steps: [], generatorMeta: { same: 1, other: 2 }, ambiguities: [] };
const control = { steps: [], generatorMeta: { entries: [{ key: 'same', value: 1 }, { key: 'other', value: 2 }] }, ambiguities: [], assumptions: null };
const duplicate = { ...control, generatorMeta: { entries: [{ key: 'same', value: 1 }, { key: 'same', value: 2 }] } };
const controlFixture = validResponse('codex-cli', control);
const duplicateFixture = validResponse('codex-cli', duplicate);

describe('Codex strict fixtures and use-case contracts', () => {
  it('test encoder preserves inputs, empty values, references and own prototype keys', () => {
    const schema = { type: 'object', properties: { omitted: { type: 'string' }, record: { type: 'object', additionalProperties: { type: 'number' } } }, required: ['record'], additionalProperties: false };
    const input = { record: JSON.parse('{"__proto__":1}') };
    const before = structuredClone({ schema, input });
    expect(encodeCodexStrictValue(schema, input)).toStrictEqual({ omitted: null, record: { entries: [{ key: '__proto__', value: 1 }] } });
    expect({ schema, input }).toStrictEqual(before);
    expect(encodeCodexStrictValue(requestSchema, common)).toStrictEqual(control);
  });
  it('TEST-CXS-20 accepts the restoration control through adapter and generate', async () => {
    const raw = JSON.stringify(control);
    expect(await replayExecute(controlFixture, { prompt: 'Return JSON.', responseSchema: requestSchema })).toStrictEqual({ data: common, raw });
    expect(await replayExecute(controlFixture, { prompt: 'Return JSON.', responseSchema: healSchema })).toStrictEqual({ data: common, raw });
    const result = await replayThroughUseCase({ useCase: 'generate', fixtures: [controlFixture], maxAttempts: 2 });
    expect(result.calls).toHaveLength(1);
    expect(result.exitCode).toBe(0);
    expect(result.report.errors).toStrictEqual([]);
    assertDiagnosable(result.report);
  });
  it('TEST-CXS-20 retries restoration failures twice in generate', async () => {
    const result = await replayThroughUseCase({ useCase: 'generate', fixtures: repeatFixture(duplicateFixture, 2), maxAttempts: 2 });
    expect(result.calls).toHaveLength(2);
    expect(result.exitCode).toBe(3);
    expect(result.report.errors).toHaveLength(1);
    expect(result.report.errors[0]).toMatchObject({ code: 'AI_RESPONSE_INVALID', message: 'The AI provider response did not satisfy its schema.', details: { attempts: [{ attempt: 1, code: 'AI_RESPONSE_INVALID' }, { attempt: 2, code: 'AI_RESPONSE_INVALID' }] } });
    const error = result.report.errors[0]!;
    expect('details' in error && error.details).toMatchObject({ issues: [expect.objectContaining({ code: 'schema-mismatch', path: expect.arrayContaining(['generatorMeta']) })] });
    const issues = ('details' in error ? error.details as { issues: unknown[] } : undefined)?.issues;
    expect(issues).toHaveLength(1);
    assertDiagnosable(result.report);
  });
  it('TEST-CXS-20 preserves both heal stage classifications and call counts', async () => {
    const result = await replayThroughUseCase({ useCase: 'heal', fixtures: repeatFixture(duplicateFixture, 2) });
    expect(result.calls).toHaveLength(2);
    expect(result.exitCode).toBe(3);
    expect(result.report.results[0]).toMatchObject({ repairOutcome: 'unresolved', repairTrace: [
      { stage: 'stage1', stepId: 'repair-me', outcome: 'not-eligible', reason: 'mode-none' },
      { stage: 'stage2', stepId: 'repair-me', outcome: 'rejected', reason: 'provider-error' },
      { stage: 'stage3', outcome: 'failed', code: 'AI_RESPONSE_INVALID' },
    ] });
    expect(result.report.errors[0]).toMatchObject({ code: 'AI_RESPONSE_INVALID', message: 'The AI provider response did not satisfy its schema.', details: { issues: [expect.objectContaining({ code: 'schema-mismatch', path: expect.arrayContaining(['generatorMeta']) })], attempts: [{ attempt: 1, code: 'AI_RESPONSE_INVALID' }] } });
    const error = result.report.errors[0]!;
    expect(('details' in error ? error.details as { issues: unknown[] } : undefined)?.issues).toHaveLength(1);
    assertDiagnosable(result.report);
  });
  it('TEST-CXS-20 reaches heal Stage 3 with the successful Stage 2 transport control', async () => {
    const result = await replayThroughUseCase({ useCase: 'heal', fixtures: [controlFixture, duplicateFixture] });
    expect(result.calls).toHaveLength(2);
    expect(result.report.results[0]).toMatchObject({ repairTrace: [
      { stage: 'stage1', stepId: 'repair-me', outcome: 'not-eligible', reason: 'mode-none' },
      { stage: 'stage2', stepId: 'repair-me', outcome: 'rejected', reason: 'response-shape' },
      { stage: 'stage3', outcome: 'failed', code: 'AI_RESPONSE_INVALID' },
    ] });
    assertDiagnosable(result.report);
  });
  it('TEST-CXS-20 accepts the heal Stage 3 transport control', async () => {
    const result = await replayThroughUseCase({ useCase: 'heal', fixtures: [controlFixture, controlFixture] });
    expect(result.calls).toHaveLength(2);
    expect(result.exitCode).toBe(0);
    expect(result.report.errors).toStrictEqual([]);
    expect(result.report.results[0]).toMatchObject({ repairTrace: [
      { stage: 'stage1', stepId: 'repair-me', outcome: 'not-eligible', reason: 'mode-none' },
      { stage: 'stage2', stepId: 'repair-me', outcome: 'rejected', reason: 'response-shape' },
      { stage: 'stage3', outcome: 'accepted' },
    ] });
    assertDiagnosable(result.report);
  });
  const migrated = loadCorpus(new URL('../../fixtures/corpus/provider-output/generate-malformed-output.jsonl', import.meta.url), { value: ProviderFixtureValue, expected: z.unknown() });
  it('TEST-CXS-21 preserves the confirms mismatch in the migrated row', async () => {
    const fixture = migrated[2]!.value;
    const error = await replayExecute(fixture, { prompt: 'Return a plan.', responseSchema: requestSchema }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: 'ai-response-invalid', message: 'The AI provider response did not satisfy its schema.', details: { raw: fixture.outputFile, issues: expect.arrayContaining([{ code: 'schema-mismatch', path: ['steps', 1, 'confirms', 0] }]) } });
  });

  const recorded = loadCorpus(new URL('../../fixtures/corpus/provider-output/codex-strict-schema.jsonl', import.meta.url), {
    value: ProviderFixtureValue, expected: z.strictObject({ outcome: z.enum(['rejected', 'success']) }),
  });
  it.each(recorded)('TEST-CXS-22 line $line: $note', async ({ value, expected }) => {
    if (expected.outcome === 'rejected') {
      const error = await replayExecute(value, { prompt: 'Return a plan.', responseSchema: requestSchema }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AiExecutorUnavailableError);
      expect(error).toMatchObject({ message: 'The Codex CLI did not complete the request.' });
      expect(value.run).toStrictEqual({ exitCode: 1 });
      expect(value.stderr).toBe('');
      expect(value.stdout).toContain('invalid_json_schema');
      expect(value.stdout).toContain('turn.failed');
    } else {
      const result = await replayExecute(value, { prompt: 'Return a plan.', responseSchema: requestSchema });
      expect(result.data).toStrictEqual({ steps: [
        { id: 'open-example', target: 't', kind: 'action', action: 'navigate', url: 'https://example.com' },
        { id: 'check-heading', target: 't', kind: 'assert', check: 'text-visible', text: 'Example Domain' },
      ], ambiguities: [] });
      expect(validateAiResponse(JSON.stringify(result.data), requestSchema)).toStrictEqual(result.data);
      expect(result.raw).toBe(value.outputFile);
    }
  });
  it('TEST-CXS-22 keeps recorded provenance and credential scrub clean', () => {
    expect(recorded).toHaveLength(2);
    for (const row of recorded) {
      expect(row.source).toBe('#584');
      expect(row.date).toBe('2026-12-13');
      expect(row.value.provenance).toMatchObject({ ambercast: '2d8803b0', origin: 'recorded', providerVersion: '0.162.1' });
      expect(JSON.parse(row.value.stdout.split('\n')[0]!).thread_id).toBe('00000000-0000-0000-0000-000000000000');
    }
    expect(scanProviderOutputCorpus(new URL('../../fixtures/corpus/provider-output/', import.meta.url))).toStrictEqual([]);
  });
});
