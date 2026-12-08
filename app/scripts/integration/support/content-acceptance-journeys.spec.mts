/*
 * What the acceptance cases do over the composed world: Content's public Actions and reads, each request under its own
 * Shell-issued assertion. Nothing here reads or writes Content's storage.
 */
import { randomUUID } from 'node:crypto';

import { Effect, Schema } from 'effect';
import { expect } from 'effect-rstest';

import { ContentHistoryResponseSchema } from '../../../packages/content-contracts/src/apis/content-history.ts';
import { PublishedContentResponseSchema } from '../../../packages/content-contracts/src/apis/published-content.ts';
import type { ContentKind } from '../../../packages/content-contracts/src/domain/content.ts';
import {
  ChangeSelectionResultSchema,
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
  WithdrawPublicationResultSchema,
} from '../../../verticals/content/shared/action-contracts.ts';
import { referenceConsumer } from '../../../verticals/content/tests/support/reference-consumer.ts';

import { ContentAcceptanceWorld } from './content-acceptance-world.spec.mts';
import type { Actor, CallOptions, Exchange } from './content-acceptance-world.spec.mts';

type Target =
  | { readonly kind: 'TENANT' }
  | { readonly channel: 'B2B' | 'B2C'; readonly kind: 'CHANNEL' }
  | { readonly channel: 'B2B' | 'B2C'; readonly kind: 'STOREFRONT'; readonly storefrontAppId: string };

interface Variant {
  readonly contentId: string;
  readonly variantId: string;
}

interface VariantOptions {
  readonly actor?: Actor;
  readonly contentId?: string;
  readonly language?: string;
  readonly scope?: Target;
  readonly subject?: object;
}

/** The decoded body of a request the case expects to have succeeded. */
export const accepted = <Result extends Schema.ConstraintDecoder<unknown>>(result: Result, exchange: Exchange) => {
  expect(exchange.status, exchange.text).toBe(200);
  return Schema.decodeUnknownEffect(result)(exchange.body);
};

export const reference = <Module extends string, Type extends string>(
  moduleId: Module,
  resourceType: Type,
  resourceId: string,
  tenantId: string,
) => ({ moduleId, resourceId, resourceType, tenantId });

export const words = (text: string) => ({ text, type: 'text' as const });
export const paragraph = (blockId: string, ...spans: readonly object[]) => ({
  blockId,
  spans,
  type: 'paragraph' as const,
});
export const textPage = (title: string, text: string) => ({ blocks: [paragraph('body', words(text))], title });

export const journeys = Effect.gen(function* journeys() {
  const world = yield* ContentAcceptanceWorld;
  const { tenantId } = world;

  const read = <Input,>(actor: Actor, name: string, input: Input, options?: CallOptions) =>
    world.call(actor, 'content', `/reads/${name}`, input, options);
  const action = <Input,>(actor: Actor, name: string, input: Input, options: CallOptions = {}) =>
    world.call(actor, 'content', `/content/actions/${name}`, input, { idempotencyKey: randomUUID(), ...options });

  const newVariant = Effect.fnUntraced(function* newVariant(kind: ContentKind, options: VariantOptions = {}) {
    const { actor = 'editor', language = 'cs', scope = { kind: 'TENANT' }, subject } = options;
    const named = { internalName: `${kind} ${randomUUID()}`, kind };
    const contentId =
      options.contentId ??
      (yield* accepted(
        CreateContentResultSchema,
        yield* action(actor, 'create-content', subject === undefined ? named : { ...named, subject }),
      )).contentId;
    const created = yield* action(actor, 'create-variant', { contentId, language, scope });
    return { contentId, variantId: (yield* accepted(CreateVariantResultSchema, created)).variantId };
  });

  const save = Effect.fnUntraced(function* save<Document>(
    variant: Variant,
    document: Document,
    options: { readonly actor?: Actor; readonly head?: string; readonly note?: string } = {},
  ) {
    const { actor = 'editor', head, note } = options;
    // Only these two: a variant a case holds may carry more, which the strict decoder refuses.
    const { contentId, variantId } = variant;
    const first = { contentId, document, variantId };
    const based = head === undefined ? first : { ...first, expectedHeadRevisionId: head };
    const payload = note === undefined ? based : { ...based, editorialNote: note };
    const saved = yield* action(actor, 'save-revision', payload);
    return (yield* accepted(SaveRevisionResultSchema, saved)).revisionId;
  });

  const publish = Effect.fnUntraced(function* publish(
    variant: Variant,
    revisionId: string,
    expectedPublicationVersion?: number,
    actor?: Actor,
  ) {
    const { contentId, variantId } = variant;
    const stated = { contentId, expectedPublicationVersion: expectedPublicationVersion ?? 0, revisionId, variantId };
    const response = yield* action(actor ?? 'editor', 'publish-revision', stated);
    return yield* accepted(PublishRevisionResultSchema, response);
  });

  const withdraw = Effect.fnUntraced(function* withdraw(variant: Variant, expectedPublicationVersion: number) {
    const { contentId, variantId } = variant;
    const stated = { contentId, expectedPublicationVersion, variantId };
    const response = yield* action('editor', 'withdraw-publication', stated);
    return yield* accepted(WithdrawPublicationResultSchema, response);
  });

  const publishedVariant = Effect.fnUntraced(function* publishedVariant<Document>(
    kind: ContentKind,
    document: Document,
    options: VariantOptions = {},
  ) {
    const variant = yield* newVariant(kind, options);
    const revisionId = yield* save(variant, document, { actor: options.actor ?? 'editor' });
    yield* publish(variant, revisionId, 0, options.actor ?? 'editor');
    return { ...variant, revisionId };
  });

  /** Determines `choice` for a use and answers the determination's new version. */
  const select = Effect.fnUntraced(function* select(
    choice: Variant | 'NONE' | 'UNSET',
    options: {
      readonly actor?: Actor;
      readonly expectedVersion?: number;
      readonly language?: string;
      readonly subject?: object;
      readonly target?: Target;
      readonly useKey: string;
    },
  ) {
    const { actor = 'editor', expectedVersion = 0, language = 'cs', subject, target = { kind: 'TENANT' } } = options;
    const use = subject === undefined ? { useKey: options.useKey } : { subject, useKey: options.useKey };
    const stated = { expectedVersion, language, target, use };
    const payload =
      choice === 'NONE' || choice === 'UNSET'
        ? { ...stated, choice }
        : { ...stated, choice: 'VARIANT', variantId: choice.variantId };
    const response = yield* action(actor, 'change-selection', payload);
    return (yield* accepted(ChangeSelectionResultSchema, response)).version;
  });

  const askPublished = <Input,>(input: Input, actor: Actor = 'storefront') => read(actor, 'published-content', input);
  const published = <Input,>(input: Input, actor?: Actor) =>
    askPublished(input, actor).pipe(Effect.flatMap((response) => accepted(PublishedContentResponseSchema, response)));
  /** What the Tenant context shows for one use, as the storefront client reads it. */
  const shown = (useKey: string, language = 'cs') => published({ context: {}, language, use: { useKey } });
  /** The same, required to be a published text. */
  const shownText = Effect.fnUntraced(function* shownText(useKey: string) {
    const answer = yield* shown(useKey);
    if (answer.outcome !== 'PUBLISHED') {
      return yield* Effect.die(`${useKey} is ${answer.outcome}`);
    }
    return answer;
  });

  const history = (contentId: string, actor: Actor = 'editor') =>
    read(actor, 'content-history', { contentId }).pipe(
      Effect.flatMap((response) => accepted(ContentHistoryResponseSchema, response)),
    );

  /** The reference consumer, reading as the storefront client does. */
  const consumer = () =>
    referenceConsumer({
      askChanges: <Input,>(input: Input) => read('storefront', 'content-changes', input).pipe(Effect.orDie),
      askPublished: <Input,>(input: Input) => askPublished(input).pipe(Effect.orDie),
      askSet: <Input,>(input: Input) => read('storefront', 'published-content-set', input).pipe(Effect.orDie),
    });

  return {
    action,
    askPublished,
    consumer,
    contentRef: (contentId: string) => reference('commerce.content', 'commerce.content.content', contentId, tenantId),
    history,
    newVariant,
    productRef: (resourceId = randomUUID()) =>
      reference('commerce.catalog', 'commerce.catalog.product', resourceId, tenantId),
    publish,
    published,
    publishedVariant,
    read,
    save,
    select,
    shown,
    shownText,
    variantRef: (variantId: string) =>
      reference('commerce.content', 'commerce.content.content-variant', variantId, tenantId),
    withdraw,
    world,
  };
});

/** Every member name an answer carries, however deep, to show what no answer states. */
export const memberNames = <Value,>(value: Value): readonly string[] => {
  if (Array.isArray(value)) {
    return value.flatMap(memberNames);
  }
  return Schema.is(Schema.Record(Schema.String, Schema.Unknown))(value)
    ? Object.entries(value).flatMap(([name, member]) => [name, ...memberNames(member)])
    : [];
};
