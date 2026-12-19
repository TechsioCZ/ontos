import type { CatalogPublicationSourceResponse } from '@app/catalog-selection-contracts/catalog-publication-source';
import { Effect, Layer, Option, Schema } from 'effect';

import { PublicHttpsUrlSchema } from '../../domain/identifiers.ts';
import type { OfferFactRequest } from '../../ports/offer-fact.ts';
import { PublicMediaPort } from '../../ports/public-media.ts';
import { statedConfig } from '../../refresh/stated-config.ts';
import { absent, askCatalogStably, catalogEvidence, catalogSelectionOf, unanswered, unverifiable } from './source.ts';
import type { CatalogAnswer, CatalogSourceAsk } from './source.ts';

/*
 * The public images of one offer (#1722, #1730): the media the Catalog assigns to the Selection, the Variant's own
 * before the Product's illustration, and of those only what the Tenant has published in Core Media for the application of
 * the offer (its own grant, or one for every application). The address is Core
 * Media's anonymous route under the deployment's stated public base; a resource without a public id has no address, and
 * no storage address, authorized address or placeholder ever stands in.
 */

/** The API base of the Shell as channels reach it, for example `https://host/shell-super-app-api`. */
export const CORE_MEDIA_PUBLIC_BASE_URL_VARIABLE = 'ONTOS_CORE_MEDIA_PUBLIC_BASE_URL';
const PUBLIC_MEDIA_PATH = '/core/media/public/';
/** A main image and at most ten more, the most a recipient takes. */
const MAXIMUM_IMAGES = 11;

const decodeUrl = Schema.decodeUnknownOption(PublicHttpsUrlSchema);

type MediaAnswer = CatalogAnswer<'media'>;

const publishedOutcome = (request: OfferFactRequest, answer: MediaAnswer, base: Option.Option<string>) => {
  const published = (answer.media?.resources ?? [])
    .flatMap(({ publicId }) => (publicId === undefined ? [] : [publicId]))
    .slice(0, MAXIMUM_IMAGES);
  if (published.length === 0) {
    return { _tag: 'Absent' as const, evidence: catalogEvidence(answer), reason: 'NOT_PUBLIC' as const };
  }
  if (Option.isNone(base)) {
    return unverifiable('CAPABILITY_MISSING', `${CORE_MEDIA_PUBLIC_BASE_URL_VARIABLE} is not stated`);
  }
  const [url, ...additionalUrls] = published.flatMap((publicId) =>
    Option.toArray(decodeUrl(`${base.value.replace(/(?<!\/)\/+$/u, '')}${PUBLIC_MEDIA_PATH}${publicId}`)),
  );
  if (url === undefined) {
    return unverifiable('OWNER_CONFLICT', 'The stated media base does not make a public https address');
  }
  return {
    _tag: 'Usable' as const,
    evidence: catalogEvidence(answer),
    value: { answeredFor: request, fact: additionalUrls.length === 0 ? { url } : { additionalUrls, url } },
  };
};

const outcomeOf = (
  request: OfferFactRequest,
  answer: CatalogPublicationSourceResponse,
  base: Option.Option<string>,
) => {
  if (answer.kind === 'media') {
    return publishedOutcome(request, answer, base);
  }
  if (answer.kind === 'not_found') {
    return absent(answer, 'NOT_FOUND');
  }
  return answer.kind === 'not_sellable' ? absent(answer, 'NOT_SELLABLE') : unanswered(answer);
};

export const catalogPublicMediaWith = (ask: CatalogSourceAsk) =>
  Layer.effect(
    PublicMediaPort,
    Effect.gen(function* catalogPublicMedia() {
      const base = yield* statedConfig(CORE_MEDIA_PUBLIC_BASE_URL_VARIABLE).pipe(Effect.orDie);
      return {
        publicImage: (request: OfferFactRequest) =>
          askCatalogStably(ask, {
            kind: 'media',
            selection: catalogSelectionOf(request.selection),
            storefrontApplicationId: request.scope.application.storefrontApplicationId,
          }).pipe(
            Effect.map((answer) => outcomeOf(request, answer, base)),
            Effect.catchTag('Unverifiable', Effect.succeed),
          ),
      };
    }),
  );
