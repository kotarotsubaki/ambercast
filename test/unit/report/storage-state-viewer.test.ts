import { describe, expect, it } from 'vitest';
import { escapeHtml, renderRunDetail } from '../../../src/adapters/http/render.js';
import { REPORT_SCHEMA_VERSION } from '#report/schema.js';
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
