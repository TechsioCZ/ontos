import { describe, expect, it } from 'effect-rstest';

import { stopReasonCodeOf } from '../../src/domain/history/timeline.ts';
import { TemplatePinBlocked } from '../../shared/template-revision-errors.ts';

/**
 * [#1634] The ONE closed code a stop is shown under. On a Technical Retry it is stored in a column the database checks against
 * `^[A-Z][A-Z0-9_]{0,79}$`, so a template or language cause, kept lower case in the stop itself, is shown upper-cased.
 */

const STORABLE = /^[A-Z][A-Z0-9_]{0,79}$/u;

describe('the shown code of a handoff stop', () => {
  it.each([
    ...TemplatePinBlocked.fields.code.literals.map((cause) => ['TEMPLATE_PIN', cause] as const),
    ['TEMPLATE_CONTENT', 'required_value_missing'],
    ['TEMPLATE_CONTENT', 'content_not_equivalent'],
    ['LANGUAGE_GATE', 'czech_revision_required_by_mode_b'],
    ['LANGUAGE_GATE', 'language_policy_unreadable'],
    ['LANGUAGE_GATE', 'template_revision_ambiguous'],
  ] as const)('shows a %s stop under its own cause: %s', (category, cause) => {
    const code = stopReasonCodeOf({ category, cause });
    expect(code).toBe(cause.toUpperCase());
    expect(code).toMatch(STORABLE);
  });

  it('shows a source lifecycle stop as its reason and every other stop as its category', () => {
    expect(stopReasonCodeOf({ category: 'SOURCE_STALE', cause: 'SOURCE_CONSUMED' })).toBe('SOURCE_CONSUMED');
    expect(stopReasonCodeOf({ category: 'CHANNEL_UNUSABLE', cause: 'ENDPOINT_MASK_UNSAFE' })).toBe('CHANNEL_UNUSABLE');
    expect(stopReasonCodeOf({ category: 'SOURCE_AUTHORITY_UNAVAILABLE', cause: 'PROTECTED_RELEASE_INCOMPLETE' })).toBe(
      'SOURCE_AUTHORITY_UNAVAILABLE',
    );
  });
});
