import { Predicate } from 'effect';
import { expect } from 'effect-rstest';

type FieldValue = boolean | number | readonly string[] | string | undefined;

/**
 * Asserts that a value is the named member of a tagged union and carries the given fields. The member is read the way
 * the effect `Predicate` reads it, so a test does not restate the union's vocabulary by comparing a tag by hand.
 */
export const expectTagged = (
  value: { readonly _tag: string },
  tag: string,
  fields: Readonly<Record<string, FieldValue>> = {},
): void => {
  expect(Predicate.isTagged(value, tag), `expected a ${tag}`).toBe(true);
  expect(value).toMatchObject(fields);
};
