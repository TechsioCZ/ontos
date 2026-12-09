import { describe, expect, it } from 'effect-rstest';

import { ProtectedReleaseUnavailable } from '../../src/domain/handoff/protected-release-errors.ts';
import {
  RELEASE_INCOMPLETE,
  RELEASE_SOURCE_UNCONFIRMED,
  RELEASE_UNAVAILABLE,
  releaseUnavailableStopOf,
} from '../../src/domain/handoff/release-checks.ts';
import { stopReasonCodeOf } from '../../src/domain/history/timeline.ts';
import { LanguageHandoffStopReasonSchema } from '../../src/domain/language/handoff.ts';
import { RENDER_REFUSAL_CODES } from '../../src/domain/language/interpolation.ts';
import { TemplatePinBlocked } from '../../shared/template-revision-errors.ts';

/**
 * [#1634] The ONE closed code a stop is shown under. On a Technical Retry it is stored in a column the database checks against
 * `^[A-Z][A-Z0-9_]{0,79}$`, so a template or language cause, kept lower case in the stop itself, is shown upper-cased.
 * The causes come from the literal lists of their own modules, so a new cause that could not be stored fails here.
 */

const STORABLE = /^[A-Z][A-Z0-9_]{0,79}$/u;

describe('the shown code of a handoff stop', () => {
  it.each([
    ...TemplatePinBlocked.fields.code.literals.map((cause) => ['TEMPLATE_PIN', cause] as const),
    ...RENDER_REFUSAL_CODES.map((cause) => ['TEMPLATE_CONTENT', cause] as const),
    ...LanguageHandoffStopReasonSchema.literals.map((cause) => ['LANGUAGE_GATE', cause] as const),
  ])('shows a %s stop under its own cause: %s', (category, cause) => {
    const code = stopReasonCodeOf({ category, cause });
    expect(code).toBe(cause.toUpperCase());
    expect(code).toMatch(STORABLE);
  });

  it('keeps a source the owner cannot yet see as committed apart from an owner outage, both retryable (T3-34)', () => {
    const unconfirmed = releaseUnavailableStopOf(new ProtectedReleaseUnavailable({ reason: 'SOURCE_UNCONFIRMED' }));
    const outage = releaseUnavailableStopOf(new ProtectedReleaseUnavailable({ reason: 'OWNER_UNAVAILABLE' }));
    expect(outage).toEqual(RELEASE_UNAVAILABLE);
    expect(unconfirmed).toEqual(RELEASE_SOURCE_UNCONFIRMED);
    expect([unconfirmed, outage].map(stopReasonCodeOf)).toEqual([
      'PROTECTED_RELEASE_SOURCE_UNCONFIRMED',
      'PROTECTED_RELEASE_UNAVAILABLE',
    ]);
    expect(
      [unconfirmed, outage].every(({ category, proven }) => category === 'SOURCE_AUTHORITY_UNAVAILABLE' && !proven),
    ).toBe(true);
  });

  it('keeps a release that could not answer apart from one that left the message incomplete', () => {
    const codes = [RELEASE_UNAVAILABLE, RELEASE_INCOMPLETE].map(stopReasonCodeOf);
    expect(codes).toEqual(['PROTECTED_RELEASE_UNAVAILABLE', 'PROTECTED_RELEASE_INCOMPLETE']);
    expect(codes.every((code) => STORABLE.test(code))).toBe(true);
    // any other owner that could not be asked keeps the category
    expect(stopReasonCodeOf({ category: 'SOURCE_AUTHORITY_UNAVAILABLE', cause: 'OWNER_UNAVAILABLE' })).toBe(
      'SOURCE_AUTHORITY_UNAVAILABLE',
    );
  });

  it('shows a source lifecycle stop as its reason and every other stop as its category', () => {
    expect(stopReasonCodeOf({ category: 'SOURCE_STALE', cause: 'SOURCE_CONSUMED' })).toBe('SOURCE_CONSUMED');
    expect(stopReasonCodeOf({ category: 'CHANNEL_UNUSABLE', cause: 'ENDPOINT_MASK_UNSAFE' })).toBe('CHANNEL_UNUSABLE');
  });
});
