import { CatalogPublicationSelectionSchema } from '@app/catalog-selection-contracts/catalog-publication-source';
import type {
  CatalogPublicationSelection,
  CatalogPublicationSourceRequest,
  CatalogPublicationSourceResponse,
} from '@app/catalog-selection-contracts/catalog-publication-source';
import { Data, DateTime, Effect, Option, Schema, Struct } from 'effect';

import { OfferSelectionSchema, itemIdentityKey } from '../../domain/items.ts';
import type { OfferSelection } from '../../domain/items.ts';
import type { OwnerEvidence, Unverifiable } from '../../ports/outcomes.ts';
import { catalogQuantityMemo } from '../read-memos.ts';

/*
 * The one governed Catalog Read as this translation asks it (#1722). The composition supplies it for the caller of the
 * delivery or Action at hand; a call that was not admitted or did not reach the Catalog proves nothing about a product.
 */

export class CatalogTenantMismatch extends Data.TaggedError('CatalogTenantMismatch') {
  readonly failure = this._tag;
  readonly reason = 'OWNER_CONFLICT';
}

export interface CatalogSourceAskFailed {
  readonly failure: string;
  readonly reason: 'NOT_ADMITTED' | 'OWNER_UNAVAILABLE' | 'OWNER_CONFLICT';
}

export type CatalogSourceAsk = (
  request: CatalogPublicationSourceRequest,
) => Effect.Effect<CatalogPublicationSourceResponse, CatalogSourceAskFailed>;

export type CatalogAnswer<Kind extends CatalogPublicationSourceResponse['kind']> = Extract<
  CatalogPublicationSourceResponse,
  { readonly kind: Kind }
>;

/** How often a single answer is asked again while the Catalog keeps changing under it. */
const RESTARTS = 2;

export const unverifiable = (reason: Unverifiable['reason'], detail: string): Unverifiable => ({
  _tag: 'Unverifiable',
  detail: detail.slice(0, 500),
  reason,
});

/** What an answer that is none of the expected ones says: nothing about the fact. */
export const unanswered = ({ kind }: CatalogPublicationSourceResponse): Unverifiable =>
  kind === 'indeterminate' || kind === 'restart'
    ? unverifiable('INDETERMINATE', `The Catalog cannot tell now (${kind})`)
    : unverifiable('OWNER_CONFLICT', `The Catalog gave an answer that was not asked for (${kind})`);

/** Asks the Catalog; a failed call is already the outcome. */
export const askCatalog = (ask: CatalogSourceAsk, request: CatalogPublicationSourceRequest) =>
  ask(request).pipe(
    Effect.tapError(({ failure }) =>
      Effect.logWarning('The Catalog could not be asked').pipe(Effect.annotateLogs({ failure, kind: request.kind })),
    ),
    Effect.mapError(({ reason }) => unverifiable(reason, `The Catalog did not answer ${request.kind}`)),
  );

/** A single answer the Catalog could not give over one state is asked again. */
export const askCatalogStably = (ask: CatalogSourceAsk, request: CatalogPublicationSourceRequest) =>
  askCatalog(ask, request).pipe(Effect.repeat({ times: RESTARTS, until: (answer) => answer.kind !== 'restart' }));

export const catalogEvidence = ({
  basis,
  observedAt,
  validUntil,
}: Pick<CatalogAnswer<'changes'>, 'basis' | 'observedAt' | 'validUntil'>): OwnerEvidence => {
  const evidence = {
    contractVersion: '1',
    observedAt: DateTime.makeUnsafe(observedAt),
    owner: 'CATALOG' as const,
    reference: `commerce.catalog.api.catalog-publication-source:${basis.discoveryEpoch}.${basis.publicationEpoch}`,
  };
  return validUntil === undefined ? evidence : { ...evidence, validUntil: DateTime.makeUnsafe(validUntil) };
};

/** The Catalog's confirmed statement that there is no such usable thing. */
export const absent = <Reason extends 'NOT_FOUND' | 'NOT_SELLABLE'>(
  answer: Parameters<typeof catalogEvidence>[0],
  reason: Reason,
) => ({ _tag: 'Absent' as const, evidence: catalogEvidence(answer), reason });

/** The Catalog names a Selection by its identifiers; quantity and validating revision are no part of the question. */
export const catalogSelectionOf = (selection: OfferSelection): CatalogPublicationSelection =>
  Struct.omit(selection, ['configurationRevisionId', 'quantity']);

const decodeSelection = Schema.decodeUnknownOption(OfferSelectionSchema);
/** What the Catalog is asked about a Selection, as the key of the answer. */
const encodeSelectionKey = Schema.encodeEffect(Schema.fromJsonString(CatalogPublicationSelectionSchema));

/** The Catalog's answer names exactly the asked Selection; the quantity is what is being asked and no part of it. */
const namesAsked = (stated: OfferSelection, asked: OfferSelection): boolean =>
  itemIdentityKey({ _tag: 'OfferItem', selection: { ...stated, quantity: asked.quantity } }) ===
  itemIdentityKey({ _tag: 'OfferItem', selection: asked });

/**
 * The Catalog's Unit facts of exactly one offer, for the owners that state their facts in that Unit. Any other answer is
 * already the outcome, as a failure of this effect.
 */
export const askOfferQuantity = Effect.fn('Catalog.askOfferQuantity')(function* askQuantity(
  ask: CatalogSourceAsk,
  selection: OfferSelection,
) {
  const asked = catalogSelectionOf(selection);
  // The minimum and the price of one offer both ask for its Unit facts, with the same question; the Catalog is asked once.
  const catalog = yield* catalogQuantityMemo.run(
    // The selection was decoded by the owner's own schema, so its encoding cannot fail.
    yield* encodeSelectionKey(asked).pipe(Effect.orDie),
    askCatalogStably(ask, { kind: 'quantity', selection: asked }),
    (answer) =>
      answer.kind === 'quantified' || answer.kind === 'not_found' || answer.kind === 'not_sellable'
        ? Option.some(
            answer.validUntil === undefined
              ? undefined
              : DateTime.toEpochMillis(DateTime.makeUnsafe(answer.validUntil)),
          )
        : Option.none(),
  );
  if (catalog.kind === 'not_found') {
    return yield* Effect.fail(absent(catalog, 'NOT_FOUND'));
  }
  if (catalog.kind === 'not_sellable') {
    return yield* Effect.fail(absent(catalog, 'NOT_SELLABLE'));
  }
  if (catalog.kind !== 'quantified') {
    return yield* Effect.fail(unanswered(catalog));
  }
  const stated = decodeSelection(catalog.selection);
  if (Option.isNone(stated) || !namesAsked(stated.value, selection)) {
    return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'The Catalog answered for another selection than asked'));
  }
  if (stated.value.quantity.unit !== selection.quantity.unit) {
    return yield* Effect.fail(absent(catalog, 'NOT_SELLABLE'));
  }
  return catalog;
});

/** The pack an offer's Unit facts are of; none where the Catalog states no content of it. */
export const packOfferedBy = ({ exactSelectionMeaning, quantityBasis }: CatalogAnswer<'quantified'>) =>
  Option.fromUndefinedOr(exactSelectionMeaning?.packageContent).pipe(
    Option.filter(({ packageDefinitionId }) => packageDefinitionId === quantityBasis.packageDefinitionId),
  );
