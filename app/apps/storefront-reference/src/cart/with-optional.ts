/**
 * `base` with `key` set to `value` only when there is one. With exact optional properties an absent key is not the same
 * as a key holding `undefined`, and this is the one place of the Cart that tells them apart.
 */
export function withOptional<Base extends object, Key extends string, Value>(
  base: Base,
  key: Key,
  value: Value | undefined,
): Base & Readonly<Partial<Record<Key, Value>>>;
export function withOptional<Base extends object, Value>(base: Base, key: string, value: Value | undefined): Base {
  return value === undefined ? base : { ...base, [key]: value };
}
