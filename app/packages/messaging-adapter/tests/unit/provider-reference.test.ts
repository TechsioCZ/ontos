import { ProviderObservationKeySchema, ProviderRefSchema } from '@app/communications-contracts/message-handoff';
import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { providerReferenceOf } from '../../src/provider-reference.ts';

/**
 * [#1650] A Resend id may be any non-empty string; Communications' safe reference is shorter and has a closed alphabet. One function carries an id across, so the receipt of a submission and a later event naming the same id agree.
 */

const referenceOf = (externalId: string) => Option.getOrUndefined(providerReferenceOf(externalId));
const HASHED = /^sha256:[0-9a-f]{64}$/u;

const safeEverywhere = (reference: string | undefined) =>
  Schema.is(ProviderRefSchema)(reference) && Schema.is(ProviderObservationKeySchema)(reference);

describe('an id the safe alphabet holds passes unchanged (#1650)', () => {
  it.each([
    'a',
    '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794',
    'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W',
    'a.b_c:d-e',
    'a'.repeat(200),
    // the reserved prefix is the lower case one this function itself writes
    'SHA256:abc',
  ])('%s', (id) => {
    expect(referenceOf(id)).toBe(id);
    expect(safeEverywhere(referenceOf(id))).toBe(true);
  });
});

describe('any other id up to 4 KiB is hashed, never cut or rewritten (#1650)', () => {
  it.each([
    ['201 characters', 'a'.repeat(201)],
    ['256 characters', 'a'.repeat(256)],
    // over the length Resend's answer was once read with: a representation limit never discards an acceptance (GOLD G)
    ['257 characters', 'a'.repeat(257)],
    ['4096 characters', 'a'.repeat(4096)],
    ['a space', 'ref 1'],
    ['a leading space', ' ref-1'],
    ['a slash', 'ref/1'],
    ['an address', 'person@example.test'],
    ['an angle bracket message id', '<0102@example.com>'],
    ['a URL', 'https://example.test/email/1'],
    ['a character outside ASCII', 'řef-1'],
    ['a leading dot', '.ref'],
    ['a line break', 'ref\n1'],
    ['the reserved prefix', `sha256:${'0'.repeat(64)}`],
  ])('%s', (_case, id) => {
    const reference = referenceOf(id);
    expect(reference).toMatch(HASHED);
    expect(safeEverywhere(reference)).toBe(true);
    // the same id always gives the same reference, so a later event finds the submission
    expect(referenceOf(id)).toBe(reference);
  });

  it.each([
    ['a shared prefix of 200 characters', `${'a'.repeat(200)}1`, `${'a'.repeat(200)}2`],
    ['a shared prefix of 4095 characters', `${'a'.repeat(4095)}1`, `${'a'.repeat(4095)}2`],
    ['a trailing space', 'ref/1', 'ref/1 '],
    ['letter case', 'ref/A', 'ref/a'],
    ['composed and decomposed letters', '\u00E9/1', 'e\u0301/1'],
    ['two unpaired surrogates', 'ref/\uD800', 'ref/\uD801'],
    ['an unpaired surrogate and the replacement character', 'ref/\uD800', 'ref/�'],
  ])('two different ids stay different: %s', (_case, left, right) => {
    expect(left).not.toBe(right);
    expect(referenceOf(left)).not.toBe(referenceOf(right));
  });

  it('an id that looks like a hashed reference cannot take the place of the id it was written for', () => {
    const hashed = referenceOf('ref 1');
    expect(referenceOf(hashed ?? '')).not.toBe(hashed);
  });
});

describe('an id that is empty or over the 4 KiB bound has no reference (#1650)', () => {
  it.each([
    ['empty', ''],
    ['longer than 4096 characters', 'a'.repeat(4097)],
  ])('%s', (_case, id) => {
    expect(Option.isNone(providerReferenceOf(id))).toBe(true);
  });
});
