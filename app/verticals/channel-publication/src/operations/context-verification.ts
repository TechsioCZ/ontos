import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { Effect, Match, Option, Predicate } from 'effect';

import { ContextVerificationUnavailable, PublicationContextRefused } from '../../shared/operator-errors.ts';
import { contextEvidence } from '../database/schema.ts';
import { verifyContext } from '../domain/context.ts';
import type { FeedContext, PublicationContextSchema, SitemapContext } from '../domain/context.ts';
import { operatorSafeText } from '../lifecycle/diagnostics.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { toContextEvidence } from '../ports/context-confirmation.ts';
import { withReadScope } from '../owners/read-memos.ts';
import { SiteScopesPort } from '../ports/site-scopes.ts';
import { StorefrontContextPort } from '../ports/storefront-context.ts';

/*
 * The Current owner check of a declared Publication Context before a target is created or an intent to publish it is
 * opened (#1720, #1743). Nothing is verified from a default: an owner that cannot be asked leaves the context
 * unverified, and the operation is refused as unavailable rather than as a business decision.
 */

type PublicationContext = typeof PublicationContextSchema.Type;

const sharedConfirmations = Effect.fn('ContextVerification.shared')(function* sharedConfirmations({
  application,
  channel,
}: FeedContext | SitemapContext) {
  const storefront = yield* StorefrontContextPort;
  return yield* Effect.all(
    [
      storefront.confirmApplication(application),
      storefront.confirmChannel(application, channel),
      storefront.confirmAudience(application, channel),
    ],
    { concurrency: 1 },
  );
});

const feedConfirmations = Effect.fn('ContextVerification.feed')(function* feedConfirmations(feed: FeedContext) {
  const storefront = yield* StorefrontContextPort;
  const addresses = yield* SiteScopesPort;
  return [
    ...(yield* sharedConfirmations(feed)),
    yield* storefront.confirmCommercialScope(feed.application, feed.channel, feed.commercial),
    yield* addresses.confirmLanguage(feed.application, feed.language, feed.channel),
  ];
});

const sitemapConfirmations = Effect.fn('ContextVerification.sitemap')(function* sitemapConfirmations(
  sitemap: SitemapContext,
) {
  const addresses = yield* SiteScopesPort;
  return [
    ...(yield* sharedConfirmations(sitemap)),
    yield* addresses.confirmSiteScope(sitemap.application, sitemap.siteArea, sitemap.channel),
  ];
});

const confirmationsOf = (context: PublicationContext) =>
  Match.value(context).pipe(
    Match.discriminatorsExhaustive('_tag')({
      FeedContext: feedConfirmations,
      SitemapContext: sitemapConfirmations,
    }),
  );

/** What the owners state about the context now. Evidence is kept beside an owner that gave no answer. */
export const observeDeclaredContext = Effect.fn('ContextVerification.observe')(function* observeDeclaredContext(
  context: PublicationContext,
) {
  // The Registry states the application, Channel and audience in one statement: one confirmation asks it once, and the
  // next confirmation, which is of a later moment, asks again.
  const outcomes = yield* withReadScope(confirmationsOf(context));
  const evidence = outcomes.flatMap((outcome) => Option.toArray(toContextEvidence(outcome)));
  const verification = verifyContext(context, evidence, yield* trustedNow.pipe(Effect.orDie));
  const refused = outcomes.some(
    (outcome) => Predicate.isTagged(outcome, 'OwnerRefused') || Predicate.isTagged(outcome, 'Absent'),
  );
  if (refused || verification.conflicting.length > 0) {
    return { evidence, state: 'REFUSED' } as const;
  }
  return { evidence, state: verification.verified ? 'VERIFIED' : 'UNAVAILABLE' } as const;
});

/** The owner evidence that verifies the context now; refused or unavailable otherwise. */
export const verifyDeclaredContext = Effect.fn('ContextVerification.verify')(function* verifyDeclaredContext(
  context: PublicationContext,
) {
  const { evidence, state } = yield* observeDeclaredContext(context);
  if (state === 'REFUSED') {
    return yield* new PublicationContextRefused({ code: 'publication_context_refused' });
  }
  if (state === 'UNAVAILABLE') {
    return yield* new ContextVerificationUnavailable({ code: 'context_verification_unavailable' });
  }
  return evidence;
});

export const storeContextEvidence = (
  transaction: ScopedTransactionExecutor,
  targetId: string,
  evidence: Effect.Success<ReturnType<typeof verifyDeclaredContext>>,
) =>
  transaction
    .insert(contextEvidence)
    .values(
      evidence.map(({ contractVersion, dimension, owner, reference, verifiedValue }) => ({
        contractVersion: operatorSafeText(contractVersion),
        dimension,
        owner,
        reference: operatorSafeText(reference),
        targetId,
        tenantId: transaction.scope.tenantId,
        verifiedValue,
      })),
    )
    .pipe(withLifecyclePersistenceFailure);
