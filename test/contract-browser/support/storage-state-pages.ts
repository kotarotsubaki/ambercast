import type { FixtureApp } from './fixture-app.js';

export const IDENTITY_COOKIE = 'fixture_saved_identity';
export const IDENTITY_KEY = 'fixture_saved_identity_key';

/**
 * Adds observable authentication pages without exposing the fixture's session registry.
 * Cookie and localStorage routes use separate credentials so either missing channel
 * fails independently. Only fixed identities are rendered, never the stored values.
 */
export function installStorageStatePages(app: FixtureApp): void {
  for (const channel of ['cookie', 'local-storage'] as const) {
    app.setPage(`/saved-${channel}`, `<!doctype html><html lang="en"><body><main><h1 id="identity">Signed out</h1></main><script>
      const identity = ${channel === 'cookie'
        ? `document.cookie.split('; ').find(entry => entry.startsWith('${IDENTITY_COOKIE}='))?.split('=')[1]`
        : `localStorage.getItem('${IDENTITY_KEY}')`};
      if (['admin', 'member'].includes(identity)) document.getElementById('identity').textContent = 'Identity: ' + identity;
      else document.getElementById('identity').textContent = 'Identity: guest';
    </script></body></html>`);
  }
  for (const channel of ['cookie', 'local-storage'] as const) {
    app.setPage(`/saved-origin-${channel}`, `<!doctype html><html lang="en"><body><main><h1 id="result">Origin state missing</h1></main><script>
      if (${channel === 'cookie'
        ? "document.cookie.includes('fixture_other_cookie=synthetic-other-cookie')"
        : "localStorage.getItem('fixture_other_key') === 'synthetic-other-value'"}) {
        document.getElementById('result').textContent = 'Other origin state preserved';
      }
    </script></body></html>`);
  }
}
