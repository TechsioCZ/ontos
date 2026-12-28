import { Data, DateTime, Effect, Equal, Match, Option, Order, Predicate, Result, Stream } from 'effect';
import type { Context } from 'effect';

import { sellingScopeOf } from '../domain/context.ts';
import type { FeedContext } from '../domain/context.ts';
import { canonicalKey, ItemIdentityKeySchema, OfferExternalIdSchema } from '../domain/identifiers.ts';
import { configuredSelectionOfKey, offerVariantKey, selectionPartOfKey, variantPartOfKey } from '../domain/items.ts';
import type { OfferSelection } from '../domain/items.ts';
import { offerKeyNamespace, registrationScopeKey, validateRegistration } from '../domain/registration.ts';
import type { FieldNote } from '../offers/descriptive.ts';
import type { OfferExclusion } from '../offers/exclusion.ts';
import {
  findExternalIdCollisions,
  identityOf,
  OfferIdentityKeySchema,
  offerIdentityKey,
} from '../offers/external-id.ts';
import type { HeldOfferKey, OfferIdentity, OfferKeyCollision } from '../offers/external-id.ts';
import type { OfferWithheld } from '../offers/offer-withheld.ts';
import { readOffer } from '../offers/offer.ts';
import type { OfferAdmission } from '../offers/offer.ts';
import { OutputStopped } from '../offers/output-stopped.ts';
import { earliestBound } from '../offers/projection.ts';
import { CatalogOffersPort } from '../ports/catalog-offers.ts';
import { DisclosurePrefetch } from '../ports/disclosure.ts';
import { notBuiltDetail, reportKey } from '../ports/output-builder.ts';
import type { BuildOutcome, BuildRequest, BuiltOutcome, NotBuilt, OutputBuilder } from '../ports/output-builder.ts';
import type { OpaqueCursor, OwnerEvidence } from '../ports/outcomes.ts';
import { readOfferCategories } from './categories.ts';
import { FeedStatePort, requireRepresentableRegistration } from './configuration.ts';
import type { FeedConfiguration } from './configuration.ts';
import type { RecipientFormat } from './format.ts';
import { googleFormat } from './google.ts';
import { heurekaFormat } from './heureka.ts';
import { buildReportOfFeed, itemFindingsOfFeed } from './report.ts';
import type { FeedBuildReport, UnmatchedRule, WithheldOffer } from './report.ts';
import { RECEIVER_CLAIM, RECEIVER_SEMANTICS, reconcileOffers } from './update-removal.ts';
import { serializeDocument } from './xml.ts';
import type { XmlElement } from './xml.ts';
import { zboziFormat } from './zbozi.ts';

/*
 * The feed builder (#1729 to #1733): one complete XML document for one feed target, or the reason there is none. It
 * implements the `OutputBuilders` interface for feed contexts and is the only place the owner reads, the Tenant's
 * configuration and the recipient mapper meet. It never writes a row, never publishes and never chooses a fallback:
 *   - the owner's inventory has to be stated complete, otherwise nothing is built, because a full file without an offer is
 *     a removal at the recipient and a partial file must not pass as a complete one;
 *   - one unverifiable mandatory fact, a refused context or an id collision stops the whole output; a confirmed absence, a
 *     format refusal or Catalog entries of one offer that disagree only withhold that one offer, with its reason; offers
 *     sharing an address, or a name the recipient needs unique, are each withheld with theirs;
 *   - a file without any item is not built, because no recipient documents what it does;
 *   - a limit of the recipient is reported as `ARTIFACT_LIMIT_EXCEEDED`, never met by dropping offers.
 * The change signals are not an input: a signal only says to read again, and a build always reads the owners.
 */

const FORMATS = {
  GOOGLE_MERCHANT: googleFormat,
  HEUREKA: heurekaFormat,
  ZBOZI: zboziFormat,
} satisfies Record<FeedContext['output'], RecipientFormat>;

export const formatOf = (output: FeedContext['output']): RecipientFormat => FORMATS[output];

/** Guards against an owner that never ends a traversal. They stop the build; they never cut an inventory short. */
const MAX_SELECTIONS = 1_000_000;
const MAX_PAGES = 100_000;
/** How often the Catalog traversal is begun again when a change overtakes it between pages. */
const TRAVERSAL_RESTARTS = 2;
const OFFER_CONCURRENCY = 8;

/** A build that produced a document, with what the operator is told about it. A build that did not fails `OutputStopped`. */
export interface BuiltFeed {
  readonly outcome: BuiltOutcome;
  readonly report: FeedBuildReport;
}

/** One page of the Catalog traversal, as the build keeps it. */
interface InventoryPage {
  readonly complete: Option.Option<OwnerEvidence>;
  readonly evidence: readonly OwnerEvidence[];
  /** The keys of the Variants whose records do not establish them as sellable. */
  readonly notEstablished: readonly string[];
  readonly selections: readonly OfferSelection[];
}

interface PagingState {
  readonly cursor: Option.Option<OpaqueCursor>;
  readonly pages: number;
}

type PageStep = readonly [readonly InventoryPage[], Option.Option<PagingState>];

/** The pages read so far no longer continue: the Catalog changed under the traversal. */
class TraversalExpired extends Data.TaggedError('TraversalExpired') {}

const traversalStopped = (reason: string) =>
  new OutputStopped({
    cause: `the Catalog traversal stopped (${reason})`,
    reason: 'ELIGIBLE_SET_NOT_ESTABLISHED',
  });

const variantKeysOf = (
  variants: readonly { readonly productId: string; readonly variantId: string }[] = [],
): readonly string[] => variants.map(({ productId, variantId }) => offerVariantKey(productId, variantId));

/** Reads every page of the sellable Selections. Only a final page that states completeness makes the set complete. */
const enumerateSelections = Effect.fn('Feeds.enumerateSelections')(function* enumerate(context: FeedContext) {
  const catalog = yield* CatalogOffersPort;
  const scope = sellingScopeOf(context);
  const readPage = (state: PagingState): Effect.Effect<PageStep, OutputStopped | TraversalExpired> =>
    catalog.sellableSelections(scope, context.language, Option.getOrUndefined(state.cursor)).pipe(
      Effect.flatMap((page) =>
        Match.value(page).pipe(
          Match.tag('MorePages', (more) =>
            state.pages >= MAX_PAGES
              ? Effect.fail(
                  new OutputStopped({
                    cause: 'the Catalog traversal did not end',
                    reason: 'ELIGIBLE_SET_NOT_ESTABLISHED',
                  }),
                )
              : Effect.succeed<PageStep>([
                  [
                    {
                      complete: Option.none(),
                      evidence: [more.evidence],
                      notEstablished: variantKeysOf(more.notEstablished),
                      selections: more.items,
                    },
                  ],
                  Option.some({ cursor: Option.some(more.next), pages: state.pages + 1 }),
                ]),
          ),
          Match.tag('FinalPage', (final) =>
            Predicate.isTagged(final.completeness, 'SetComplete')
              ? Effect.succeed<PageStep>([
                  [
                    {
                      complete: Option.some(final.completeness.evidence),
                      evidence: [final.evidence, final.completeness.evidence],
                      notEstablished: variantKeysOf(final.notEstablished),
                      selections: final.items,
                    },
                  ],
                  Option.none(),
                ])
              : Effect.fail(
                  new OutputStopped({
                    cause: 'the Catalog does not state its sellable set complete',
                    reason: 'ELIGIBLE_SET_NOT_ESTABLISHED',
                  }),
                ),
          ),
          Match.tag('IncompleteTraversal', ({ reason }) =>
            Effect.fail(reason === 'CURSOR_EXPIRED' ? new TraversalExpired() : traversalStopped(reason)),
          ),
          Match.tag('Unverifiable', ({ reason }) =>
            Effect.fail(
              new OutputStopped({
                cause: `the sellable set is unverifiable (${reason})`,
                reason: 'MANDATORY_FACT_UNVERIFIABLE',
              }),
            ),
          ),
          Match.tag('OwnerRefused', ({ reason }) =>
            Effect.fail(
              new OutputStopped({
                cause: `the Catalog refused the context (${reason})`,
                reason: 'OWNER_REFUSED_CONTEXT',
              }),
            ),
          ),
          Match.exhaustive,
        ),
      ),
    );
  // Any Catalog write expires the cursor, so the traversal is begun again a few times before the build gives up.
  const pages = yield* Stream.runCollect(
    Stream.paginate<PagingState, InventoryPage, OutputStopped | TraversalExpired>(
      { cursor: Option.none(), pages: 0 },
      readPage,
    ),
  ).pipe(
    Effect.retry({ times: TRAVERSAL_RESTARTS, while: (failure) => Predicate.isTagged(failure, 'TraversalExpired') }),
    Effect.catchTag('TraversalExpired', () => Effect.fail(traversalStopped('CURSOR_EXPIRED'))),
  );
  const selections = pages.flatMap((page) => page.selections);
  if (selections.length > MAX_SELECTIONS) {
    return yield* new OutputStopped({
      cause: 'the Catalog lists more Selections than one feed can be built out of',
      reason: 'ARTIFACT_LIMIT_EXCEEDED',
    });
  }
  const complete = pages.at(-1)?.complete ?? Option.none();
  if (Option.isNone(complete)) {
    return yield* new OutputStopped({
      cause: 'the Catalog traversal ended without its completeness statement',
      reason: 'ELIGIBLE_SET_NOT_ESTABLISHED',
    });
  }
  return {
    complete: complete.value,
    evidence: pages.flatMap((page) => page.evidence),
    notEstablished: new Set(pages.flatMap((page) => page.notEstablished)),
    selections,
  };
});

interface Listed {
  readonly element: XmlElement;
  readonly evidence: readonly OwnerEvidence[];
  readonly identity: OfferIdentity;
  readonly name: string;
  readonly notes: readonly FieldNote[];
  readonly url: string;
}

/** A withheld offer, the public addresses it is known to have and, where one cannot be learned, why. */
interface KeptOut extends WithheldOffer {
  readonly addresses: readonly string[];
  readonly addressStop: OutputStopped | undefined;
}

/** An offer the target lists, or the confirmed reason it does not. Neither is an outage. */
type Evaluation = Result.Result<Listed, KeptOut>;

const withheldBy = (
  identity: OfferIdentity,
  exclusion: OfferExclusion,
  evidence: readonly OwnerEvidence[],
  addresses: readonly string[],
  addressStop?: OutputStopped,
): Evaluation => Result.fail({ addresses, addressStop, evidence, exclusion, identity });

/**
 * The Tenant's rules for one target, asked with the identity key of the offer that is actually exported: the Selection at
 * its smallest permitted Quantity. Exclusions, selected configurations and category exceptions all name that one key.
 */
const admission =
  (configuration: FeedConfiguration): OfferAdmission =>
  (identityKey, selection) => {
    if (configuration.excluded.has(selectionPartOfKey(identityKey))) {
      return { _tag: 'TenantExcluded' };
    }
    // Only a complete configuration the Tenant selected explicitly is exported; none is ever enumerated.
    return selection.configurationRevisionId !== undefined && !configuration.selectedConfigurations.has(identityKey)
      ? { _tag: 'ExplicitConfigurationNotSelected' }
      : undefined;
  };

/**
 * How the Tenant's rules take a held offer off, asked of its identity key alone: by exclusion, or because its
 * configuration is no longer among the selected ones at any Quantity.
 */
const tenantRemovalOf = (configuration: FeedConfiguration) => {
  const selected = new Set([...configuration.selectedConfigurations].map(selectionPartOfKey));
  return (key: string) => {
    if (configuration.excluded.has(selectionPartOfKey(key))) {
      return { _tag: 'TenantExcluded' } as const;
    }
    return Option.isSome(configuredSelectionOfKey(key)) && !selected.has(selectionPartOfKey(key))
      ? ({ _tag: 'ExplicitConfigurationNotSelected' } as const)
      : undefined;
  };
};

/**
 * The Tenant's rules that name no offer of this build: an exclusion whose Selection is neither listed nor withheld, and a
 * selected configuration or an offer override keyed to such an offer, for instance because the smallest permitted Quantity
 * changed and the offer now has another identity. Such a rule applies to nothing, and the operator is told instead of
 * finding out by a published offer.
 */
const unmatchedRulesOf = (configuration: FeedConfiguration, judged: ReadonlySet<string>): readonly UnmatchedRule[] => {
  const judgedSelections = new Set([...judged].map(selectionPartOfKey));
  const unmatched = (kind: string, keys: Iterable<string>, matched: ReadonlySet<string>) =>
    [...keys]
      .filter((key) => !matched.has(key))
      .toSorted(Order.String)
      .map((key): UnmatchedRule => ({
        detail: judgedSelections.has(selectionPartOfKey(key))
          ? 'the Selection is offered at another Quantity now; the rule names the old one and no longer applies'
          : 'no offer of this build has this key',
        key,
        kind,
      }));
  return [
    ...unmatched('EXCLUSION', configuration.excluded, judgedSelections),
    ...unmatched('PRODUCT_CONFIGURATION_SELECTION', configuration.selectedConfigurations, judged),
    ...unmatched('OFFER_OVERRIDE', configuration.categoryOverrides.keys(), judged),
  ];
};

/** What the Catalog says of one named Selection: confirmed under its definition revision, or withheld as absent. */
const confirmNamed = Effect.fnUntraced(function* confirmOne(
  language: FeedContext['language'],
  { key, selection }: { readonly key: string; readonly selection: OfferSelection },
) {
  const catalog = yield* CatalogOffersPort;
  const outcome = yield* catalog.describeSelection(selection, language);
  return yield* Match.value(outcome).pipe(
    Match.tag('Usable', ({ evidence, value }) =>
      Effect.succeed({ confirmed: [{ evidence, selection: value.selection }], withheld: [] }),
    ),
    Match.tag('Absent', ({ evidence, reason: ownerReason }) =>
      identityOf(selection).pipe(
        Effect.map((identity) => {
          const exclusion = { _tag: 'OwnerAbsent', fact: 'DESCRIPTION', ownerReason } as const;
          const judged: Judged = { entry: selection, evaluation: withheldBy(identity, exclusion, [evidence], []) };
          return { confirmed: [], withheld: [judged] };
        }),
      ),
    ),
    Match.tag('Unverifiable', ({ reason }) =>
      Effect.fail(
        new OutputStopped({
          cause: `the selected configuration ${key} is unverifiable (${reason})`,
          reason: 'MANDATORY_FACT_UNVERIFIABLE',
        }),
      ),
    ),
    Match.tag('OwnerRefused', ({ reason }) =>
      Effect.fail(
        new OutputStopped({ cause: `the Catalog refused the context (${reason})`, reason: 'OWNER_REFUSED_CONTEXT' }),
      ),
    ),
    Match.exhaustive,
  );
});

/**
 * The configured Selections the Tenant named that the Catalog did not list (#1729): a configuration is never enumerated.
 * The Catalog confirms each one and states the definition revision it validates it under. One it confirms absent is
 * withheld, under the key the Tenant named, with the Catalog's reason; one it cannot judge stops the output.
 */
const namedConfigurations = Effect.fn('Feeds.namedConfigurations')(function* confirmAll(
  context: FeedContext,
  configuration: FeedConfiguration,
  listed: readonly OfferSelection[],
) {
  const covered = new Set(listed.map((selection) => selectionPartOfKey(offerIdentityKey(selection))));
  const named = new Map(
    [...configuration.selectedConfigurations].toSorted(Order.String).flatMap((key) => {
      const part = selectionPartOfKey(key);
      const asked = covered.has(part) ? Option.none() : configuredSelectionOfKey(key);
      return Option.toArray(asked.pipe(Option.map((selection) => [part, { key, selection }] as const)));
    }),
  );
  const answers = yield* Effect.forEach([...named.values()], (asked) => confirmNamed(context.language, asked), {
    concurrency: OFFER_CONCURRENCY,
  });
  return {
    confirmed: answers.flatMap(({ confirmed }) => confirmed),
    withheld: answers.flatMap(({ withheld }): readonly Judged[] => withheld),
  };
});

/** One Selection of the Catalog, from the Tenant's rules to the recipient's item. */
const evaluate = Effect.fn('Feeds.evaluate')(
  function* evaluateOffer(
    context: FeedContext,
    format: RecipientFormat,
    configuration: FeedConfiguration,
    enumerated: OfferSelection,
  ) {
    const offer = yield* readOffer(context, enumerated, format.needs, admission(configuration), (selection) =>
      configuration.excluded.has(selectionPartOfKey(offerIdentityKey(selection))),
    );
    const categories = yield* readOfferCategories(
      { scope: sellingScopeOf(context), selection: offer.identity.selection },
      offer.identity.identityKey,
      context.output,
      configuration,
    );
    const evidence = [...offer.evidence, ...categories.evidence];
    return Result.match(format.mapOffer(offer, categories.categories), {
      onFailure: ({ detail, reason }): Evaluation =>
        withheldBy(offer.identity, { _tag: 'FormatRefused', detail, reason }, evidence, [offer.address.url]),
      onSuccess: (mapped): Evaluation =>
        Result.succeed({
          element: mapped.element,
          evidence,
          identity: offer.identity,
          name: offer.descriptive.name,
          notes: [...offer.notes, ...categories.notes, ...mapped.notes],
          url: offer.address.url,
        }),
    });
  },
  (effect) =>
    effect.pipe(
      Effect.catchTag('OfferWithheld', (withheld: OfferWithheld) =>
        Effect.succeed<Evaluation>(
          withheldBy(
            withheld.identity,
            withheld.exclusion,
            withheld.evidence,
            withheld.address === undefined ? [] : [withheld.address],
            withheld.addressStop,
          ),
        ),
      ),
    ),
);

/** Whether a document of `count` items is more than the recipient takes from one source. Reported, never cut to fit. */
export const exceedsItemLimit = (format: RecipientFormat, count: number): boolean =>
  format.maxItems !== undefined && count > format.maxItems;

const uniqueEvidence = (evidence: readonly OwnerEvidence[]): readonly OwnerEvidence[] => [
  ...new Map(
    evidence.map((item) => [
      canonicalKey(
        item.owner,
        item.reference,
        item.contractVersion,
        DateTime.formatIso(item.observedAt),
        item.validUntil === undefined ? '' : DateTime.formatIso(item.validUntil),
      ),
      item,
    ]),
  ).values(),
];

const addressesOf = (evaluation: Evaluation): readonly string[] =>
  Result.match(evaluation, { onFailure: ({ addresses }) => addresses, onSuccess: ({ url }) => [url] });

/** What a recipient would get of one entry, or why it gets nothing. Evidence and diagnostics are no exported fact. */
const exportedFactsOf = (evaluation: Evaluation) =>
  Result.match(evaluation, {
    onFailure: ({ exclusion, identity }): readonly unknown[] => [identity.identityKey, exclusion],
    onSuccess: ({ element, identity, url }): readonly unknown[] => [identity.identityKey, element, url],
  });

/**
 * One offer the Catalog lists under several definition revisions (#1729). Entries that export the same facts are that
 * one offer; entries that do not are withheld, because neither can be preferred. Every address and every evidence of
 * the entries stays with the result.
 */
const mergeRevisions = (entries: readonly Evaluation[]): readonly Evaluation[] => {
  const [first, ...others] = entries;
  if (first === undefined || others.length === 0) {
    return entries;
  }
  const outcomes = entries.map(Result.merge);
  const evidence = outcomes.flatMap((outcome) => outcome.evidence);
  const addresses = [...new Set(entries.flatMap(addressesOf))];
  const addressStop = entries.filter(Result.isFailure).find(({ failure }) => failure.addressStop)?.failure.addressStop;
  const facts = exportedFactsOf(first);
  if (others.every((other) => other.pipe(exportedFactsOf, Equal.equals(facts)))) {
    return [
      Result.match(first, {
        onFailure: ({ exclusion, identity }) => withheldBy(identity, exclusion, evidence, addresses, addressStop),
        onSuccess: (listed): Evaluation => Result.succeed({ ...listed, evidence }),
      }),
    ];
  }
  // Entries whose smallest Quantity differs have different keys; each key is reported as withheld, once.
  const identities = new Map(outcomes.map(({ identity }) => [identity.identityKey, identity]));
  return [...identities.values()].map((identity) =>
    withheldBy(identity, { _tag: 'CatalogEntriesDisagree' }, evidence, addresses, addressStop),
  );
};

/** An entry of the Catalog inventory and what became of it. */
interface Judged {
  readonly entry: OfferSelection;
  readonly evaluation: Evaluation;
}

/**
 * Entries that differ only in the definition revision are one offer (the identity holds the configuration's meaning and
 * not that revision). The very same entry listed twice is left as it is, for `assemble` to stop on.
 */
const mergeDefinitionRevisions = (judged: readonly Judged[]): readonly Evaluation[] =>
  [...Map.groupBy(judged, ({ entry }) => offerIdentityKey(entry)).values()].flatMap((entries) => {
    const evaluations = entries.map(({ evaluation }) => evaluation);
    const revisions = new Set(entries.map(({ entry }) => entry.configurationRevisionId));
    return revisions.size === entries.length ? mergeRevisions(evaluations) : evaluations;
  });

const repeated = (values: readonly string[]): ReadonlySet<string> => {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const value of values) {
    (seen.has(value) ? twice : seen).add(value);
  }
  return twice;
};

/** Withholds the listed offers a rule over the whole file refuses; an offer already kept out stays as it is. */
const withholdListed = (
  evaluations: readonly Evaluation[],
  refused: (listed: Listed) => boolean,
  exclusion: OfferExclusion,
): readonly Evaluation[] =>
  evaluations.map((evaluation) =>
    Result.isSuccess(evaluation) && refused(evaluation.success)
      ? withheldBy(evaluation.success.identity, exclusion, evaluation.success.evidence, [evaluation.success.url])
      : evaluation,
  );

/**
 * Withholds every offer whose public address another offer of the Catalog has too (#1731): a link has to identify
 * exactly the offer beside it, and a recipient pairs one offer with one address. An offer that is itself kept out (by a
 * format rule, by the Tenant) counts as well, because its purchase is still behind that address. D27 invents no
 * parameter to tell them apart.
 */
const withholdSharedAddresses = (evaluations: readonly Evaluation[]): readonly Evaluation[] => {
  const shared = repeated(evaluations.flatMap(addressesOf));
  return withholdListed(evaluations, ({ url }) => shared.has(url), {
    _tag: 'FormatRefused',
    detail: 'another offer of the Catalog has the same address, so the link does not identify this offer',
    reason: 'FIELD_INVALID',
  });
};

/**
 * For a recipient that advertises none of the offers sharing a name (`uniqueNames`), withholds each of them, so the
 * operator is told instead of the recipient dropping them unseen. Only the offers the file would list are compared: the
 * duplicate is one inside the file, so an offer kept out for another reason (also a shared address) makes no name
 * ambiguous, and excluding one of two lets the other be listed. Names are compared as they are written.
 */
const withholdSharedNames = (evaluations: readonly Evaluation[], format: RecipientFormat): readonly Evaluation[] => {
  if (format.uniqueNames !== true) {
    return evaluations;
  }
  const shared = repeated(
    evaluations.flatMap((evaluation) => (Result.isSuccess(evaluation) ? [evaluation.success.name] : [])),
  );
  return withholdListed(evaluations, ({ name }) => shared.has(name), {
    _tag: 'FormatRefused',
    detail: 'another offer of this file has the same name; the recipient advertises none of the offers sharing one',
    reason: 'NAME_SHARED',
  });
};

/**
 * The stop for a kept-out offer whose address cannot be learned while an offer that may have the same address is listed
 * (#1731). Only offers of one Product can: a Product has one canonical address per application and language and a
 * Variant link lies within it (ADR-0038 Q5/A). It is an outage and never an omission, so no sibling is withheld for it.
 */
const unknownAddressStop = (evaluations: readonly Evaluation[]): OutputStopped | undefined => {
  const listedProducts = new Set(
    evaluations.flatMap((evaluation) =>
      Result.isSuccess(evaluation) ? [evaluation.success.identity.selection.productId] : [],
    ),
  );
  return evaluations
    .filter(Result.isFailure)
    .find(
      ({ failure }) => failure.addressStop !== undefined && listedProducts.has(failure.identity.selection.productId),
    )?.failure.addressStop;
};

/** The offers the target lists and the offers it withholds, each in the order the Catalog gave them. */
const partition = (evaluations: readonly Evaluation[]) => {
  const listed: Listed[] = [];
  const withheld: WithheldOffer[] = [];
  for (const evaluation of evaluations) {
    if (Result.isSuccess(evaluation)) {
      listed.push(evaluation.success);
    } else {
      withheld.push(evaluation.failure);
    }
  }
  return { listed, withheld };
};

const stopBuild = (
  reason: OutputStopped['reason'],
  cause: string,
  extra: Pick<OutputStopped, 'code' | 'evidence' | 'items' | 'report'> = {},
) => new OutputStopped({ cause, reason, ...extra });

/** How many colliding offers the stop's text names; the report holds more, bounded. */
const NAMED_COLLISIONS = 3;

/** The text of a collision stop: how many ids are taken and, for the first few, which offer and how. It names no other target. */
const collisionCause = (collisions: readonly OfferKeyCollision[]): string => {
  const named = collisions.slice(0, NAMED_COLLISIONS).map(({ identityKey, kind }) => `${identityKey} (${kind})`);
  return `RECIPIENT_KEY_COLLISION: ${String(collisions.length)} offer id(s) are already taken in the recipient namespace: ${named.join('; ')}`;
};

interface AssemblyFacts {
  readonly complete: OwnerEvidence;
  readonly configuration: FeedConfiguration;
  readonly context: FeedContext;
  readonly format: RecipientFormat;
  /** Every key held in the recipient namespace of the registration, by any target of the Tenant. */
  readonly held: readonly HeldOfferKey[];
  /** The keys this target holds in another namespace: its registration changed since the last document. */
  readonly heldElsewhere: readonly HeldOfferKey[];
  readonly inventoryEvidence: readonly OwnerEvidence[];
  /** The keys of the Variants the Catalog's records do not establish as sellable. */
  readonly notEstablished: ReadonlySet<string>;
  /** The Selections the Catalog lists or confirms; a named one it confirms absent is none of them. */
  readonly offered: number;
  readonly targetId: string;
}

const assemble = Effect.fn('Feeds.assemble')(function* assembleDocument(
  evaluations: readonly Evaluation[],
  facts: AssemblyFacts,
) {
  const { complete, configuration, context, format, held, heldElsewhere, inventoryEvidence, notEstablished } = facts;
  const { offered, targetId } = facts;
  const { listed, withheld } = partition(evaluations);
  const identities = [...listed.map((item) => item.identity), ...withheld.map((item) => item.identity)];
  const judgedKeys = new Set<string>(identities.map(({ identityKey }) => identityKey));
  if (judgedKeys.size !== identities.length) {
    return yield* stopBuild('MANDATORY_FACT_UNVERIFIABLE', 'DUPLICATE_OFFER: the Catalog lists one offer twice', {
      code: 'DUPLICATE_OFFER',
    });
  }
  // External ids are lower-case hexadecimal: the order is by code unit, which no locale can change.
  const ordered = listed.toSorted((left, right) => Order.String(left.identity.externalId, right.identity.externalId));
  const evidence = uniqueEvidence([
    ...inventoryEvidence,
    ...evaluations.flatMap((item) => (Result.isSuccess(item) ? item.success.evidence : item.failure.evidence)),
  ]);
  const withheldKeys = new Map<string, OfferExclusion>(
    withheld.map(({ exclusion, identity }) => [identity.identityKey, exclusion]),
  );
  // Rows of every namespace this target holds: a registration that changed since the last document moves the offers to
  // another source, which is no reason to call every offer new and none ended.
  const ownHeld = [...held.filter((row) => row.targetId === targetId), ...heldElsewhere];
  const unjudged = (key: string) => !judgedKeys.has(key) && notEstablished.has(variantPartOfKey(key));
  // The Tenant's exclusion and its deselection of a configuration end a held offer whatever the Catalog knows of its
  // Variant.
  const tenantRemoval = tenantRemovalOf(configuration);
  const excludedUnjudged = [...new Set(ownHeld.map(({ identityKey }) => identityKey))].flatMap((key) => {
    const exclusion = unjudged(key) ? tenantRemoval(key) : undefined;
    return exclusion === undefined ? [] : [{ exclusion, identity: { identityKey: OfferIdentityKeySchema.make(key) } }];
  });
  for (const { exclusion, identity } of excludedUnjudged) {
    withheldKeys.set(identity.identityKey, exclusion);
  }
  // An exclusion names no quantity, so it is also the cause when a held quantity of a judged Selection ends.
  for (const { identityKey } of ownHeld) {
    if (!judgedKeys.has(identityKey) && configuration.excluded.has(selectionPartOfKey(identityKey))) {
      withheldKeys.set(identityKey, { _tag: 'TenantExcluded' });
    }
  }
  const report: FeedBuildReport = {
    changes: reconcileOffers({
      // An offer of an unestablished Variant is neither ended nor retained: nothing is known of it.
      held: ownHeld.filter(({ identityKey }) => !unjudged(identityKey) || withheldKeys.has(identityKey)),
      listed: ordered.map(({ identity }) => identity),
      withheld: withheldKeys,
    }),
    collisions: [],
    excludedUnjudged,
    notes: ordered.flatMap(({ identity, notes }) =>
      notes.map(({ field, reason }) => ({ field, identityKey: identity.identityKey, reason })),
    ),
    notEstablished: [...notEstablished].toSorted(Order.String),
    receiver: RECEIVER_SEMANTICS[context.output],
    receiverClaim: RECEIVER_CLAIM,
    registrationChanged: heldElsewhere.length,
    registrationScopeKey: registrationScopeKey(context.output, configuration.registration),
    unmatchedRules: unmatchedRulesOf(
      configuration,
      new Set([...judgedKeys, ...excludedUnjudged.map(({ identity }) => identity.identityKey)]),
    ),
    withheld,
  };
  // A stop after the offers were judged tells the operator about the offers, so a limit or a collision is never opaque.
  const stopWith = (
    reason: OutputStopped['reason'],
    cause: string,
    code: NonNullable<OutputStopped['code']>,
    proof: readonly OwnerEvidence[] = [],
    stopReport: FeedBuildReport = report,
  ) =>
    stopBuild(reason, cause, {
      code,
      evidence: proof,
      items: { findings: itemFindingsOfFeed(stopReport), listed: [] },
      report: buildReportOfFeed(stopReport),
    });
  const [first] = ordered;
  if (first === undefined) {
    // An empty file is never issued, because what a recipient makes of it is undocumented. Only an inventory the Catalog
    // stated complete and empty is the fact "nothing is eligible", on which the lifecycle may end the published revision.
    // Offers that were listed and are all kept out of the file are not that fact: one systemic refusal (every offer lacks
    // a brand, every text is in another language) would otherwise withdraw a whole feed. The revision stays and the report
    // says why each offer is out.
    return yield* offered === 0
      ? stopWith(
          'NO_ELIGIBLE_ITEMS',
          'NO_ELIGIBLE_OFFER: an empty full document is never issued',
          'NO_ELIGIBLE_OFFER',
          uniqueEvidence([complete, ...evidence]),
        )
      : stopWith(
          'ALL_OFFERS_WITHHELD',
          `ALL_OFFERS_WITHHELD: all ${String(evaluations.length)} offers the Catalog lists are kept out of this file; none is listed`,
          'ALL_OFFERS_WITHHELD',
        );
  }
  if (exceedsItemLimit(format, ordered.length)) {
    return yield* stopWith(
      'ARTIFACT_LIMIT_EXCEEDED',
      `ITEM_LIMIT: ${String(ordered.length)} offers exceed the recipient's ${String(format.maxItems)} per source`,
      'ITEM_LIMIT',
    );
  }
  const collisions = findExternalIdCollisions(
    ordered.map((item) => item.identity),
    held,
    targetId,
  );
  if (collisions.length > 0) {
    return yield* stopWith('RECIPIENT_KEY_COLLISION', collisionCause(collisions), 'RECIPIENT_KEY_COLLISION', [], {
      ...report,
      collisions,
    });
  }
  const document = yield* serializeDocument(
    format.document(
      ordered.map(({ element }) => element),
      { channelLink: `${new URL(first.url).origin}/`, registration: configuration.registration },
    ),
  );
  // What a recipient gets of one offer, so a later build tells a changed offer from an unchanged one (#1739).
  const listedRecords = yield* Effect.forEach(
    ordered,
    ({ element, identity }) =>
      serializeDocument(element).pipe(
        Effect.map(({ sha256 }) => ({ digest: sha256, key: reportKey(identity.identityKey) })),
      ),
    { concurrency: OFFER_CONCURRENCY },
  );
  const validUntil = earliestBound(evidence);
  const built = {
    _tag: 'Built',
    artifacts: [
      {
        bytes: document.bytes,
        contentType: 'application/xml; charset=utf-8',
        kind: 'FEED',
        name: 'feed.xml',
        sha256: document.sha256,
      },
    ],
    completeness: { _tag: 'SetComplete', evidence: complete },
    evidence,
    itemCount: ordered.length,
    items: { findings: itemFindingsOfFeed(report), listed: listedRecords },
    listedAddresses: ordered.map(({ url }) => url),
    offerKeys: {
      namespace: offerKeyNamespace(context, configuration.registration),
      offers: ordered.map(({ identity: { externalId, identityKey } }) => ({
        externalId: OfferExternalIdSchema.make(externalId),
        identityKey: ItemIdentityKeySchema.make(identityKey),
      })),
    },
  } satisfies BuiltOutcome;
  return { outcome: validUntil === undefined ? built : { ...built, validUntil }, report } satisfies BuiltFeed;
});

/** Builds the feed document of one feed target from the owners' current answers. */
export const buildFeed = Effect.fn('Feeds.buildFeed')(
  function* build(request: BuildRequest) {
    const { context } = request;
    if (!Predicate.isTagged(context, 'FeedContext')) {
      return yield* stopBuild('CONTEXT_NOT_SERVED', 'NOT_A_FEED: this builder serves feed contexts only', {
        code: 'NOT_A_FEED',
      });
    }
    const format = formatOf(context.output);
    const state = yield* FeedStatePort;
    const configuration = yield* state.configuration(request.targetId, request.configurationVersion);
    yield* validateRegistration(context.output, configuration.registration);
    yield* requireRepresentableRegistration(configuration.registration);
    const refused = format.refuseContext(context);
    if (refused !== undefined) {
      return yield* stopBuild('CONTEXT_NOT_SERVED', `CONTEXT_NOT_SERVED: ${refused}`, { code: 'CONTEXT_NOT_SERVED' });
    }
    const inventory = yield* enumerateSelections(context);
    const named = yield* namedConfigurations(context, configuration, inventory.selections);
    const entries = [...inventory.selections, ...named.confirmed.map(({ selection }) => selection)];
    // The Products to be judged are asked about by the batch, so the judgement of each finds its answer already.
    yield* (yield* DisclosurePrefetch)(
      context,
      entries.map(({ productId }) => productId),
    );
    const judged = yield* Effect.forEach(
      entries,
      (entry) =>
        evaluate(context, format, configuration, entry).pipe(
          Effect.map((evaluation): Judged => ({ entry, evaluation })),
        ),
      { concurrency: OFFER_CONCURRENCY },
    );
    const evaluations = withholdSharedNames(
      withholdSharedAddresses(mergeDefinitionRevisions([...judged, ...named.withheld])),
      format,
    );
    const unknownAddress = unknownAddressStop(evaluations);
    if (unknownAddress !== undefined) {
      return yield* unknownAddress;
    }
    const namespace = offerKeyNamespace(context, configuration.registration);
    const [held, heldElsewhere] = yield* Effect.all(
      [state.heldOfferKeys(namespace), state.heldOfferKeysOutside(request.targetId, namespace)],
      { concurrency: 2 },
    );
    return yield* assemble(evaluations, {
      complete: inventory.complete,
      configuration,
      context,
      format,
      held,
      heldElsewhere,
      inventoryEvidence: [...inventory.evidence, ...named.confirmed.map(({ evidence }) => evidence)],
      notEstablished: inventory.notEstablished,
      offered: judged.length,
      targetId: request.targetId,
    });
  },
  (effect) =>
    effect.pipe(
      Effect.catchTags({
        FeedStateRefused: ({ cause, reason }) =>
          Effect.fail(stopBuild('MANDATORY_FACT_UNVERIFIABLE', `${cause}: ${reason}`, { code: 'FEED_STATE_REFUSED' })),
        RecipientRegistrationInvalid: ({ reason }) =>
          Effect.fail(
            stopBuild('MANDATORY_FACT_UNVERIFIABLE', `REGISTRATION_INVALID: ${reason}`, {
              code: 'REGISTRATION_INVALID',
            }),
          ),
      }),
    ),
);

export type FeedBuildRequirements = Effect.Services<ReturnType<typeof buildFeed>>;

/** The interface's answer for a stop: the reason the lifecycle decides on, the finer code and what the operator is told. */
export const notBuiltOf = ({ cause, code, evidence, items, reason, report }: OutputStopped): NotBuilt => {
  const notBuilt: NotBuilt = {
    _tag: 'NotBuilt',
    code: code ?? reason,
    detail: notBuiltDetail(cause),
    evidence: evidence ?? [],
    reason,
  };
  const reported = report === undefined ? notBuilt : { ...notBuilt, report };
  return items === undefined ? reported : { ...reported, items };
};

/** The builder for feed contexts, over the services the build needs. A sitemap context is answered as not its business. */
export const feedOutputBuilder = (services: Context.Context<FeedBuildRequirements>): OutputBuilder => ({
  build: (request: BuildRequest) =>
    buildFeed(request).pipe(
      Effect.map(({ outcome, report }): BuildOutcome => ({ ...outcome, report: buildReportOfFeed(report) })),
      Effect.catchTag('OutputStopped', (stopped) => stopped.pipe(notBuiltOf, Effect.succeed)),
      Effect.provideContext(services),
    ),
});
