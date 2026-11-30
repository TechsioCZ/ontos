import { Option, Redacted, Result } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { renderMessage } from '../../src/domain/language/interpolation.ts';
import { fillOwnerSlots } from '../../src/domain/language/owner-slots.ts';

/**
 * #1617: the ONE place a released secret meets the approved text. The generic renderer leaves the owner's slot in place; this
 * fills it, and a message that would still carry a slot, or that has one in its subject, is no message at all. Fictional copy.
 */
const rendered = (body = '[FICTIONAL] Code: {{one_time_code}}\n\n[FICTIONAL] Again: {{ one_time_code }}') =>
  Result.getOrThrow(
    renderMessage({
      contract: [{ kind: 'owner-rendered', name: 'one_time_code' }],
      language: 'cs',
      linkPolicy: { allowedOrigins: [] },
      template: {
        body,
        optionalPlaceholders: [],
        requiredPlaceholders: ['one_time_code'],
        subject: '[FICTIONAL] subject',
      },
      values: {},
    }),
  );

const released = (value: string) => new Map([['one_time_code', Redacted.make(value)]]);

describe('filling the owner-rendered slots of a prepared message (#1617)', () => {
  it('fills every slot of text and HTML, escaped in HTML, and answers only protected values', () => {
    const completed = Option.getOrThrow(fillOwnerSlots(rendered(), released(`<4&2>"'`)));
    expect(Redacted.value(completed.text)).toBe(`[FICTIONAL] Code: <4&2>"'\n\n[FICTIONAL] Again: <4&2>"'`);
    expect(Redacted.value(completed.html)).toBe(
      '<p>[FICTIONAL] Code: &lt;4&amp;2&gt;&quot;&#39;</p>\n<p>[FICTIONAL] Again: &lt;4&amp;2&gt;&quot;&#39;</p>',
    );
    expect(Redacted.value(completed.subject)).toBe('[FICTIONAL] subject');
    expect(JSON.stringify(completed)).not.toContain('4&2');
  });

  it('never fills a slot twice: a released value that reads as a slot stays literal', () => {
    const completed = Option.getOrThrow(fillOwnerSlots(rendered('{{one_time_code}}'), released('{{one_time_code}}')));
    expect(Redacted.value(completed.text)).toBe('{{one_time_code}}');
  });

  it('answers nothing while any slot of the message has no value, and nothing for an empty value', () => {
    expect(Option.isNone(fillOwnerSlots(rendered(), new Map()))).toBe(true);
    expect(Option.isNone(fillOwnerSlots(rendered(), released('')))).toBe(true);
    expect(Option.isNone(fillOwnerSlots(rendered(), released(' \t\r\n ')))).toBe(true);
    expect(Option.isNone(fillOwnerSlots(rendered(), new Map([['other_slot', Redacted.make('x')]])))).toBe(true);
  });

  it('answers nothing for a message that carries a slot in its subject', () => {
    const message = rendered();
    expect(Option.isNone(fillOwnerSlots({ ...message, subject: 'Code {{one_time_code}}' }, released('1234')))).toBe(
      true,
    );
  });
});
