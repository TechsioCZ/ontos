/**
 * The page that offers a visitor the Markets the owner permits them (IC-01): a plain HTML form with no script, none
 * preselected, and nothing of the page that was asked for, so an address that exists and one that does not get the same
 * one. It answers with the status and headers of the gate's own refusal (409, `noindex`, never stored); where it cannot
 * be built, that refusal stands as it is.
 */
import type { GateRequest } from '@app/storefront-foundation/bff';
import {
  hostOfRequest,
  MARKET_CHOICE_FIELD,
  marketChoiceToken,
  marketChoiceValue,
  withMarketChoiceCookie,
} from '@app/storefront-foundation/bff';
import { resolveLanguage } from '@app/storefront-foundation/host';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { MarketDirectory } from '@app/storefront-foundation/resolution';
import type { StorefrontMarketListing } from '@app/storefront-foundation/resolution';
import { NormalizedPathSchema } from '@app/storefront-url-contracts';
import type { StorefrontMarketChoices, StorefrontMarketSelection } from '@app/storefront-url-contracts';
import { Button } from '@techsio/ui-kit/atoms/button';
import type { Redacted } from 'effect';
import { Effect, Option, Schema } from 'effect';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { labelsOf } from '../storefront/labels.ts';
import type { Labels } from '../storefront/labels.ts';

const decodePath = Schema.decodeUnknownOption(NormalizedPathSchema);

/** The approved host and the language the address is in, which is the page's; a choice page guesses none. */
const placeOf = (profile: StorefrontDeploymentProfile, request: GateRequest) => {
  const host = profile.approvedHosts.find((entry) => entry.host === hostOfRequest(profile, request.headers))?.host;
  return Option.all({ host: Option.fromNullishOr(host), path: decodePath(request.rawPath) }).pipe(
    Option.flatMap(({ host: approved, path }) => {
      const resolved = resolveLanguage(profile, { host: approved, path });
      return resolved.outcome === 'LANGUAGE_RESOLVED' || resolved.outcome === 'LANGUAGE_PREFIX_REDUNDANT'
        ? Option.some({ host: approved, language: resolved.language })
        : Option.none();
    }),
  );
};

const nameOf = (choice: StorefrontMarketSelection, markets: readonly StorefrontMarketListing[]): string => {
  const listed = markets.find(
    (market) => market.marketId === choice.marketId && market.sellingLegalEntityId === choice.sellingLegalEntityId,
  );
  if (listed === undefined) {
    return choice.marketId;
  }
  return listed.currencyCode === undefined ? listed.marketCode : `${listed.marketCode} (${listed.currencyCode})`;
};

interface ChoicePage {
  readonly choices: StorefrontMarketChoices;
  readonly labels: Labels['market'];
  readonly language: string;
  readonly markets: readonly StorefrontMarketListing[];
  readonly token: Redacted.Redacted;
}

const choicePage = ({ choices, labels, language, markets, token }: ChoicePage): string => {
  // One button for each Market, so none is chosen until the visitor chooses one.
  const option = (choice: StorefrontMarketSelection) =>
    createElement(
      'p',
      { key: `${choice.marketId} ${choice.sellingLegalEntityId}` },
      createElement(
        Button,
        { name: MARKET_CHOICE_FIELD, type: 'submit', value: marketChoiceValue(token, choice) },
        nameOf(choice, markets),
      ),
    );
  const head = createElement(
    'head',
    null,
    createElement('meta', { charSet: 'utf-8' }),
    createElement('meta', { content: 'width=device-width, initial-scale=1', name: 'viewport' }),
    createElement('meta', { content: 'noindex', name: 'robots' }),
    createElement('title', null, labels.title),
  );
  const form = createElement(
    'form',
    { method: 'post' },
    createElement('fieldset', null, createElement('legend', null, labels.legend), ...choices.map(option)),
  );
  const body = createElement('body', null, createElement('main', null, createElement('h1', null, labels.title), form));
  return `<!doctype html>${renderToStaticMarkup(createElement('html', { lang: language }, head, body))}`;
};

/** The gate's refusal of a required choice, with the choices offered in it. */
export const marketChoiceAnswer = Effect.fn('StorefrontBff.marketChoiceAnswer')(function* answerWithChoices(
  profile: StorefrontDeploymentProfile,
  request: GateRequest,
  choices: StorefrontMarketChoices,
  refusal: Response,
) {
  const place = placeOf(profile, request);
  const token = yield* marketChoiceToken(profile, request.headers);
  if (Option.isNone(place) || Option.isNone(token)) {
    return refusal;
  }
  const { host, language } = place.value;
  const directory = yield* MarketDirectory;
  const listed = yield* directory
    .list({ context: { application: profile.application, channel: profile.d24.channel, host, language } })
    .pipe(Effect.option);
  if (Option.isNone(listed) || listed.value.outcome !== 'DISCLOSED') {
    return refusal;
  }
  const page = choicePage({
    choices,
    labels: labelsOf(language).market,
    language,
    markets: listed.value.facts,
    token: token.value,
  });
  const headers = new Headers(refusal.headers);
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.set('content-length', String(new TextEncoder().encode(page).byteLength));
  const offered = yield* withMarketChoiceCookie(
    new Response(request.method.toUpperCase() === 'HEAD' ? null : page, { headers, status: refusal.status }),
    token.value,
  );
  return Option.getOrElse(offered, () => refusal);
});
