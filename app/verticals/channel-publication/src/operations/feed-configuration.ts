import type { ActionCollectorMethods, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Match, Option, Predicate, Schema } from 'effect';

import type {
  ChangeExclusionPayloadSchema,
  SetCategoryMappingPayloadSchema,
  SetOfferOverridePayloadSchema,
  UpdateConfigurationPayloadSchema,
} from '../../shared/operator-contracts.ts';
import {
  ConfigurationValueRefused,
  ConfigurationVerificationUnavailable,
  TargetNotAFeed,
} from '../../shared/operator-errors.ts';
import { LanguageTagSchema } from '../domain/identifiers.ts';
import { selectionPartOfKey } from '../domain/items.ts';
import type { OfferSelection } from '../domain/items.ts';
import { FeedOutputSchema } from '../domain/outputs.ts';
import { isWellFormedRecipientCategory } from '../feeds/categories.ts';
import { RECIPIENT_CATEGORY_LIST_SUBJECT } from '../feeds/configuration.ts';
import { offerIdentityKey } from '../offers/external-id.ts';
import { CatalogCategoryConfirmationPort } from './category-confirmation.ts';
import { CatalogOffersPort } from '../ports/catalog-offers.ts';
import { changeConfiguration, requireConfigurationVersion } from './configuration.ts';
import type { EntryChange } from './configuration.ts';
import type { refreshRequestedDomainEvents } from './refresh-request.ts';
import { claimForTarget } from './registration-claim.ts';
import { lockTarget } from './target-store.ts';
import type { TargetRow } from './target-store.ts';

/*
 * The Tenant's own settings of a feed (#1732, #1743). They project owner records into one recipient file: none of them
 * changes a Product, a Category, a price or an eligibility decision. A record a setting names is confirmed by its owner
 * when the setting is made; taking a setting back, or excluding an offer, needs no owner and works while one is down.
 */

type RefreshCollector = ActionCollectorMethods<typeof refreshRequestedDomainEvents>;

const feedOutputOf = (target: TargetRow) =>
  Schema.decodeUnknownEffect(FeedOutputSchema)(target.output).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(new TargetNotAFeed({ code: 'target_is_not_a_feed' }))),
  );

const refused = () => new ConfigurationValueRefused({ code: 'configuration_value_refused' });
const unverifiable = () => new ConfigurationVerificationUnavailable({ code: 'configuration_verification_unavailable' });

/** A usable answer of the owner confirms the record; a confirmed absence refuses it; anything else cannot tell. */
const requireKnown = <Outcome extends { readonly _tag: string }>(outcome: Outcome) =>
  Predicate.isTagged(outcome, 'Usable')
    ? Effect.void
    : Effect.fail(Predicate.isTagged(outcome, 'Absent') ? refused() : unverifiable());

/** The Catalog describes exactly this selection; an answer for another one confirms nothing. */
const requireKnownSelection = Effect.fn('FeedConfiguration.requireKnownSelection')(function* requireSelection(
  selection: OfferSelection,
  target: TargetRow,
) {
  const language = yield* Schema.decodeUnknownEffect(LanguageTagSchema)(target.language).pipe(Effect.orDie);
  const outcome = yield* (yield* CatalogOffersPort).describeSelection(selection, language);
  yield* requireKnown(outcome);
  const answersAnother =
    Predicate.isTagged(outcome, 'Usable') && offerIdentityKey(outcome.value.selection) !== offerIdentityKey(selection);
  yield* answersAnother ? Effect.fail(unverifiable()) : Effect.void;
});

const offerEntry = (
  kind: 'OFFER_OVERRIDE' | 'PRODUCT_CONFIGURATION_SELECTION',
  selection: OfferSelection,
  value: Schema.JsonObject | null,
): EntryChange => ({ kind, subjectKey: offerIdentityKey(selection), value });

/** Nothing when the request names no list; the list itself, or its removal, otherwise. */
const categoryListEntry = (
  categoryList: (typeof UpdateConfigurationPayloadSchema.Type)['categoryList'],
): readonly EntryChange[] =>
  categoryList === undefined
    ? []
    : [
        {
          kind: 'CATEGORY_LIST',
          subjectKey: RECIPIENT_CATEGORY_LIST_SUBJECT,
          value: Option.getOrNull(categoryList),
        },
      ];

export const setCategoryMapping = Effect.fn('TargetOperations.setCategoryMapping')(function* setCategoryMapping(
  transaction: ScopedTransactionExecutor,
  collector: RefreshCollector,
  { categoryId, expectedConfigurationVersion, mapping, targetId }: typeof SetCategoryMappingPayloadSchema.Type,
  principalId: string,
) {
  const target = yield* lockTarget(transaction, targetId);
  const output = yield* feedOutputOf(target);
  yield* requireConfigurationVersion(target, expectedConfigurationVersion);
  if (Option.isSome(mapping)) {
    if (!isWellFormedRecipientCategory(output, mapping.value.recipientCategory)) {
      return yield* refused();
    }
    yield* requireKnown(yield* (yield* CatalogCategoryConfirmationPort).confirmCategory(categoryId));
  }
  const value = mapping.pipe(
    Option.map(({ appliesTo, recipientCategory }) => ({ appliesTo, recipientCategory })),
    Option.getOrNull,
  );
  return yield* changeConfiguration(
    transaction,
    collector,
    target,
    { entries: [{ kind: 'CATEGORY_MAPPING', subjectKey: categoryId, value }] },
    principalId,
  );
});

export const setOfferOverride = Effect.fn('TargetOperations.setOfferOverride')(function* setOfferOverride(
  transaction: ScopedTransactionExecutor,
  collector: RefreshCollector,
  { expectedConfigurationVersion, override, selection, targetId }: typeof SetOfferOverridePayloadSchema.Type,
  principalId: string,
) {
  const target = yield* lockTarget(transaction, targetId);
  const output = yield* feedOutputOf(target);
  yield* requireConfigurationVersion(target, expectedConfigurationVersion);
  if (Option.isSome(override)) {
    if (!isWellFormedRecipientCategory(output, override.value.recipientCategory)) {
      return yield* refused();
    }
    yield* requireKnownSelection(selection, target);
  }
  const value = override.pipe(
    Option.map(({ recipientCategory }) => ({ recipientCategory })),
    Option.getOrNull,
  );
  return yield* changeConfiguration(
    transaction,
    collector,
    target,
    { entries: [offerEntry('OFFER_OVERRIDE', selection, value)] },
    principalId,
  );
});

export const changeExclusion = Effect.fn('TargetOperations.changeExclusion')(function* changeExclusion(
  transaction: ScopedTransactionExecutor,
  collector: RefreshCollector,
  { excluded, expectedConfigurationVersion, selection, targetId }: typeof ChangeExclusionPayloadSchema.Type,
  principalId: string,
) {
  const target = yield* lockTarget(transaction, targetId);
  yield* feedOutputOf(target);
  yield* requireConfigurationVersion(target, expectedConfigurationVersion);
  return yield* changeConfiguration(
    transaction,
    collector,
    target,
    {
      entries: [
        { kind: 'EXCLUSION', subjectKey: selectionPartOfKey(offerIdentityKey(selection)), value: excluded ? {} : null },
      ],
    },
    principalId,
  );
});

export const updateConfiguration = Effect.fn('TargetOperations.updateConfiguration')(function* updateConfiguration(
  transaction: ScopedTransactionExecutor,
  collector: RefreshCollector,
  request: typeof UpdateConfigurationPayloadSchema.Type,
  principalId: string,
) {
  const { deselectConfigurations = [], selectConfigurations = [] } = request;
  const target = yield* lockTarget(transaction, request.targetId);
  yield* requireConfigurationVersion(target, request.expectedConfigurationVersion);
  const named = [...selectConfigurations, ...deselectConfigurations];
  if (named.length > 0 || request.categoryList !== undefined) {
    yield* feedOutputOf(target);
  }
  // A selection names one complete Product Configuration once: without a revision, or twice, it says nothing exact.
  if (
    selectConfigurations.some((selection) => selection.configurationRevisionId === undefined) ||
    new Set(named.map(offerIdentityKey)).size !== named.length
  ) {
    return yield* refused();
  }
  yield* Effect.forEach(selectConfigurations, (selection) => requireKnownSelection(selection, target), {
    concurrency: 1,
    discard: true,
  });
  const claimed = yield* Match.value(request.registration).pipe(
    Match.when(undefined, () => Effect.succeed(false)),
    Match.orElse((registration) =>
      feedOutputOf(target).pipe(
        Effect.flatMap((output) => claimForTarget(transaction, { id: target.id, output }, registration)),
      ),
    ),
  );
  return yield* changeConfiguration(
    transaction,
    collector,
    target,
    {
      displayName: request.displayName === undefined ? undefined : Option.getOrNull(request.displayName),
      entries: [
        ...categoryListEntry(request.categoryList),
        ...selectConfigurations.map((selection) => offerEntry('PRODUCT_CONFIGURATION_SELECTION', selection, {})),
        ...deselectConfigurations.map((selection) => offerEntry('PRODUCT_CONFIGURATION_SELECTION', selection, null)),
      ],
      otherwiseChanged: claimed,
    },
    principalId,
  );
});
