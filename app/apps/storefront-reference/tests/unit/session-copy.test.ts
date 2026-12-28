import { expect, it } from 'effect-rstest';

import type { Labels } from '../../src/storefront/labels.ts';

import { labelsOf } from '../../src/storefront/labels.ts';

/** The words of a language with every text emptied: what is left is the names a language has to have. */
const namesOf = (words: Labels['session']): string => JSON.stringify(words).replaceAll(/:"(?:[^"\\]|\\.)*"/gu, ':""');

it('has the same words in Czech and English for the session, and says the copy is only proposed', () => {
  const cs = labelsOf('cs').session;
  const en = labelsOf('en').session;
  expect(namesOf(cs)).toBe(namesOf(en));
  expect(cs.copyStatus).toMatch(/^PROPOSED/u);
  expect(en.copyStatus).toMatch(/^PROPOSED/u);
  // Every refusal the backend can state has its own words.
  expect(Object.keys(en.page.refused).toSorted()).toEqual([
    'ACCOUNT_DISABLED',
    'AUTHENTICATION_FAILED',
    'INVALID',
    'MFA_NOT_SUPPORTED',
    'RATE_LIMITED',
    'SESSION_LIMIT_REACHED',
    'VERIFICATION_REQUIRED',
  ]);
});
