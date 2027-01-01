import assert from 'node:assert/strict';
/** Names reach the output, so an address, a contact or free text stops the run. */
export const name = (value: unknown): string => {
  assert(typeof value === 'string' && /^[\w .-]{1,80}$/u.test(value), 'A name has unexpected characters');
  return value;
};
export const duration = (value: number): number => {
  assert(Number.isFinite(value) && value >= 0, 'A duration is missing or negative');
  return value;
};
