import { afterEach, beforeEach, spyOn } from 'bun:test';

const nativeHash = Bun.password.hash.bind(Bun.password);
let restoreHash: (() => void) | undefined;

function useFastHash() {
  const hash = spyOn(Bun.password, 'hash').mockImplementation(plain =>
    nativeHash(plain, { algorithm: 'argon2id', memoryCost: 1024, timeCost: 1 }));
  restoreHash = () => hash.mockRestore();
}

function restoreNativeHash() {
  restoreHash?.();
  restoreHash = undefined;
}

// Keep real Argon2id verification while avoiding production KDF costs in unrelated cases.
export function installFastPasswordHash() {
  beforeEach(useFastHash);
  afterEach(restoreNativeHash);
}

export async function withProductionPasswordHash<T>(run: () => Promise<T>): Promise<T> {
  restoreNativeHash();
  try {
    return await run();
  } finally {
    useFastHash();
  }
}
