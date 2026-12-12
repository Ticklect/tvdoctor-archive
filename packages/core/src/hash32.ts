/**
 * Shared FNV-1a 32-bit hashing for fingerprint identities, semantic issue
 * IDs, and restoration-diagnostic token hashes. The exact byte output is an
 * identity contract across reports — do not change the algorithm or seeds.
 */
export const HASH32_FIRST_SEED = 0x811c9dc5;
export const HASH32_SECOND_SEED = 0x9e3779b9;

/** One FNV-1a step: xor the code unit, then multiply by the FNV prime. */
export function hash32Step(hash: number, code: number): number {
  return Math.imul(hash ^ code, 0x01000193) >>> 0;
}

export function hash32(value: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = hash32Step(hash, value.charCodeAt(index));
  }
  return hash.toString(16).padStart(8, "0");
}
