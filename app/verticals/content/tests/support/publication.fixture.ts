import { asc, eq } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import {
  contentChanges,
  contentRevisions,
  contentVariants,
  publicationEvents,
  useSelections,
} from '../../src/database/schema.ts';
import { OutboxPayloadSchema as publicationChangedSchema } from '../../shared/outbox/commerce-content-publication-changed-v1.ts';
import { OutboxPayloadSchema as bindingChangedSchema } from '../../shared/outbox/commerce-content-reference-binding-changed-v1.ts';
import type { contentModel } from './model.fixture.ts';

export const PUBLICATION_TOPIC = 'commerce.content.publication-changed.v1';
export const BINDING_TOPIC = 'commerce.content.reference-binding-changed.v1';

const schemaOfTopic = {
  [BINDING_TOPIC]: bindingChangedSchema,
  [PUBLICATION_TOPIC]: publicationChangedSchema,
} as const;

const isPublicationTopic = Schema.is(Schema.Literals([BINDING_TOPIC, PUBLICATION_TOPIC]));
type PublicationTopic = keyof typeof schemaOfTopic;

const decodedSignal = ({ payloadJson, topic }: { readonly payloadJson: unknown; readonly topic: PublicationTopic }) =>
  Schema.decodeUnknownEffect(schemaOfTopic[topic], { onExcessProperty: 'error' })(payloadJson).pipe(
    Effect.map((payload) => ({ ...payload, topic })),
  );

const publicationMessages = <Message extends { readonly payloadJson: unknown; readonly topic: string }>(
  outbox: readonly Message[],
) => outbox.flatMap(({ payloadJson, topic }) => (isPublicationTopic(topic) ? [{ payloadJson, topic }] : []));

const firstRow = <Row>([row]: readonly Row[]) => row;
const idsOf = (rows: readonly { readonly id: string }[]) => rows.map(({ id }) => id);

/** What a publication writes, read back as the runtime role for the Tenant of one Content model. */
export const publicationReads = (model: ReturnType<typeof contentModel>) => {
  const { database, tenantId } = model;
  const variantRow = (variantId: string) =>
    database
      .inTenant(tenantId, (transaction) =>
        transaction.select().from(contentVariants).where(eq(contentVariants.id, variantId)).pipe(Effect.map(firstRow)),
      )
      .pipe(Effect.orDie);
  const revisionIdsOf = (variantId: string) =>
    database
      .inTenant(tenantId, (transaction) =>
        transaction
          .select({ id: contentRevisions.id })
          .from(contentRevisions)
          .where(eq(contentRevisions.variantId, variantId))
          .orderBy(asc(contentRevisions.sequence))
          .pipe(Effect.map(idsOf)),
      )
      .pipe(Effect.orDie);
  const publicationsOf = (variantId: string) =>
    database
      .inTenant(tenantId, (transaction) =>
        transaction
          .select()
          .from(publicationEvents)
          .where(eq(publicationEvents.variantId, variantId))
          .orderBy(asc(publicationEvents.changePosition)),
      )
      .pipe(Effect.orDie);
  const feed = database
    .inTenant(tenantId, (transaction) =>
      transaction
        .select()
        .from(contentChanges)
        .where(eq(contentChanges.tenantId, tenantId))
        .orderBy(asc(contentChanges.position)),
    )
    .pipe(Effect.orDie);
  const selections = database
    .inTenant(tenantId, (transaction) =>
      transaction.select().from(useSelections).where(eq(useSelections.tenantId, tenantId)),
    )
    .pipe(Effect.orDie);
  /** Every publication signal, decoded closed with the published schema of its topic, in position order. */
  const signals = Effect.gen(function* decodedSignals() {
    const { outbox } = yield* model.actions.evidence;
    const decoded = yield* Effect.forEach(publicationMessages(outbox), decodedSignal, { concurrency: 1 });
    return decoded.toSorted((left, right) => left.changePosition - right.changePosition);
  }).pipe(Effect.orDie);
  return { feed, publicationsOf, revisionIdsOf, selections, signals, variantRow };
};
