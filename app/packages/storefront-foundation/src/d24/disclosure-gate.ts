import './server-only.ts';
import type { StorefrontRequestContext } from '@app/storefront-url-contracts';
import { Effect, Layer, Match, Option } from 'effect';

import { absentTargetOf } from '../resolution/absent-target.ts';
import { ContentFacts } from '../resolution/content-facts.ts';
import { DisclosureGate } from '../resolution/disclosure-gate.ts';
import type { DisclosureQuery } from '../resolution/disclosure-gate.ts';
import type { OwnerVerdict } from '../resolution/owner-answer.ts';
import { OwnerResponseMismatchError } from '../resolution/owner-response-mismatch-error.ts';
import { ProductFacts } from '../resolution/product-facts.ts';
import { sameIdentity } from '../routing/same-identity.ts';
import { servesScope } from '../routing/serves-scope.ts';
import { missingSubjectRead } from '../routing/supported-content-subjects.ts';

const disclosedVerdict: OwnerVerdict = { outcome: 'DISCLOSED' };
const hiddenVerdict: OwnerVerdict = { outcome: 'NOT_DISCLOSED' };

/**
 * The disclosure gate over the reads a page itself makes, so it discloses exactly what those reads disclose, as the
 * anonymous visitor they are made for:
 *
 * - a Product by its detail read, which answers only a Product whose Current Product-level VISIBILITY is eligible for
 *   this Storefront (Assortment's Discovery Disclosure governs listings and search, which ask no gate);
 * - a Content page by the read of its exact use, text and scope;
 * - the homepage as it is, which no owner hides;
 * - a Product Category never, and a Content page of a Variant or a Category subject or of a scope that is not served
 *   here never: the Storefront API has no read that says whether they may be disclosed (BLOCKED_UPSTREAM), and the gate
 *   never fails with a missing capability, which would tell their routes from an unknown path. For such a Content page
 *   the read an unknown Content path costs is made and its answer dropped, so that an outage does not tell them apart.
 *
 * One check is at most one read. An owner that did not answer stays a failure, never a hidden target.
 */
export const D24DisclosureGate = Layer.effect(
  DisclosureGate,
  Effect.gen(function* makeGate() {
    const products = yield* ProductFacts;
    const contents = yield* ContentFacts;

    /** Hidden, after the one read an unknown Content path costs, which fails as that one does. */
    const hiddenAsUnknown = (context: StorefrontRequestContext) =>
      Option.match(absentTargetOf(context.application, 'content'), {
        onNone: () => Effect.succeed(hiddenVerdict),
        onSome: (absent) =>
          absent.kind === 'CONTENT'
            ? contents
                .read({ contentRef: absent.contentRef, context, pageUse: absent.pageUse, scope: absent.scope })
                .pipe(Effect.as(hiddenVerdict))
            : Effect.succeed(hiddenVerdict),
      });

    return DisclosureGate.of({
      check: Effect.fn('D24DisclosureGate.check')(function* checkDisclosure({ context, target }: DisclosureQuery) {
        return yield* Match.value(target).pipe(
          Match.discriminatorsExhaustive('kind')({
            CONTENT: ({ contentRef, pageUse, scope }) =>
              !servesScope(scope, context) || missingSubjectRead(pageUse.subject) !== undefined
                ? hiddenAsUnknown(context)
                : contents
                    .read({ contentRef, context, pageUse, scope })
                    .pipe(Effect.map((answer) => (answer.outcome === 'DISCLOSED' ? disclosedVerdict : answer))),
            HOMEPAGE: () => Effect.succeed(disclosedVerdict),
            PRODUCT: ({ productRef }) =>
              products.read({ context, productRef }).pipe(
                Effect.flatMap((answer) => {
                  if (answer.outcome !== 'DISCLOSED') {
                    return Effect.succeed<OwnerVerdict>(answer);
                  }
                  return sameIdentity(answer.facts.productId, productRef.resourceId) &&
                    answer.facts.channel === context.channel
                    ? Effect.succeed(disclosedVerdict)
                    : Effect.fail(
                        new OwnerResponseMismatchError({
                          reason: 'The Product answer is not for the Product and channel asked',
                        }),
                      );
                }),
              ),
            PRODUCT_CATEGORY: () => Effect.succeed(hiddenVerdict),
          }),
        );
      }),
    });
  }),
);
