import type { ContentChangeEntry, ContentChangesResponse } from '@app/content-contracts/content-changes';
import { ChangePositionSchema } from '@app/content-contracts/content';
import { ContentChangesResponseSchema } from '@app/content-contracts/content-changes';
import { PublishedContentResponseSchema } from '@app/content-contracts/published-content';
import type { PublishedContentResponse } from '@app/content-contracts/published-content';
import { PublishedContentSetResponseSchema } from '@app/content-contracts/published-content-set';
import type { PublishedContentSetCursor } from '@app/content-contracts/published-content-set';
import { subjectKeyOf, subjectOfKey } from '@app/content-contracts/subject';
import { ContentUseSchema } from '@app/content-contracts/use';
import type { ContentUse } from '@app/content-contracts/use';
import { Effect, Option, Schema } from 'effect';

import { OutboxPayloadSchema as bindingChanged } from '../../shared/outbox/commerce-content-reference-binding-changed-v1.ts';
import { OutboxPayloadSchema as externalDomainChanged } from '../../shared/outbox/commerce-content-external-domain-changed-v1.ts';
import { OutboxPayloadSchema as publicationChanged } from '../../shared/outbox/commerce-content-publication-changed-v1.ts';
import { OutboxPayloadSchema as selectionChanged } from '../../shared/outbox/commerce-content-selection-changed-v1.ts';
import type { ContentResponse } from './production-http.fixture.ts';
import type { PublishedTenant } from './published.fixture.ts';

/*
 * A reference consumer of published Content, for tests only: it keeps a copy the way the published contract says a
 * consumer recovers one, so the tests can lose, repeat and reorder what reaches it. Content builds no such consumer.
 */

interface Copy {
  /** False while a change or a failure leaves the copy unconfirmed: it is not served until a read confirms it. */
  readonly confirmed: boolean;
  readonly language: string;
  readonly text?: PublishedContentResponse | undefined;
  readonly use: ContentUse;
}

/** What invalidates a copy, taken from a change or a signal alike. */
type Invalidation =
  | { readonly contentId: string; readonly kind: 'publication'; readonly variantId: string }
  | { readonly hostKey: string; readonly kind: 'host' }
  | { readonly kind: 'selection'; readonly language: string; readonly use: ContentUse };

/** What a consumer writes to its own store. Nothing in it says a copy may still be served. */
const StoredSchema = Schema.fromJsonString(
  Schema.Struct({
    copies: Schema.Array(
      Schema.Struct({
        language: Schema.String,
        text: Schema.optionalKey(PublishedContentResponseSchema),
        use: ContentUseSchema,
      }),
    ),
    position: Schema.optionalKey(ChangePositionSchema),
    proved: Schema.Boolean,
  }),
);

const keyOf = (use: ContentUse, language: string) => `${use.useKey}|${subjectKeyOf(use.subject)}|${language}`;

const dependsOn = (copy: Copy, change: Invalidation): boolean => {
  const { text } = copy;
  if (change.kind === 'selection' && keyOf(copy.use, copy.language) === keyOf(change.use, change.language)) {
    return true;
  }
  if (text === undefined || text.outcome === 'NO_SELECTION') {
    return false;
  }
  if (text.outcome !== 'PUBLISHED') {
    return change.kind === 'publication' && 'variantRef' in text && text.variantRef.resourceId === change.variantId;
  }
  const { dependencies, variantRef } = text;
  if (change.kind === 'host') {
    return dependencies.hostKeys.some((hostKey) => hostKey === change.hostKey);
  }
  if (change.kind === 'selection') {
    return (
      copy.language === change.language && dependencies.linkedTargets.some(({ useKey }) => useKey === change.use.useKey)
    );
  }
  return (
    variantRef.resourceId === change.variantId ||
    dependencies.blockVariantIds.includes(change.variantId) ||
    dependencies.linkedTargets.some(({ contentId }) => contentId === change.contentId)
  );
};

const invalidationOfChange = (change: ContentChangeEntry): Invalidation => {
  if (change.kind === 'EXTERNAL_DOMAIN_CHANGED') {
    return { hostKey: change.hostKey, kind: 'host' };
  }
  return change.kind === 'SELECTION_CHANGED'
    ? { kind: 'selection', language: change.language, use: change.use }
    : { contentId: change.contentId, kind: 'publication', variantId: change.variantId };
};

export interface Signal {
  readonly payloadJson: unknown;
  readonly topic: string;
}

const strict = { onExcessProperty: 'error' } as const;

/** Every Content signal of the Tenant's outbox, in the order it was written. */
export const contentSignals = (content: PublishedTenant) =>
  content.fixture.evidence.pipe(
    Effect.map(({ outbox }): readonly Signal[] =>
      outbox
        .filter(({ topic }) => topic.startsWith('commerce.content.'))
        .map(({ payloadJson, topic }) => ({ payloadJson, topic })),
    ),
  );

/** A signal read with the schema its producer publishes; only what invalidates is taken from it. */
const invalidationsOfSignal = Effect.fnUntraced(function* invalidationsOfSignal({ payloadJson, topic }: Signal) {
  if (topic === 'commerce.content.external-domain-changed.v1') {
    const { hostKey } = yield* Schema.decodeUnknownEffect(externalDomainChanged, strict)(payloadJson);
    return [{ hostKey, kind: 'host' as const }];
  }
  if (topic === 'commerce.content.selection-changed.v1') {
    const { language, subjectKey, target, tenantId, useKey } = yield* Schema.decodeUnknownEffect(
      selectionChanged,
      strict,
    )(payloadJson);
    const none: readonly Invalidation[] = [];
    // The consumer reads the Tenant context. A use is a key and, for a product's own text, that product.
    const use = Option.match(yield* subjectOfKey(tenantId, subjectKey), {
      onNone: () => ({ useKey }),
      onSome: (subject) => ({ subject, useKey }),
    });
    return target.kind === 'TENANT' ? [{ kind: 'selection' as const, language, use }] : none;
  }
  const schema = topic === 'commerce.content.publication-changed.v1' ? publicationChanged : bindingChanged;
  const { contentId, variantId } = yield* Schema.decodeUnknownEffect(schema, strict)(payloadJson);
  return [{ contentId, kind: 'publication' as const, variantId }];
});

const statusIs = (status: number) => (response: Pick<ContentResponse, 'status'>) => response.status === status;

/** All a consumer needs: the three published reads under its own authority. */
export interface PublishedReads {
  readonly askChanges: PublishedRead;
  readonly askPublished: PublishedRead;
  readonly askSet: PublishedRead;
}
type PublishedRead = <Input>(input: Input) => Effect.Effect<Pick<ContentResponse, 'body' | 'status'>>;

/** `stored` is what an earlier run saved: a restarted consumer holds it and serves none of it before a read. */
export const referenceConsumer = (content: PublishedReads, stored?: string) => {
  const { askChanges, askPublished, askSet } = content;
  const restored = stored === undefined ? undefined : Schema.decodeUnknownSync(StoredSchema, strict)(stored);
  const copies = new Map<string, Copy>(
    restored?.copies.map((copy) => [keyOf(copy.use, copy.language), { ...copy, confirmed: false }]),
  );
  /** The change position every copy is at least as new as; none before a first traversal. */
  let position = Option.fromUndefinedOr(restored?.position);
  /** Whether the last traversal proved the keys held to be the whole set. */
  let proved = restored?.proved ?? false;

  /** The client may no longer read: nothing it holds is served again. */
  const stop = () => {
    copies.clear();
    position = Option.none();
    proved = false;
  };
  const unconfirm = (matches: (copy: Copy) => boolean) => {
    for (const [key, copy] of copies) {
      if (matches(copy)) {
        copies.set(key, { ...copy, confirmed: false });
      }
    }
  };

  const reread = Effect.fnUntraced(function* reread() {
    for (const [key, copy] of copies) {
      if (copy.confirmed) {
        continue;
      }
      const response = yield* askPublished({ context: {}, language: copy.language, use: copy.use });
      if (statusIs(403)(response)) {
        stop();
        return;
      }
      if (statusIs(200)(response)) {
        const text = yield* Schema.decodeUnknownEffect(PublishedContentResponseSchema, strict)(response.body);
        copies.set(key, { ...copy, confirmed: true, text });
      }
    }
  });

  const invalidate = (change: Invalidation) => {
    if (change.kind === 'selection') {
      const key = keyOf(change.use, change.language);
      if (!copies.has(key)) {
        copies.set(key, { confirmed: false, language: change.language, use: change.use });
      }
    }
    unconfirm((copy) => dependsOn(copy, change));
  };

  /** Reads every change after the held position, then reads again what they invalidated. */
  const sync = Effect.fnUntraced(function* sync(limit = 500) {
    if (Option.isNone(position)) {
      return;
    }
    let after: number = position.value;
    let complete = false;
    while (!complete) {
      const response: Pick<ContentResponse, 'body' | 'status'> = yield* askChanges({ after, context: {}, limit });
      if (statusIs(403)(response)) {
        stop();
        return;
      }
      if (!statusIs(200)(response)) {
        // What changed cannot be learned, so nothing held is confirmed.
        unconfirm(() => true);
        return;
      }
      const page: ContentChangesResponse = yield* Schema.decodeUnknownEffect(
        ContentChangesResponseSchema,
        strict,
      )(response.body);
      for (const change of page.changes) {
        invalidate(invalidationOfChange(change));
      }
      after = page.nextPosition;
      ({ complete } = page);
    }
    position = Option.some(after);
    yield* reread();
  });

  /**
   * Rebuilds from an empty store or over a held one: traverse the set, then apply the changes after its first position.
   * Held copies the traversal did not name are deleted only on its completeness proof. `pages` stops early, and
   * `between` runs after each page, as other work does while a traversal is under way.
   */
  const bootstrap = <Failure = never, Requirements = never>(
    options: {
      readonly between?: (page: number) => Effect.Effect<void, Failure, Requirements>;
      readonly limit?: number;
      readonly pages?: number;
    } = {},
  ) =>
    Effect.gen(function* traverse() {
      const { between = () => Effect.void, limit = 100, pages = Number.POSITIVE_INFINITY } = options;
      const named = new Set<string>();
      let cursor: PublishedContentSetCursor | undefined;
      let first: number | undefined;
      proved = false;
      unconfirm(() => true);
      for (let page = 1; page <= pages; page += 1) {
        const response = yield* askSet(cursor === undefined ? { context: {}, limit } : { context: {}, cursor, limit });
        if (statusIs(403)(response)) {
          stop();
          return { proved: false };
        }
        if (!statusIs(200)(response)) {
          return { proved: false };
        }
        const answer = yield* Schema.decodeUnknownEffect(PublishedContentSetResponseSchema, strict)(response.body);
        first ??= answer.changePosition;
        for (const { language, use } of answer.entries) {
          const key = keyOf(use, language);
          named.add(key);
          copies.set(key, { confirmed: false, language, text: copies.get(key)?.text, use });
        }
        yield* between(page);
        cursor = answer.nextCursor;
        if (answer.traversalFinished) {
          const complete = answer.completeness !== undefined;
          if (complete) {
            for (const key of [...copies.keys()].filter((held) => !named.has(held))) {
              copies.delete(key);
            }
          }
          position = Option.some(first);
          yield* reread();
          yield* sync();
          // A refusal while catching up cleared the store: nothing is proved of an empty one.
          proved = complete && Option.isSome(position);
          return { proved };
        }
      }
      return { proved: false };
    });

  return {
    bootstrap,
    /** Whole only after a proved traversal, and only while every copy held is confirmed. */
    complete: () => proved && [...copies.values()].every(({ confirmed }) => confirmed),
    /** The keys the consumer holds at all, served or not. */
    held: () => [...copies.keys()].toSorted(),
    /** A signal grants nothing and carries no text: it only makes the consumer read again. */
    receive: Effect.fnUntraced(function* receive(signal: Signal) {
      for (const change of yield* invalidationsOfSignal(signal)) {
        invalidate(change);
      }
      yield* reread();
    }),
    save: () =>
      Schema.encodeSync(StoredSchema)({
        copies: [...copies.values()].map(({ language, text, use }) =>
          text === undefined ? { language, use } : { language, text, use },
        ),
        proved,
        ...Option.match(position, { onNone: () => ({}), onSome: (at) => ({ position: at }) }),
      }),
    /** What the consumer would show for a use: a confirmed published copy, or nothing. */
    served: (useKey: string, language = 'cs', subject?: ContentUse['subject']) => {
      const copy = copies.get(keyOf(subject === undefined ? { useKey } : { subject, useKey }, language));
      return copy?.confirmed === true && copy.text?.outcome === 'PUBLISHED' ? copy.text : undefined;
    },
    sync,
  };
};
