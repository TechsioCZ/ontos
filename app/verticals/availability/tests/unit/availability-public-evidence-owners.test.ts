import { PublicationDisclosureResponseSchema } from '@app/assortment-contracts/publication-disclosure';
import { CatalogPublicationSourceResponseSchema } from '@app/catalog-selection-contracts/catalog-publication-source';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { AvailabilitySubjectSchema } from '../../shared/domain/availability-subject.ts';
import { availabilityPublicEvidenceOwners } from '../../src/services/availability-public-evidence-owners.service.ts';
import type { AvailabilityEvidenceExecution } from '../../src/services/availability-public-evidence-owners.service.ts';
import { subject as guest, tenantId, unitRef } from '../support/availability-decision.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * The production Catalog and Assortment owners of current availability (#874, #1722): Catalog states the meaning of a
 * Variant sold on its own, Assortment states only what anyone may buy.
 */

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const at = '2026-10-05T12:00:00.000Z';
const productId = guest.selection.productRef.resourceId;
const variantId = guest.selection.variantRef.resourceId;
const verification = guest.purchasingContext.contextVerification;
const subject = Schema.decodeUnknownSync(Schema.toType(AvailabilitySubjectSchema))({
  ...guest,
  purchasingContext: {
    contextVerification: {
      ...verification,
      evidence: {
        ...verification.evidence,
        verifiedScope: { ...verification.evidence.verifiedScope, channelId: 'B2C', legalEntityId: id, marketId: id },
      },
      request: {
        ...verification.request,
        purchasingContext: {
          ...verification.request.purchasingContext,
          channelId: 'B2C',
          marketId: id,
          sellingLegalEntityId: id,
        },
      },
    },
  },
});
const useBoundary = { kind: 'INFORMATIONAL' as const, requiredAt: verification.request.operationTime };

const scope: OperationalScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: id,
    authContextRef: 'session:test',
    authMethod: 'session',
    legalEntityId: id,
    principalId: id,
    tenantId,
  }),
  correlationId: 'availability-evidence-owners-test',
  trustedStorefrontId: 'shop-cz',
};

const ok = <Value>(value: Value): CallOutcome<Value> => ({ _tag: 'Ok', value });

const stated = { exactSelectionMeaning: { id: `catalog-variant:${variantId}`, kind: 'PRODUCT_VARIANT' } };
const quantified = (
  meaning: {
    readonly exactSelectionMeaning?: {
      readonly id: string;
      readonly kind: string;
      readonly packageContent?: { readonly packageDefinitionId: string; readonly revision: number };
    };
  },
  chosen: { readonly packageOptionRevisionId?: string } = {},
) =>
  Schema.decodeUnknownSync(CatalogPublicationSourceResponseSchema)({
    basis: { discoveryEpoch: '7', discoveryIncarnation: tenantId, publicationEpoch: '9', tenantId },
    ...meaning,
    kind: 'quantified',
    observedAt: '2026-10-05T12:00:00.000000Z',
    quantityBasis: {
      divisible: false,
      packageDefinitionId: id,
      step: '1',
      unitId: unitRef.resourceId,
      unitRuleRevision: 1,
    },
    selection: { ...chosen, productId, quantity: { amount: '1', unit: 'ks' }, variantId },
  });

const purchase = (outcome: 'ELIGIBLE' | 'NOT_ELIGIBLE') =>
  Schema.decodeUnknownSync(PublicationDisclosureResponseSchema)({
    kind: 'purchase',
    observedAt: at,
    outcome,
    position: { generation: id, tenantId },
    productId,
    variantId,
  });

const storefront = Schema.decodeUnknownSync(CurrentStorefrontApplicationResponseSchema)({
  allowedChannels: ['B2C'],
  allowedOrigins: [],
  effectiveAt: at,
  effectiveInterval: { effectiveFrom: at },
  lifecycle: 'ACTIVE',
  observedAt: at,
  outcome: 'CURRENT',
  ownerRevision: 'storefront-application:revision',
  requestedChannel: 'B2C',
  storefrontAppId: 'shop-cz',
  storefrontApplicationId: id,
  tenantId,
});

const ownersOver = (reads: Partial<AvailabilityEvidenceExecution> = {}) =>
  Effect.sync(() =>
    availabilityPublicEvidenceOwners({
      assortment: () => Effect.succeed(ok(purchase('ELIGIBLE'))),
      catalog: () => Effect.succeed(ok(quantified(stated))),
      scope,
      storefrontApplication: () => Effect.succeed(ok(storefront)),
      ...reads,
    }),
  );

describe('Catalog and Assortment owners of current availability', () => {
  it.effect('attests a Variant anyone may buy and states its Catalog meaning', () =>
    Effect.gen(function* attests() {
      const owners = yield* ownersOver();
      expect(yield* owners.catalog.attest({ scope, subject, useBoundary })).toMatchObject({
        materialEvidence: { evidenceRef: `catalog-variant:${variantId}`, owner: 'CATALOG' },
      });
      expect(yield* owners.catalog.resolveStockMeaning({ subject })).toMatchObject({
        id: `catalog-variant:${variantId}`,
        kind: 'PRODUCT_VARIANT',
      });
      expect(yield* owners.assortment.attest({ scope, subject, useBoundary })).toMatchObject({
        materialEvidence: { owner: 'ASSORTMENT', sourceRevisionRefs: [id] },
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('asks both owners about that exact pack and content revision', () =>
    Effect.gen(function* attestsPack() {
      const optionRef = {
        ...guest.selection.variantRef,
        resourceId: id,
        resourceType: 'commerce.catalog.package-definition',
      };
      const packed = (revision: number, revisionId?: string) =>
        Schema.decodeUnknownSync(Schema.toType(AvailabilitySubjectSchema))({
          ...subject,
          selection: {
            ...subject.selection,
            packageOption: {
              contentRevision:
                revisionId === undefined
                  ? { resourceRef: optionRef, revision }
                  : { resourceRef: optionRef, revision, revisionId },
              optionRef,
            },
          },
        });
      const asked: unknown[] = [];
      const meaning = {
        exactSelectionMeaning: {
          id: `catalog-package-option:${id}`,
          kind: 'PACKAGE_OPTION',
          packageContent: { packageDefinitionId: id, revision: 2 },
        },
      };
      const owners = yield* ownersOver({
        assortment: (request) => {
          asked.push(request);
          return Effect.succeed(ok({ ...purchase('ELIGIBLE'), packageOptionId: id }));
        },
        catalog: (request) => {
          asked.push(request);
          return Effect.succeed(ok(quantified(meaning, { packageOptionRevisionId: id })));
        },
      });
      expect(yield* owners.catalog.resolveStockMeaning({ subject: packed(2, id) })).toEqual({
        id: `catalog-package-option:${id}`,
        kind: 'PACKAGE_OPTION',
      });
      expect(yield* owners.assortment.attest({ scope, subject: packed(2, id), useBoundary })).toMatchObject({
        materialEvidence: { owner: 'ASSORTMENT' },
      });
      expect(asked).toMatchObject([{ selection: { packageOptionRevisionId: id } }, { packageOptionId: id }]);
      // Another content revision is another pack, and a pack without the Catalog's revision id cannot be asked.
      for (const unknown of [packed(3, id), packed(2)]) {
        expect(yield* owners.catalog.resolveStockMeaning({ subject: unknown }).pipe(Effect.flip)).toMatchObject({
          owner: 'CATALOG',
        });
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses what nobody may buy and states nothing where no owner can', () =>
    Effect.gen(function* refuses() {
      const refused = yield* ownersOver({ assortment: () => Effect.succeed(ok(purchase('NOT_ELIGIBLE'))) });
      expect(yield* refused.assortment.attest({ scope, subject, useBoundary })).toMatchObject({
        reason: 'PUBLIC_PURCHASE_NOT_ELIGIBLE',
      });
      const unstated = yield* ownersOver({ catalog: () => Effect.succeed(ok(quantified({}))) });
      expect(yield* unstated.catalog.attest({ scope, subject, useBoundary })).toMatchObject({
        reason: 'CATALOG_MEANING_NOT_STATED',
      });
      const outage = yield* ownersOver({
        catalog: () => Effect.succeed({ _tag: 'Unavailable', reason: 'down', retryable: true }),
      });
      expect(yield* outage.catalog.attest({ scope, subject, useBoundary }).pipe(Effect.flip)).toMatchObject({
        owner: 'CATALOG',
      });
      // A Retail subject's purchase has no decision source: the public rules are never read for it.
      const identified = yield* ownersOver({
        assortment: () => Effect.die('The public rules answer no identified subject'),
      });
      const retail = {
        ...subject,
        purchasingContext: {
          contextVerification: {
            ...subject.purchasingContext.contextVerification,
            request: {
              ...subject.purchasingContext.contextVerification.request,
              actor: {
                kind: 'AUTHENTICATED_CUSTOMER' as const,
                principalId: yield* Schema.decodeUnknownEffect(Schema.String.pipe(Schema.brand('PrincipalId')))(id),
              },
            },
          },
        },
      };
      expect(
        yield* identified.assortment.attest({ scope, subject: retail, useBoundary }).pipe(Effect.flip),
      ).toMatchObject({ owner: 'ASSORTMENT' });
    }).pipe(withStandInDatabaseClock),
  );
});
