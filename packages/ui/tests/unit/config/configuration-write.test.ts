import { afterAll, afterEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';

const key = 'bungee:settings-publication';
const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

// The store reads the marker once while the module is evaluated, so the stub must exist
// before the module loads and the first case starts from an unreadable marker.
const entries = new Map<string, string>([[key, '{broken']]);
const memory = {
  getItem: (name: string) => entries.get(name) ?? null,
  setItem: (name: string, value: string) => { entries.set(name, value); },
  removeItem: (name: string) => { entries.delete(name); },
};
const preExisting = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
Object.defineProperty(globalThis, 'sessionStorage', { value: memory, configurable: true, writable: true });
const { configurationWrite } = await import('../../../src/stores/configuration-write');

const refused = { getItem: memory.getItem, setItem: () => { throw new Error('QuotaExceededError'); }, removeItem: memory.removeItem };
const installed = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')!;
afterEach(() => {
  Object.defineProperty(globalThis, 'sessionStorage', { ...installed, configurable: true });
  entries.clear();
});
afterAll(() => {
  if (preExisting) Object.defineProperty(globalThis, 'sessionStorage', { ...preExisting, configurable: true });
  else delete (globalThis as Record<string, unknown>).sessionStorage;
});

test('an unreadable marker is dropped while loading instead of keeping an identity no query could resolve', () => {
  expect(entries.has(key)).toBe(false);
  expect(get(configurationWrite)).toEqual({ pending: null, persisted: true });
});

test('a new dispatch replaces an unresolved identity instead of being refused', () => {
  expect(configurationWrite.markDispatched(first)).toBe(true);
  expect(get(configurationWrite)).toEqual({ pending: { mutationId: first, accepted: false }, persisted: true });
  expect(configurationWrite.markDispatched(second)).toBe(true);
  expect(entries.get(key)).toBe(second);
  expect(get(configurationWrite)).toEqual({ pending: { mutationId: second, accepted: false }, persisted: true });
});

test('acceptance keeps the identity queryable and a settled result clears both', () => {
  configurationWrite.markDispatched(second);
  expect(configurationWrite.markAccepted(second)).toBe(true);
  expect(JSON.parse(entries.get(key)!)).toEqual({ version: 1, mutationId: second, accepted: true });
  expect(get(configurationWrite).pending).toEqual({ mutationId: second, accepted: true });
  expect(configurationWrite.clear()).toBe(true);
  expect(entries.has(key)).toBe(false);
  expect(get(configurationWrite)).toEqual({ pending: null, persisted: true });
});

test('a storage that refuses writes still tracks the dispatched identity in memory', () => {
  Object.defineProperty(globalThis, 'sessionStorage', { value: refused, configurable: true, writable: true });
  expect(configurationWrite.markDispatched(second)).toBe(false);
  expect(get(configurationWrite)).toEqual({ pending: { mutationId: second, accepted: false }, persisted: false });
});
