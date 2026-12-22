// Literal expectations keep diagnostics independent of production templates.
export const STORAGE_STATE_DIAGNOSTICS = [
  { reason: 'missing', message: 'Saved browser state for target "member" was not found.', hint: "Create the file configured by targets.member.storageState. Relative paths are resolved from the configuration file's directory." },
  { reason: 'unreadable', message: 'Saved browser state for target "member" could not be read.', hint: 'Check that targets.member.storageState points to a readable file.' },
  { reason: 'invalid-json', message: 'Saved browser state for target "member" is not valid JSON.', hint: 'Recreate the file with your browser-state setup tool. Its contents were omitted.' },
  { reason: 'invalid-shape', message: 'Saved browser state for target "member" has an invalid format.', hint: 'Provide cookies and origins[].localStorage in the Playwright storage-state format.' },
  { reason: 'unsupported-content', message: 'Saved browser state for target "member" contains unsupported data.', hint: 'Export only cookies and localStorage.' },
  { reason: 'apply-failed', message: 'Saved browser state for target "member" could not be applied to the browser.', hint: 'Recreate the file with your browser-state setup tool. Its contents were omitted.' },
] as const;

export const STORAGE_STATE_WARNING_TEXT = 'Saved browser state was loaded for target "member"; authentication was not verified. If sign-in is required, recreate the state file and rerun the case.';

export const STORAGE_STATE_MARKERS = {
  cookieName: 'marker-cookie-name-xyz', cookieValue: 'marker-cookie-value-xyz',
  storageKey: 'marker-local-storage-key-xyz', storageValue: 'marker-local-storage-value-xyz',
  configuredPath: '/marker-state-path-xyz/member.json',
};

export function storageStateReportError(reason: string) {
  return { scope: 'case', kind: 'usage', code: 'STORAGE_STATE_INVALID', caseId: 'case-a',
    message: 'Saved browser state could not initialize the case.', details: { target: 'member', reason } };
}
