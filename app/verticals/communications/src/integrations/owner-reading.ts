import { Context, Effect, Option } from 'effect';

import type { CommunicationResourceRef } from '../domain/catalog/vocabulary.ts';

/**
 * ONE reading of the owners about one recipient (#1617): the stretch of work inside which identical owner questions are the
 * same question. A reading lives only in the fiber that runs it, so a later evaluation, the final reading, a redelivery and a
 * restart each start a new one and ask again.
 */
interface OwnerReading {
  readonly recipientRef: CommunicationResourceRef;
}

/** The reading in progress; an owner adapter reads it to know what it may share. None outside a reading. */
export const CurrentOwnerReading = Context.Reference<Option.Option<OwnerReading>>(
  '@app/communications/integrations/owner-reading/CurrentOwnerReading',
  { defaultValue: () => Option.none() },
);

/** Runs a program as one new reading: every execution gets its own, never the one of an earlier run. */
export const withOwnerReading = ({ recipientRef }: OwnerReading) =>
  Effect.updateService(CurrentOwnerReading, () => Option.some({ recipientRef }));
