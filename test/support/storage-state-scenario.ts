import { vi } from 'vitest';
import type { LoadedStorageState, UiExecutor } from '#ports/browser.js';
import type { StorageAdapter } from '#ports/storage.js';
import { createStorageStateStore, type StorageStateStore } from '#usecases/storage-state.js';

export const STATE_PATH = '/workspace/private/marker-state-path-xyz.json';
export function savedState() {
  return {
    cookies: [{ name: 'marker-cookie-name-xyz', value: 'marker-cookie-value-xyz', domain: 'example.test', path: '/', expires: 1, httpOnly: true, secure: true, sameSite: 'Lax' as const }],
    origins: [{ origin: 'https://other.test', localStorage: [{ name: 'marker-local-key-xyz', value: 'marker-local-value-xyz' }] }],
  };
}

export const STATE_FAULTS = [
  { label: 'missing', reason: 'missing', code: 'ENOENT' },
  { label: 'directory', reason: 'unreadable', code: 'EISDIR' },
  { label: 'permission denied', reason: 'unreadable', code: 'EACCES' },
  { label: 'malformed JSON', reason: 'invalid-json', text: '{marker-cookie-value-xyz' },
  { label: 'wrong shape', reason: 'invalid-shape', text: '{"cookies":false,"origins":[]}' },
  { label: 'unsupported state', reason: 'unsupported-content', text: JSON.stringify({ ...savedState(), indexedDB: ['marker-local-value-xyz'] }) },
] as const;

export function stateStorage(base: StorageAdapter, fault?: typeof STATE_FAULTS[number]) {
  const readText = vi.fn<StorageAdapter['readText']>(async path => {
    if (path !== STATE_PATH) return base.readText(path);
    if (fault !== undefined && 'code' in fault) throw Object.assign(new Error('marker-cookie-value-xyz'), { code: fault.code });
    if (fault !== undefined && 'text' in fault) return fault.text;
    return base.readText(path);
  });
  const storage = { ...base, readText };
  // Defer construction until the orchestration boundary requests state; test
  // setup itself must not perform a read or hide an ordering regression.
  let store: StorageStateStore | undefined;
  const storageStates: StorageStateStore = { load: (target, path) => {
    store ??= createStorageStateStore(storage);
    return store.load(target, path);
  } };
  return { storage, storageStates, readText };
}

export interface StateLaunchOptions { targetName: string; storageState: LoadedStorageState }
// Observe the content handoff independently of the executor implementation.
export type StateLaunch = (target: Parameters<UiExecutor['launch']>[0], options?: StateLaunchOptions) => ReturnType<UiExecutor['launch']>;
