import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts/problems';
import { hostOfRequest } from '@app/storefront-foundation/bff';
import { readB2bProduct, withNewD24Page } from '@app/storefront-foundation/d24';
import type { B2bProductAnswer } from '@app/storefront-foundation/d24';
import { StorefrontConnection } from '@app/storefront-foundation/host/deployment';
import type { ConnectionValue } from '@app/storefront-foundation/host/deployment';
import { Effect, Option, Result, Schema } from 'effect';

import { B2B_PRODUCT_BFF_PREFIX } from '../b2b/b2b-bff-paths.ts';
import { B2bProductWireSchema } from '../b2b/b2b-wire.ts';
import type { B2bPriceWire, B2bProductWire } from '../b2b/b2b-wire.ts';
import { withOptional } from '../cart/with-optional.ts';
import { baseHeaders, causeResponse, selectionOf } from './cart-bff.ts';
import { newCorrelation } from './request-identity-seam.ts';
import { StorefrontSecurity } from './storefront-security.ts';

/*
 * The B2B product page's read of the application's own backend (E29 #1998, #2004). One browser request is the three
 * reads of the B2B Channel the Storefront API publishes (`products.b2b-detail`, `products.b2b-price`,
 * `products.b2b-availability`) and nothing else: no B2C read is ever made for a B2B deployment. The price it passes on is
 * the PUBLIC price of the offer; no buyer price exists in the API yet.
 */

/** The most calls one page of this kind makes: the Product, then one price and one availability. */
const B2B_PAGE_CALLS = 3;
const PAGE_TIMEOUT = '10 seconds';

const isUuid = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
const encodeWire = Schema.encodeUnknownEffect(Schema.fromJsonString(B2bProductWireSchema));

/** The Product the path names, below the prefix of the backend's own B2B address. */
const productOfPath = (pathname: string): Option.Option<string> => {
  if (!pathname.startsWith(`${B2B_PRODUCT_BFF_PREFIX}/`)) {
    return Option.none();
  }
  const id = pathname.slice(B2B_PRODUCT_BFF_PREFIX.length + 1);
  return isUuid(id) ? Option.some(id) : Option.none();
};

/** The Catalog locale of the language the page states: the deployment's own mapping, and its first language for any other. */
const localeOf = (profile: ConnectionValue['profile'], asked: string | null): string => {
  const [primary] = (asked ?? '').toLowerCase().split('-');
  const found = profile.languages.find(({ language }) => language.toLowerCase().split('-')[0] === primary);
  return (found ?? profile.languages[0])?.catalogLocale ?? 'cs-CZ';
};

const priceOf = (
  price: NonNullable<Extract<B2bProductAnswer, { outcome: 'FOUND' }>['selected']>['price'],
): B2bPriceWire => {
  if (price === undefined || price.outcome !== 'PRICED') {
    return { kind: 'NO_AMOUNT' };
  }
  const { amount, currencyCode, taxInclusive } = price;
  const base = { amount, currencyCode, kind: 'PRICED' } as const;
  return taxInclusive === undefined
    ? base
    : { ...base, taxInclusive: { amount: taxInclusive.amount, currencyCode: taxInclusive.currencyCode } };
};

const wireOf = (answer: Extract<B2bProductAnswer, { outcome: 'FOUND' }>): B2bProductWire => {
  const { product, selected } = answer;
  const shown = withOptional(
    withOptional(
      {
        productId: product.productId,
        variants: product.variants.map((variant) =>
          withOptional(
            withOptional(withOptional({ id: variant.variantId }, 'label', variant.name), 'unitId', variant.unitId),
            'unitLabel',
            variant.unitLabel,
          ),
        ),
      },
      'name',
      product.name,
    ),
    'description',
    product.description,
  );
  if (selected === undefined) {
    return { product: shown };
  }
  const read = withOptional(
    withOptional(
      { quantity: selected.quantity, unitId: selected.unitId, variantId: selected.variantId },
      'availability',
      selected.availability,
    ),
    'price',
    selected.price === undefined ? undefined : priceOf(selected.price),
  );
  return { product: shown, selected: read };
};

const NOT_FOUND = { code: 'PRODUCT_NOT_FOUND_OR_VISIBLE' } as const satisfies StorefrontProblemCause;
const UNAVAILABLE = { code: 'PRODUCT_DATA_UNAVAILABLE' } as const satisfies StorefrontProblemCause;

/**
 * Answers a request for the B2B product read of the backend, or none when the request is not one. Nothing reaches the
 * Storefront API unless the host is approved and the deployment's Channel is B2B; a B2C deployment answers `404`, as for
 * any address it does not have.
 */
export const answerB2bBff = Effect.fn('B2bBff.answer')(function* answerB2b(request: Request) {
  const url = new URL(request.url);
  const productId = productOfPath(url.pathname);
  if (Option.isNone(productId) || request.method !== 'GET') {
    return Option.none<Response>();
  }
  const { profile } = yield* StorefrontConnection;
  const security = yield* StorefrontSecurity;
  const correlation = yield* newCorrelation;
  const base = baseHeaders(security, correlation);
  const host = hostOfRequest(profile, request.headers);
  if (
    host === undefined ||
    !profile.approvedHosts.some((approved) => approved.host === host) ||
    profile.d24.channel !== 'B2B'
  ) {
    return Option.some(new Response(null, { headers: base, status: 404 }));
  }
  const asked = url.searchParams.get('variant');
  const variantId = asked !== null && isUuid(asked) ? asked : undefined;
  const selection = selectionOf(profile, request.headers.get('cookie'));
  const market = selection === undefined ? undefined : { ...selection, selectionSource: 'EXPLICIT' as const };
  const outcome = yield* readB2bProduct(
    profile,
    withOptional(
      withOptional(
        { locale: localeOf(profile, url.searchParams.get('language')), productId: productId.value },
        'market',
        market,
      ),
      'variantId',
      variantId,
    ),
  ).pipe(withNewD24Page(B2B_PAGE_CALLS), Effect.timeoutOption(PAGE_TIMEOUT), Effect.result);
  if (Result.isFailure(outcome) || Option.isNone(outcome.success)) {
    yield* Effect.logWarning('The B2B product page could not be read from the Storefront API');
    return Option.some(yield* causeResponse(UNAVAILABLE, correlation, base));
  }
  const answer = outcome.success.value;
  if (answer.outcome === 'SELECTION_REQUIRED') {
    return Option.some(yield* causeResponse({ code: 'MARKET_SELECTION_REQUIRED' }, correlation, base));
  }
  if (answer.outcome !== 'FOUND') {
    return Option.some(yield* causeResponse(NOT_FOUND, correlation, base));
  }
  const headers = new Headers(base);
  headers.set('content-type', 'application/json; charset=utf-8');
  const body = yield* encodeWire(wireOf(answer)).pipe(Effect.orDie);
  return Option.some(new Response(body, { headers, status: 200 }));
});
