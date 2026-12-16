import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { PublicDocumentKeySchema } from '../../src/bff/public-document.ts';

const isKey = Schema.is(PublicDocumentKeySchema);

describe('public document key', () => {
  it('accepts a URL-safe opaque value of at least 32 characters', () => {
    expect(isKey('Ab0_-'.repeat(8))).toBe(true);
  });

  it('refuses a short, long or non URL-safe value', () => {
    expect(isKey('a'.repeat(31))).toBe(false);
    expect(isKey('a'.repeat(100))).toBe(true);
    expect(isKey('a'.repeat(101))).toBe(false);
    expect(isKey(`${'a'.repeat(32)}/`)).toBe(false);
  });
});
