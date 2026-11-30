import { Option, Redacted } from 'effect';

import { escapeHtml } from './escape.ts';
import type { RenderedMessage } from './interpolation.ts';

/**
 * The completion of the owner-rendered slots (#1617), the one place a released secret meets the approved text. The generic
 * renderer never sees a secret: it leaves each slot in place, and this fills them in one pass, so a released value is never
 * read as another slot.
 */

/** The slot exactly as the generic renderer leaves it. */
const slot = /\{\{(?<name>[a-z][a-z0-9_]*)\}\}/gu;

/** The finished content, protected from here on. */
export interface CompletedContent {
  readonly html: Redacted.Redacted;
  readonly subject: Redacted.Redacted;
  readonly text: Redacted.Redacted;
}

const filled = (content: string, values: ReadonlyMap<string, string>, present: (value: string) => string) =>
  content.replaceAll(slot, (token, name: string) => {
    const value = values.get(name);
    return value === undefined ? token : present(value);
  });

const asIs = (value: string) => value;

/**
 * None unless every slot the message still carries has a value and none sits in the subject, which every mail client shows in
 * clear: a message with a missing link or code never exists.
 */
export const fillOwnerSlots = (
  rendered: RenderedMessage,
  released: ReadonlyMap<string, Redacted.Redacted>,
): Option.Option<CompletedContent> => {
  const values = new Map(
    [...released].flatMap(([name, value]) => {
      const revealed = Redacted.value(value);
      return revealed.trim() === '' ? [] : [[name, revealed] as const];
    }),
  );
  const complete = rendered.ownerSlots.every((name) => values.has(name) && !rendered.subject.includes(`{{${name}}}`));
  return complete
    ? Option.some({
        html: Redacted.make(filled(rendered.html, values, escapeHtml)),
        subject: Redacted.make(rendered.subject),
        text: Redacted.make(filled(rendered.text, values, asIs)),
      })
    : Option.none();
};
