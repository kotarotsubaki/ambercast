import { describe, expect, it } from 'vitest';
import { escapeHtml, renderRunDetail } from '../../../src/adapters/http/render.js';
import { REPORT_SCHEMA_VERSION } from '#report/schema.js';
import { GroundingUnresolvedError } from '#core/errors/grounding-unresolved-error.js';
import { reportError } from '#report/error-mapping.js';
import { groundingHints } from '../../support/grounding-hints.js';
import { getRunReport, getRunReportBytes } from '#usecases/get-run-report.js';
import { createInMemoryStorage } from '../../doubles/create-in-memory-storage.js';
import { STORAGE_STATE_DIAGNOSTICS, STORAGE_STATE_WARNING_TEXT } from '../../support/storage-state-report-contract.js';

function listing(errors: unknown[], warnings?: unknown[]) {
  return { kind: 'readable', runId: 'synthetic-state-run', schemaVersion: REPORT_SCHEMA_VERSION, exact: true,
    envelope: { schemaVersion: REPORT_SCHEMA_VERSION, command: 'run', startedAt: '2026-12-20T00:00:00Z',
      durationMs: 1, reportPersistence: 'persisted', errors,
      summary: { total: 1, passed: 0, failed: 1, errored: 0, skipped: 0 },
      results: [{ id: 'case-a', file: 'case.test.md', planFile: 'case.ambercast.plan.json',
        status: 'failed', durationMs: 1, aiCalls: 0, steps: [], sessions: {}, explanation: 'Case stopped.',
        ...(warnings === undefined ? {} : { warnings }) }] } };
}

describe('issue 754 viewer diagnostics', () => {
  it.each(STORAGE_STATE_DIAGNOSTICS)('renders $reason with safe ordered details', ({ reason, message, hint }) => {
    const html = renderRunDetail(listing([{ scope: 'case', caseId: 'case-a', kind: 'usage',
      code: 'STORAGE_STATE_INVALID', message, hint, details: { reason, target: 'member' } }]) as never);
    expect(html).toContain('STORAGE_STATE_INVALID');
    expect(html).toContain(escapeHtml(message));
    expect(html).toContain(escapeHtml(hint));
    expect(html).toContain(`<li>target: member</li><li>reason: ${reason}</li>`);
  });
  it('renders the fixed warning exactly once', () => {
    const html = renderRunDetail(listing([], [{ kind: 'storage-state-unverified', target: 'member' }]) as never);
    expect(html.split(escapeHtml(STORAGE_STATE_WARNING_TEXT))).toHaveLength(2);
  });
  it('escapes target text in warnings at the HTML boundary', () => {
    const target = '<script>alert("synthetic")</script>&';
    const html = renderRunDetail(listing([], [{ kind: 'storage-state-unverified', target }]) as never);
    expect(html).toContain(escapeHtml(target));
    expect(html).not.toContain(target);
  });
  it('renders replacement tokens literally in the HTML warning', () => {
    const target = "member$&$$$`$'";
    const html = renderRunDetail(listing([], [{ kind: 'storage-state-unverified', target }]) as never);
    expect(html).toContain(escapeHtml(STORAGE_STATE_WARNING_TEXT.replace('member', () => target)));
  });

  it('omits the warning when no saved state was used', () => {
    expect(renderRunDetail(listing([]) as never)).not.toContain('authentication was not verified');
  });
});

it('TEST-621-6 renders the mapped hint and puts the suggested fix last', () => {
  const error = reportError(new GroundingUnresolvedError('Binding stopped.', {
    suggestedFix: 'check-page-state', proposalMatchCount: 0, rejection: 'not-unique',
    reason: 'proposal-rejected', stepId: 'submit', proposalOutcome: 'found',
  } as ConstructorParameters<typeof GroundingUnresolvedError>[1]), { scope: 'case', caseId: 'case-a' });
  const html = renderRunDetail(listing([error]) as never);
  expect.soft(html).toContain(escapeHtml(groundingHints.zero));
  expect(html).toContain('<li>stepId: submit</li><li>reason: proposal-rejected</li><li>proposalOutcome: found</li><li>proposalMatchCount: 0</li><li>rejection: not-unique</li><li>suggestedFix: check-page-state</li>');
});

it('TEST-621-6 opens a saved report from 3.14 without adding a suggested fix', async () => {
  const storage = createInMemoryStorage();
  const projectRoot = '/project';
  const runsDir = '/project/.runs';
  const runId = '20261220T000000Z-older';
  const hint = 'Quote the UI text in the prompt or run `ambercast heal` to update the binding.';
  const error = { scope: 'case', caseId: 'case-a', kind: 'usage', code: 'GROUNDING_UNRESOLVED',
    message: 'Binding stopped.', hint, details: { stepId: 'submit', reason: 'no-candidate' } };
  const envelope = { ...listing([error]).envelope, schemaVersion: '3.14' };
  const original = JSON.stringify(envelope);
  await storage.writeText(`${runsDir}/${runId}/report.json`, original);
  const deps = { storage, projectRoot, runsDir };
  const saved = await getRunReport(deps, runId);
  expect(saved).toMatchObject({ kind: 'readable', schemaVersion: '3.14', envelope: { errors: [error] } });
  if (saved.kind !== 'readable') throw new Error('The saved run was not readable.');
  expect.soft(saved.exact).toBe(false);
  const html = renderRunDetail(saved);
  expect(html).toContain(escapeHtml(hint));
  expect(html).not.toContain('suggestedFix');
  expect(await getRunReportBytes(deps, runId)).toEqual({ kind: 'found', bytes: new TextEncoder().encode(original) });
});
