import { z } from 'zod';
import { StorageStateInvalidError } from '#core/errors/storage-state-invalid-error.js';
import type { ResolvedConfig } from '#core/config/schema.js';
import type { TargetDefinition } from '#core/ir/schema.js';
import type { ReadStorageAdapter } from '#ports/storage.js';
import type { LoadedStorageState } from '#ports/browser.js';

/** Owns a command's first observation per target, including failures. */
export interface StorageStateStore {
  /** Returns detached content so context mutations cannot affect later loads. */
  load(target: string, absolutePath: string): Promise<LoadedStorageState>;
}
const schema = z.object({
  cookies: z.array(z.strictObject({ name: z.string(), value: z.string(), domain: z.string(), path: z.string(), expires: z.number(), httpOnly: z.boolean(), secure: z.boolean(), sameSite: z.enum(['Strict', 'Lax', 'None']), partitionKey: z.string().optional(), _crHasCrossSiteAncestor: z.boolean().optional() })),
  origins: z.array(z.object({ origin: z.string(), localStorage: z.array(z.strictObject({ name: z.string(), value: z.string() })) })),
});
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function content(value: unknown): boolean {
  if (value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  return object(value) ? Object.keys(value).length > 0 : true;
}
/** Memoizes pending reads and discards unsafe parser and filesystem errors. */
export function createStorageStateStore(storage: Pick<ReadStorageAdapter, 'readText'>): StorageStateStore {
  const cache = new Map<string, Promise<LoadedStorageState>>();
  async function read(target: string, path: string): Promise<LoadedStorageState> {
    let text: string;
    try { text = await storage.readText(path); } catch (error) {
      throw new StorageStateInvalidError(target, object(error) && error.code === 'ENOENT' ? 'missing' : 'unreadable');
    }
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { throw new StorageStateInvalidError(target, 'invalid-json'); }
    if (!object(raw) || !Array.isArray(raw.cookies) || !Array.isArray(raw.origins)) throw new StorageStateInvalidError(target, 'invalid-shape');
    // Inspect raw extras before stripping to avoid silently losing unsupported state.
    const extras = (value: Record<string, unknown>, keys: string[]) => Object.entries(value).some(([key, item]) => !keys.includes(key) && content(item));
    if (extras(raw, ['cookies', 'origins']) || raw.origins.some((origin: unknown) => object(origin) && extras(origin, ['origin', 'localStorage']))) throw new StorageStateInvalidError(target, 'unsupported-content');
    const result = schema.safeParse(raw);
    if (!result.success) throw new StorageStateInvalidError(target, 'invalid-shape');
    return result.data;
  }
  return { async load(target, path) {
    let pending = cache.get(target);
    if (pending === undefined) { pending = read(target, path); cache.set(target, pending); }
    return structuredClone(await pending);
  } };
}
/** Checks referenced targets in name order before browser or AI work starts. */
export async function assertStorageStatesReady(store: StorageStateStore, targets: Readonly<Record<string, TargetDefinition>>, config: Pick<ResolvedConfig, 'targets'>): Promise<void> {
  for (const name of Object.keys(targets).sort()) {
    const path = config.targets[name]?.storageState;
    if (path !== undefined) await store.load(name, path);
  }
}
