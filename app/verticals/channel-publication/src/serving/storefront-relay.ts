import {
  SITEMAP_RELAY_CONTRACT,
  SITEMAP_RELAY_INDEX_FILE,
  SITEMAP_RELAY_STATEMENT_FILE,
  sitemapRelayDirectory,
  SitemapRelayStatementSchema,
} from '@app/channel-publication-contracts/storefront-relay';
import type { SitemapRelayStatement } from '@app/channel-publication-contracts/storefront-relay';
import { Data, DateTime, Effect, Equivalence, Layer, Option, Schema } from 'effect';
import type { HttpClient } from 'effect/http';

import { PublicHttpsUrlSchema } from '../domain/identifiers.ts';
import { derivedPublicKeys, publicKeyDigestOf } from '../operations/public-key.ts';
import { StorefrontRouteProbe } from '../lifecycle/withdrawal.ts';
import type { StorefrontRouteQuestion } from '../lifecycle/withdrawal.ts';
import type { Unverifiable } from '../ports/outcomes.ts';
import { SitemapLocationPort } from '../sitemap/location.ts';
import { answersNotFound, boundedText, observationClient, OBSERVATION_TIMEOUT } from './public-address.ts';

/*
 * The Storefront Application's side of a sitemap, read over its own public address (#1728, #1737). The application states
 * which document it passes through at a site scope and serves it beside that statement. The host is the one the site
 * scope was approved for; a redirect is not followed and no answer is stored.
 */

const decodeStatement = Schema.decodeEffect(Schema.fromJsonString(SitemapRelayStatementSchema), {
  onExcessProperty: 'error',
});

/** What stands at the statement address: a statement, none, or something that cannot be read now. */
type StatementRead = Data.TaggedEnum<{
  NotStated: object;
  Stated: { readonly statement: SitemapRelayStatement };
  Unreadable: object;
}>;
const StatementReads = Data.taggedEnum<StatementRead>();

const readStatement = Effect.fnUntraced(function* readStatement(client: HttpClient.HttpClient, address: string) {
  const response = yield* client.get(address).pipe(Effect.timeout(OBSERVATION_TIMEOUT));
  if (response.status === 404) {
    return StatementReads.NotStated();
  }
  if (response.status !== 200) {
    return StatementReads.Unreadable();
  }
  const statement = yield* decodeStatement(yield* boundedText(response));
  return StatementReads.Stated({ statement });
});

const statementAt = (client: HttpClient.HttpClient, address: string): Effect.Effect<StatementRead> =>
  readStatement(client, address).pipe(
    Effect.timeout(OBSERVATION_TIMEOUT),
    Effect.orElseSucceed(() => StatementReads.Unreadable()),
  );

const statesScope = (statement: SitemapRelayStatement, host: string, pathPrefix: string) =>
  statement.host === host && statement.pathPrefix === pathPrefix;

const unverifiable = (reason: Unverifiable['reason'], detail: string): Unverifiable => ({
  _tag: 'Unverifiable',
  detail,
  reason,
});

/** The longest reference an owner statement may be named by. */
const MAXIMUM_REFERENCE = 500;

/**
 * The directory of the parts is the one the application states it relays this publication's sitemap in (#1728). A relay
 * of another document at the same scope serves none of these parts, so its directory is not theirs.
 */
export const SitemapLocationPortRelay = Layer.effect(
  SitemapLocationPort,
  Effect.gen(function* makeSitemapLocationPort() {
    const client = yield* observationClient;
    const keys = yield* derivedPublicKeys;
    const publicPartBase: (typeof SitemapLocationPort)['Service']['publicPartBase'] = Effect.fn(
      'SitemapLocationPort.publicPartBase',
    )(function* publicPartBase(application, siteArea, publication) {
      const key = yield* keys.keyFor(publication.tenantId, publication.targetId);
      if (Option.isNone(key)) {
        return unverifiable('CAPABILITY_MISSING', 'no public address of the publication is derived');
      }
      const documentKeyDigest = (yield* publicKeyDigestOf(key.value)).toString('hex');
      const directory = sitemapRelayDirectory(siteArea.host, siteArea.pathPrefix);
      const reference = `${directory}${SITEMAP_RELAY_STATEMENT_FILE}`;
      const observedAt = yield* DateTime.now;
      return StatementReads.$match(yield* statementAt(client, reference), {
        NotStated: () =>
          unverifiable('CAPABILITY_MISSING', 'the Storefront Application states no sitemap relay for the scope'),
        Stated: ({ statement }) => {
          const base = Schema.decodeOption(PublicHttpsUrlSchema)(directory);
          const agrees =
            statesScope(statement, siteArea.host, siteArea.pathPrefix) &&
            // The relay contract and this owner brand the same two identifiers differently.
            Equivalence.String(statement.application.storefrontAppId, application.storefrontAppId) &&
            Equivalence.String(statement.application.storefrontApplicationId, application.storefrontApplicationId) &&
            statement.documentKeyDigest === documentKeyDigest &&
            reference.length <= MAXIMUM_REFERENCE;
          return agrees && Option.isSome(base)
            ? {
                _tag: 'Usable' as const,
                evidence: {
                  contractVersion: SITEMAP_RELAY_CONTRACT,
                  observedAt,
                  owner: 'STOREFRONT_ADDRESSES' as const,
                  reference,
                },
                value: base.value,
              }
            : unverifiable(
                'OWNER_CONFLICT',
                'the sitemap relay statement names another application, scope or publication',
              );
        },
        Unreadable: () => unverifiable('OWNER_UNAVAILABLE', 'the sitemap relay statement of the scope cannot be read'),
      });
    });
    return { publicPartBase };
  }),
);

/**
 * Proof that the storefront route of a withdrawn target stopped (#1737): the application states it passes through this
 * target's document, and its index address answers the publication's not found, which no cache may store. A feed has no
 * site scope and no storefront address: its only address is the publication's own, which the other paths cover.
 */
export const StorefrontRouteProbeRelay = Layer.effect(
  StorefrontRouteProbe,
  Effect.gen(function* makeStorefrontRouteProbe() {
    const client = yield* observationClient;
    const stopped = Effect.fn('StorefrontRouteProbe.stopped')(function* stopped({
      output,
      publicKeyDigest,
      siteHost,
      sitePathPrefix,
      targetId,
    }: StorefrontRouteQuestion) {
      if (output !== 'SITEMAP') {
        return { _tag: 'ProvenStopped', evidenceRef: `no-storefront-route-of-a-feed:${targetId}` } as const;
      }
      if (siteHost === null || sitePathPrefix === null) {
        return { _tag: 'Unverifiable' } as const;
      }
      const directory = sitemapRelayDirectory(siteHost, sitePathPrefix);
      const read = yield* statementAt(client, `${directory}${SITEMAP_RELAY_STATEMENT_FILE}`);
      const relaysTarget = StatementReads.$match(read, {
        NotStated: () => false,
        Stated: ({ statement }) =>
          statesScope(statement, siteHost, sitePathPrefix) &&
          statement.documentKeyDigest === Buffer.from(publicKeyDigest).toString('hex'),
        Unreadable: () => false,
      });
      return relaysTarget && (yield* answersNotFound(client, `${directory}${SITEMAP_RELAY_INDEX_FILE}`))
        ? ({ _tag: 'ProvenStopped', evidenceRef: `storefront-sitemap-relay-answers-not-found:${targetId}` } as const)
        : ({ _tag: 'Unverifiable' } as const);
    });
    return { stopped };
  }),
);
