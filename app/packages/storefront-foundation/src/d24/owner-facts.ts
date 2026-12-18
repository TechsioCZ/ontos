import type { ContentFactsQuery } from '../resolution/content-facts.ts';
import './server-only.ts';
import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import type { ContentScope } from '@app/content-contracts/scope';
import type { StorefrontRequestContext } from '@app/storefront-url-contracts';
import { StorefrontMarketChoicesSchema, StorefrontMarketContextSchema } from '@app/storefront-url-contracts';
import { Effect, Layer, Schema, Predicate } from 'effect';

import { StorefrontDeployment } from '../host/deployment.ts';
import { withOptional } from '../optional-key.ts';
import { AvailabilityFacts } from '../resolution/availability-facts.ts';
import { CategoryFacts } from '../resolution/category-facts.ts';
import { ContentFacts } from '../resolution/content-facts.ts';
import { MarketDirectory } from '../resolution/market-directory.ts';
import { MarketFacts } from '../resolution/market-facts.ts';
import type { StorefrontMarketAnswer } from '../resolution/market-facts.ts';
import type { OwnerAnswer, OwnerFactsError } from '../resolution/owner-answer.ts';
import { OwnerConfigurationError } from '../resolution/owner-configuration-error.ts';
import { OwnerResponseMismatchError } from '../resolution/owner-response-mismatch-error.ts';
import { PriceFacts } from '../resolution/price-facts.ts';
import { ProductFacts } from '../resolution/product-facts.ts';
import { sameIdentity } from '../routing/same-identity.ts';
import { missingSubjectReason, missingSubjectRead } from '../routing/supported-content-subjects.ts';
import { D24Reader } from './d24-reader.ts';
import type { D24Result } from './d24-reader.ts';
import { capabilityMissing } from './outcomes.ts';
import { withheldCause } from './withheld-cause.ts';

const hidden = { outcome: 'NOT_DISCLOSED' } as const;

/**
 * The `contentScope` the API is asked for. The Tenant's Content is what an absent one means, so nothing is sent for it.
 * The Channel and the application are the request's own, which the API takes from the credential, so a scope the
 * profile states for another Channel or application can only be a mistaken profile: it is refused before any read, and
 * the Tenant's text never stands in for it.
 */
const scopeAsked = (scope: ContentScope, context: StorefrontRequestContext) => {
  if (scope.kind === 'TENANT') {
    return Effect.succeed({});
  }
  if (
    scope.channel !== context.channel ||
    (scope.kind === 'STOREFRONT' && scope.storefrontAppId !== context.application.storefrontAppId)
  ) {
    return Effect.fail(
      new OwnerConfigurationError({
        reason: 'The profile states a Content scope for another Channel or application than the request is for',
      }),
    );
  }
  return Effect.succeed({ contentScope: scope.kind });
};

/** What a refusal of the API is as an answer: a session refusal cannot reach a public read, so it is a mismatch. */
const answerOf = <Api, Facts>(
  result: D24Result<Api>,
  facts: (api: Api) => Effect.Effect<Facts, OwnerFactsError>,
): Effect.Effect<OwnerAnswer<Facts>, OwnerFactsError> => {
  if (result.outcome === 'REFUSED') {
    return Effect.succeed(result.refusal);
  }
  if (result.outcome === 'SESSION_REFUSED') {
    return Effect.fail(
      new OwnerResponseMismatchError(
        withOptional(
          { ownerCode: result.code, reason: 'A public read was answered as if it carried a customer session' },
          'correlationId',
          result.ownerCorrelation,
        ),
      ),
    );
  }
  return facts(result.value).pipe(Effect.map((value) => ({ facts: value, outcome: 'DISCLOSED' as const })));
};

const mismatch = (reason: string) => Effect.fail(new OwnerResponseMismatchError({ reason }));

const verified = <Facts>(holds: boolean, reason: string, facts: Facts): Effect.Effect<Facts, OwnerFactsError> =>
  holds ? Effect.succeed(facts) : mismatch(reason);

const marketMismatchOf = (cause: unknown) =>
  new OwnerResponseMismatchError({
    cause: withheldCause(cause),
    reason: 'The Market context answer does not match its contract',
  });

const decodeChoices = Schema.decodeUnknownEffect(StorefrontMarketChoicesSchema);
const decodeMarket = Schema.decodeUnknownEffect(StorefrontMarketContextSchema);

const decodeMarketAnswer = Effect.fn('StorefrontOwnerFacts.decodeMarketAnswer')(function* decodeAnswer(answer: {
  readonly choices: readonly { readonly marketId: string; readonly sellingLegalEntityId: string }[];
  readonly market?: {
    readonly marketId: string;
    readonly selectionSource: string;
    readonly sellingLegalEntityId: string;
  };
  readonly status: 'RESOLVED' | 'SELECTION_REQUIRED';
}) {
  if (answer.status === 'SELECTION_REQUIRED') {
    const choices = yield* decodeChoices(
      answer.choices.map(({ marketId, sellingLegalEntityId }) => ({ marketId, sellingLegalEntityId })),
    ).pipe(Effect.mapError(marketMismatchOf));
    const selectionRequired: StorefrontMarketAnswer = { choices, status: 'SELECTION_REQUIRED' };
    return selectionRequired;
  }
  const market = yield* decodeMarket(answer.market).pipe(Effect.mapError(marketMismatchOf));
  const resolved: StorefrontMarketAnswer = { market, status: 'RESOLVED' };
  return resolved;
});

/** Whether the subject an answer states is the Product the read was made for, or none where no Product was asked. */
const sameContentSubject = (
  stated: StorefrontContent['subject'],
  asked: { readonly resourceId: string } | undefined,
): boolean => {
  if (asked === undefined || stated === undefined) {
    return asked === undefined && stated === undefined;
  }
  return 'productId' in stated && sameIdentity(stated.productId, asked.resourceId);
};

const marketQuery = (context: StorefrontRequestContext) => withOptional({}, 'marketId', context.market?.marketId);

/**
 * The owner fact ports of one page, read from the Storefront API and from nothing else. Every read states the request's
 * own context, a Tenant reference that is not this application's is never sent, and no read carries a customer session.
 */
const makeStorefrontOwnerFacts = Effect.gen(function* makePorts() {
  const { profile, response } = yield* StorefrontDeployment;
  const page = response !== undefined && Predicate.isTagged(response.page, 'FOUND') ? response.page : undefined;
  const reader = yield* D24Reader;
  const { languages } = profile;

  const localeOf = (context: StorefrontRequestContext) => {
    const locale =
      response?.catalogLocale ?? languages.find(({ language }) => language === context.language)?.catalogLocale;
    return locale === undefined
      ? Effect.fail(new OwnerConfigurationError({ reason: 'The language has no Catalog locale in the deployment' }))
      : Effect.succeed(locale);
  };

  const product = ProductFacts.of({
    read: Effect.fn('StorefrontOwnerFacts.product')(function* readProduct({ context, productRef }) {
      yield* reader.admit(context);
      if (productRef.tenantId !== context.application.tenantId) {
        return hidden;
      }
      const locale = yield* localeOf(context);
      if (page?.target.kind === 'PRODUCT' && page.target.productId === productRef.resourceId) {
        if (
          page.product?.locale !== locale ||
          page.product.productId !== productRef.resourceId ||
          page.language !== context.language ||
          response?.context.market?.marketId !== context.market?.marketId
        ) {
          return yield* mismatch('Mismatched localized product');
        }
        return { facts: page.product, outcome: 'DISCLOSED' } as const;
      }
      const result = yield* reader.read({
        call: (client) =>
          client.products.detail({
            params: { productId: productRef.resourceId },
            query: { locale, ...marketQuery(context) },
          }),
        context,
        operation: 'products.detail',
      });
      return yield* answerOf(result, (api) =>
        'page' in api
          ? mismatch('A localized resource cannot answer a Product identifier read')
          : verified(
              api.productId === productRef.resourceId && api.locale === locale,
              'The Product answer is not for the Product and locale asked',
              api,
            ),
      );
    }),
  });

  const selectedPurchase = (context: StorefrontRequestContext, productId: string, variantId: string) =>
    page?.target.kind === 'PRODUCT' &&
    page.target.productId === productId &&
    page.variantId === variantId &&
    page.language === context.language &&
    response?.context.market?.marketId === context.market?.marketId &&
    response?.context.market?.sellingLegalEntityId === context.market?.sellingLegalEntityId
      ? page.purchase
      : undefined;

  const price = PriceFacts.of({
    read: Effect.fn('StorefrontOwnerFacts.price')(function* readPrice({
      context,
      customerSession,
      productRef,
      quantity,
      unitId,
      variantRef,
    }) {
      yield* reader.admit(context);
      if (
        customerSession !== undefined ||
        productRef.tenantId !== context.application.tenantId ||
        variantRef.tenantId !== context.application.tenantId
      ) {
        return hidden;
      }
      const locale = yield* localeOf(context);
      const selected = selectedPurchase(context, productRef.resourceId, variantRef.resourceId);
      if (response !== undefined && selected === undefined) {
        return hidden;
      }
      const result =
        selected === undefined
          ? yield* reader.read({
              call: (client) =>
                client.products.price({
                  params: { productId: productRef.resourceId, variantId: variantRef.resourceId },
                  query: { locale, quantity, unitId, ...marketQuery(context) },
                }),
              context,
              operation: 'products.price',
            })
          : ({ outcome: 'ANSWER', value: selected.price } as const);
      return yield* answerOf(result, (api) =>
        verified(
          api.productId === productRef.resourceId &&
            api.price.variantId === variantRef.resourceId &&
            api.price.unitId === unitId &&
            api.price.quantity === quantity,
          'The price answer is not for the purchase asked',
          api.price,
        ),
      );
    }),
  });

  const availability = AvailabilityFacts.of({
    read: Effect.fn('StorefrontOwnerFacts.availability')(function* readAvailability({
      context,
      customerSession,
      productRef,
      quantity,
      unitId,
      variantRef,
    }) {
      yield* reader.admit(context);
      if (
        productRef.tenantId !== context.application.tenantId ||
        variantRef.tenantId !== context.application.tenantId
      ) {
        return hidden;
      }
      const locale = yield* localeOf(context);
      const selected = selectedPurchase(context, productRef.resourceId, variantRef.resourceId);
      if (response !== undefined && selected === undefined && customerSession === undefined) {
        return hidden;
      }
      const result =
        selected === undefined
          ? yield* reader.read({
              call: (client) =>
                client.products.availability({
                  params: { productId: productRef.resourceId, variantId: variantRef.resourceId },
                  query: { locale, quantity, unitId, ...marketQuery(context) },
                }),
              context,
              operation: 'products.availability',
            })
          : ({ outcome: 'ANSWER', value: selected.availability } as const);
      return yield* answerOf(result, (api) =>
        verified(
          api.productId === productRef.resourceId &&
            api.availability.variantId === variantRef.resourceId &&
            api.availability.unitId === unitId &&
            api.availability.quantity === quantity,
          'The availability answer is not for the purchase asked',
          api.availability,
        ),
      );
    }),
  });

  const matchesContent = (text: StorefrontContent, { contentRef, context, pageUse, scope }: ContentFactsQuery) =>
    page?.target.kind === 'CONTENT' &&
    text.contentId === contentRef?.resourceId &&
    text.language === context.language &&
    text.useKey === pageUse.useKey &&
    scope.kind === page.target.contentScope &&
    sameContentSubject(text.subject, pageUse.subject) &&
    response?.context.market?.marketId === context.market?.marketId;
  const pageText = Effect.fn('StorefrontOwnerFacts.pageText')(function* homepage({
    contentRef,
    context,
    pageUse,
    scope,
  }: ContentFactsQuery) {
    if (
      contentRef !== undefined ||
      (pageUse.subject !== undefined && pageUse.subject.tenantId !== context.application.tenantId)
    ) {
      return hidden;
    }
    const text = page?.texts?.find(
      (entry) => entry.contentScope === scope.kind && entry.content.useKey === pageUse.useKey,
    )?.content;
    if (
      text === undefined ||
      text.language !== context.language ||
      !sameContentSubject(text.subject, pageUse.subject) ||
      response?.context.market?.marketId !== context.market?.marketId
    ) {
      return text === undefined && page?.target.kind === 'PRODUCT'
        ? hidden
        : yield* mismatch('Mismatched page content');
    }
    return { facts: text, outcome: 'DISCLOSED', servedScope: scope } as const;
  });
  const content = ContentFacts.of({
    read: Effect.fn('StorefrontOwnerFacts.content')(function* readContent(input) {
      const { contentRef, context, pageUse, scope } = input;
      yield* reader.admit(context);
      const ownScope = yield* scopeAsked(scope, context);
      const { subject } = pageUse;
      if (page !== undefined && page.target.kind !== 'CONTENT') {
        return yield* pageText(input);
      }
      const missingRead = missingSubjectRead(subject);
      if (missingRead !== undefined) {
        return yield* capabilityMissing(
          missingRead,
          missingSubjectReason(subject) ?? 'D24 has no read for this subject',
        );
      }
      if (
        (subject !== undefined && subject.tenantId !== context.application.tenantId) ||
        (contentRef !== undefined && contentRef.tenantId !== context.application.tenantId)
      ) {
        return hidden;
      }
      if (
        page?.target.kind === 'CONTENT' &&
        contentRef !== undefined &&
        page.target.contentId === contentRef.resourceId
      ) {
        const text = page.content;
        if (text === undefined || !matchesContent(text, { contentRef, context, pageUse, scope })) {
          return yield* mismatch('Mismatched page content');
        }
        return { facts: text, outcome: 'DISCLOSED', servedScope: scope } as const;
      }
      const query = {
        ...withOptional({ language: context.language }, 'contentId', contentRef?.resourceId),
        ...ownScope,
        ...marketQuery(context),
      };
      const result = yield* reader.read({
        call: (client) =>
          subject === undefined
            ? client.contents.read({ params: { useKey: pageUse.useKey }, query })
            : client.contents['product-read']({
                params: { productId: subject.resourceId, useKey: pageUse.useKey },
                query,
              }),
        context,
        operation: subject === undefined ? 'contents.read' : 'contents.product-read',
      });
      const answer = yield* answerOf(result, (api) =>
        'page' in api
          ? mismatch('A localized resource cannot answer a Content identifier read')
          : verified(
              api.useKey === pageUse.useKey &&
                api.language === context.language &&
                sameContentSubject(api.subject, subject) &&
                (contentRef === undefined || api.contentId === contentRef.resourceId),
              'The Content answer is not for the use, subject, language and text asked',
              api,
            ),
      );
      // A scope is read as itself, never widened to another, so that is the scope every disclosed text was read from.
      return answer.outcome === 'DISCLOSED' ? { ...answer, servedScope: scope } : answer;
    }),
  });

  /** The Market the deployment itself states: its own, so the owner's API judges it and nobody else need. */
  const isConfigured = (selection: { readonly marketId: string; readonly sellingLegalEntityId: string }): boolean =>
    selection.marketId === profile.d24.marketId && selection.sellingLegalEntityId === profile.d24.sellingLegalEntityId;

  /**
   * What the owner offers this Channel's visitors, read before a visitor's choice is used: a Selling Legal Entity that
   * is not among them is never asked of the token issuer, so a visitor cannot make the application request a token
   * for a seller of its own choosing.
   */
  const offeredChoices = Effect.fn('StorefrontOwnerFacts.offeredChoices')(function* offered(
    context: StorefrontRequestContext,
  ) {
    const result = yield* reader.read({
      call: (client) => client.context.read({ query: {} }),
      context,
      operation: 'context.read',
    });
    return yield* answerOf(result, (api) =>
      api.channel === context.channel
        ? Effect.succeed(api.choices)
        : mismatch('The Market context answer is for another Channel'),
    );
  });

  const market = MarketFacts.of({
    read: Effect.fn('StorefrontOwnerFacts.market')(function* readMarket({ context, selection }) {
      yield* reader.admit(context);
      if (response !== undefined) {
        const current = response.context.market;
        if (
          selection !== undefined &&
          (selection.marketId !== current?.marketId || selection.sellingLegalEntityId !== current.sellingLegalEntityId)
        ) {
          return { outcome: 'INVALID_SELECTION' } as const;
        }
        return { facts: yield* decodeMarketAnswer(response.context), outcome: 'DISCLOSED' } as const;
      }
      if (selection !== undefined && !isConfigured(selection)) {
        const offered = yield* offeredChoices(context);
        if (offered.outcome !== 'DISCLOSED') {
          return offered;
        }
        const chosen = offered.facts.some(
          ({ marketId, sellingLegalEntityId }) =>
            marketId === selection.marketId && sellingLegalEntityId === selection.sellingLegalEntityId,
        );
        if (!chosen) {
          return { outcome: 'INVALID_SELECTION' } as const;
        }
      }
      const asked =
        selection === undefined
          ? context
          : { ...context, market: { ...selection, selectionSource: 'EXPLICIT' as const } };
      const result = yield* reader.read({
        call: (client) =>
          client.context.read({
            query:
              selection === undefined
                ? {}
                : { marketId: selection.marketId, sellingLegalEntityId: selection.sellingLegalEntityId },
          }),
        context: asked,
        operation: 'context.read',
      });
      return yield* answerOf(result, (api) =>
        api.channel === context.channel
          ? decodeMarketAnswer(api)
          : mismatch('The Market context answer is for another Channel'),
      );
    }),
  });

  const directory = MarketDirectory.of({
    list: Effect.fn('StorefrontOwnerFacts.markets')(function* listMarkets({ context }) {
      yield* reader.admit(context);
      const result = yield* reader.read({
        call: (client) => client.markets.list(),
        context,
        operation: 'markets.list',
      });
      return yield* answerOf(result, (api) =>
        api.channel === context.channel
          ? Effect.succeed(
              api.markets.map(({ currencyCode, marketCode, marketId, sellingLegalEntityId }) =>
                withOptional({ marketCode, marketId, sellingLegalEntityId }, 'currencyCode', currencyCode),
              ),
            )
          : mismatch('The Market directory answer is for another Channel'),
      );
    }),
  });

  const category = CategoryFacts.of({
    publicRead: capabilityMissing('PRODUCT_CATEGORY_PUBLIC_READ', 'No owner publishes Product Category facts yet'),
    read: Effect.fn('StorefrontOwnerFacts.category')(function* readCategory({ context }) {
      yield* reader.admit(context);
      return yield* capabilityMissing('PRODUCT_CATEGORY_PUBLIC_READ', 'No owner publishes Product Category facts yet');
    }),
  });

  return { availability, category, content, directory, market, price, product };
});

/**
 * The owner fact ports, built once per deployment. The reader behind them takes each page's call budget and
 * correlation id from the page it is read in (see `withD24Page`), so no port is bound to a visitor.
 */
export const StorefrontOwnerFacts = {
  layer: Layer.unwrap(
    makeStorefrontOwnerFacts.pipe(
      Effect.map((ports) =>
        Layer.mergeAll(
          Layer.succeed(AvailabilityFacts, ports.availability),
          Layer.succeed(CategoryFacts, ports.category),
          Layer.succeed(ContentFacts, ports.content),
          Layer.succeed(MarketFacts, ports.market),
          Layer.succeed(MarketDirectory, ports.directory),
          Layer.succeed(PriceFacts, ports.price),
          Layer.succeed(ProductFacts, ports.product),
        ),
      ),
    ),
  ),
};
