import { Clock, DateTime, Effect, Option, Ref, Schema } from 'effect';
import type { Redacted } from 'effect';

import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
} from '../../verticals/assortment/shared/actions/policy-administration.ts';
import { executeCreateApplicabilityBindingWithAuthorization } from '../../verticals/assortment/src/api/create-applicability-binding-action-client.ts';
import { executeCreateRuleWithAuthorization } from '../../verticals/assortment/src/api/create-rule-action-client.ts';
import { CreateProductPayloadSchema } from '../../verticals/catalog/shared/actions/create-product.ts';
import { SetProductLocalizedFactsPayloadSchema } from '../../verticals/catalog/shared/actions/localized-facts.ts';
import { RetireProductPayloadSchema } from '../../verticals/catalog/shared/actions/retire-product.ts';
import { executeCreateProductWithAuthorization } from '../../verticals/catalog/src/api/create-product-action-client.ts';
import { executeRetireProductWithAuthorization } from '../../verticals/catalog/src/api/retire-product-action-client.ts';
import { executeSetProductLocalizedFactsWithAuthorization } from '../../verticals/catalog/src/api/set-product-localized-facts-action-client.ts';
import { ArchiveCustomerProfilePayloadSchema } from '../../verticals/commerce-customer-context/shared/actions/archive-customer-profile.ts';
import { BootstrapCounterpartyAccessAdministratorPayloadSchema } from '../../verticals/commerce-customer-context/shared/actions/bootstrap-counterparty-access-administrator.ts';
import { CreateCounterpartyPurchasingProfilePayloadSchema } from '../../verticals/commerce-customer-context/shared/actions/create-counterparty-purchasing-profile.ts';
import { executeArchiveCustomerProfileWithAuthorization } from '../../verticals/commerce-customer-context/src/api/archive-customer-profile-action-client.ts';
import { executeBootstrapCounterpartyAccessAdministratorWithAuthorization } from '../../verticals/commerce-customer-context/src/api/bootstrap-counterparty-access-administrator-action-client.ts';
import { executeCreateCounterpartyPurchasingProfileWithAuthorization } from '../../verticals/commerce-customer-context/src/api/create-counterparty-purchasing-profile-action-client.ts';
import { RequestSearchProjectionWorkPayloadSchema } from '../../verticals/commerce-search/shared/actions/request-search-projection-work.ts';
import { executeRequestSearchProjectionWorkWithAuthorization } from '../../verticals/commerce-search/src/api/request-search-projection-work-action-client.ts';
import {
  CounterpartyCreatePayloadSchema,
  CounterpartyRoleAddPayloadSchema,
  CreatePartyPayloadSchema,
} from '../../verticals/party-registry/shared/command-api.ts';
import {
  counterpartyCreateWithAuthorization,
  counterpartyRoleAddWithAuthorization,
  createPartyWithAuthorization,
} from '../../verticals/party-registry/src/api/party-command-client.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import type { StaffSession } from '../search-local/session.mts';
import { activateProduct } from '../search-local/storefront-setup.mts';
import type { StorefrontClient } from './config.mts';
import type { EdgeCaller } from './portal.mts';
import { askEdge } from './portal.mts';
import { OWNER_ACTOR, STOREFRONT_LOCALE, idempotencyKey, partyCommand, productFacts, reason } from './seed.mts';
import { publishAssortment, tenantContext } from './storefront.mts';
import { ownerCallContext } from '../search-local/session.mts';

/*
 * What the business-buyer check creates in the OntOS Demo tenant, as demo-owner through the owners' governed Actions
 * (the same chain the composed CI test commerce-search-b2b-discovery drives): two companies, each a Party Registry
 * organization registered as a CUSTOMER Counterparty of the B2B storefront's seller with an ACTIVE purchasing profile
 * and the provisioned administrator as its access administrator; a shared Product every company of the B2B storefront
 * may see and a private Product only company A may see, each made ACTIVE in Catalog and published by Assortment on
 * the B2B Channel. Grants are given and revoked by the administrator on the storefront API, as a shop would. Cleanup
 * retires the Products and archives the purchasing profiles; the Party and its Counterparty stay as inert records
 * named with the run word, like the staff proof's Party.
 */

const PHASE = 'storefront';
const PARTY_REGISTRY = 'party-registry';
const CUSTOMER_CONTEXT = 'commerce-customer-context';
const CATALOG = 'catalog';
const ASSORTMENT = 'assortment';
const SEARCH = 'commerce-search';
const COMPANY_NAME = 'Ratanová dílna';
const isoNow = Clock.currentTimeMillis.pipe(Effect.map((millis) => DateTime.formatIso(DateTime.makeUnsafe(millis))));

/** One business check run: its own id (every idempotency key and reason), demo-owner and the B2B storefront. */
export interface BusinessRun {
  readonly client: StorefrontClient;
  readonly runId: string;
  readonly session: StaffSession;
  /** The proof run's token: the words of everything the check names. */
  readonly token: string;
}

export interface SeededCompany {
  readonly counterpartyId: string;
  readonly profileRef: { readonly kind: 'COUNTERPARTY' } & Record<
    'moduleId' | 'resourceId' | 'resourceType' | 'tenantId',
    string
  >;
  readonly profileRevision: number;
}

const tenantRef = (run: BusinessRun, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: run.session.tenantId,
});

const counterpartyRef = (run: BusinessRun, counterpartyId: string) =>
  tenantRef(run, 'party.registry', 'party.registry.counterparty', counterpartyId);

/** Staff register company `label` as a CUSTOMER Counterparty, onboard its profile and name its administrator. */
export const onboardCompany = (run: BusinessRun, label: string, marker: string, administratorPrincipalId: string) =>
  Effect.gen(function* onboard() {
    const key = (step: string) => idempotencyKey(run, `company ${label} ${step}`);
    const evidenceRef = `${OWNER_ACTOR}/${marker}`;
    const provenance = {
      evidenceReference: evidenceRef,
      method: 'SIGNED_CONTRACT',
      reason: reason(run),
      source: OWNER_ACTOR,
    };
    const party = yield* governedAction({
      audience: PARTY_REGISTRY,
      candidate: {
        candidate: {
          businessName: `${COMPANY_NAME} ${marker}`,
          evidenceRefs: [],
          officialIdentifiers: [],
          partyType: 'ORGANIZATION',
          provenance: { method: 'manual', source: OWNER_ACTOR },
          subjectEvidence: [
            {
              basis: 'REVIEWED_DOCUMENT',
              evidenceRef,
              kind: 'ACTOR_ATTESTATION',
              observedSubject: 'ORGANIZATION',
              statement: 'Reviewed by the search DEV proof',
              subjectKey: `${OWNER_ACTOR}-${marker}`,
            },
          ],
          validFrom: yield* isoNow,
        },
      },
      execute: partyCommand(createPartyWithAuthorization),
      idempotencyKey: key('party'),
      phase: PHASE,
      schema: CreatePartyPayloadSchema,
      session: run.session,
      step: `company ${label} party`,
    });
    if (party.outcome !== 'CREATED') {
      return yield* stepFailed(PHASE, `company ${label} party`, 'CREATED', party.outcome);
    }
    const counterparty = yield* governedAction({
      audience: PARTY_REGISTRY,
      candidate: { partyRef: party.partyRef, provenance },
      execute: partyCommand(counterpartyCreateWithAuthorization),
      idempotencyKey: key('counterparty'),
      phase: PHASE,
      schema: CounterpartyCreatePayloadSchema,
      session: run.session,
      step: `company ${label} counterparty`,
    });
    // The Counterparty belongs to the seller demo-owner acts for; it must be the B2B storefront's seller.
    if (counterparty.legalEntityRef.resourceId !== run.client.sellingLegalEntityId) {
      return yield* stepFailed(PHASE, `company ${label} counterparty`, 'the B2B storefront seller', 'another seller');
    }
    const counterpartyId = counterparty.counterpartyRef.resourceId;
    yield* governedAction({
      audience: PARTY_REGISTRY,
      candidate: {
        counterpartyRef: counterparty.counterpartyRef,
        provenance,
        roleType: 'CUSTOMER',
        validFrom: yield* isoNow,
      },
      execute: partyCommand(counterpartyRoleAddWithAuthorization),
      idempotencyKey: key('customer role'),
      phase: PHASE,
      schema: CounterpartyRoleAddPayloadSchema,
      session: run.session,
      step: `company ${label} customer role`,
    });
    const profile = yield* governedAction({
      audience: CUSTOMER_CONTEXT,
      candidate: {
        effectiveAt: yield* isoNow,
        subject: {
          counterpartyRef: counterpartyRef(run, counterpartyId),
          kind: 'COUNTERPARTY',
          sellingLegalEntityRef: tenantRef(
            run,
            'core.identity',
            'core.identity.legal-entity',
            run.client.sellingLegalEntityId,
          ),
        },
        trigger: 'AUTHORIZED_ONBOARDING',
      },
      execute: executeCreateCounterpartyPurchasingProfileWithAuthorization,
      idempotencyKey: key('purchasing profile'),
      phase: PHASE,
      schema: CreateCounterpartyPurchasingProfilePayloadSchema,
      session: run.session,
      step: `company ${label} purchasing profile`,
    });
    if (profile.outcome !== 'PROFILE_CREATED' || profile.state !== 'ACTIVE') {
      return yield* stepFailed(PHASE, `company ${label} purchasing profile`, 'an ACTIVE new profile', profile.outcome);
    }
    const administrator = yield* governedAction({
      audience: CUSTOMER_CONTEXT,
      candidate: {
        counterpartyRef: counterpartyRef(run, counterpartyId),
        reason: reason(run),
        recipient: { principalId: administratorPrincipalId, tenantId: run.session.tenantId },
      },
      execute: executeBootstrapCounterpartyAccessAdministratorWithAuthorization,
      idempotencyKey: key('access administrator'),
      phase: PHASE,
      schema: BootstrapCounterpartyAccessAdministratorPayloadSchema,
      session: run.session,
      step: `company ${label} access administrator`,
    });
    if (administrator.outcome !== 'APPLIED') {
      return yield* stepFailed(PHASE, `company ${label} access administrator`, 'APPLIED', administrator.outcome);
    }
    return {
      counterpartyId,
      profileRef: { kind: 'COUNTERPARTY', ...profile.profileRef },
      profileRevision: profile.revision,
    } satisfies SeededCompany;
  });

export interface BusinessProduct {
  readonly name: string;
  readonly productId: string;
  readonly revision: Ref.Ref<number>;
}

/** Catalog: one Product whose storefront name carries `words`, made ACTIVE like the storefront proof's Product. */
export const createProduct = (run: BusinessRun, label: string, words: string, ordinal: number) =>
  Effect.gen(function* product() {
    const step = `${label} product`;
    const facts = productFacts(words, ordinal);
    const created = yield* governedAction({
      audience: CATALOG,
      candidate: {
        classification: { kind: 'INDEPENDENT_PRODUCT' },
        description: facts.description,
        name: facts.name,
        reason: reason(run),
      },
      execute: executeCreateProductWithAuthorization,
      idempotencyKey: idempotencyKey(run, step),
      phase: PHASE,
      schema: CreateProductPayloadSchema,
      session: run.session,
      step,
    });
    const { productRef } = created.product;
    if (productRef.tenantId !== run.session.tenantId) {
      return yield* stepFailed(PHASE, step, 'a Demo tenant Product', 'another tenant');
    }
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        evidenceRefs: [`${OWNER_ACTOR}:${run.runId}`],
        expectedRevision: 0,
        facts,
        locale: STOREFRONT_LOCALE,
        productRef,
        reason: reason(run),
      },
      execute: executeSetProductLocalizedFactsWithAuthorization,
      idempotencyKey: idempotencyKey(run, `${step} facts`),
      phase: PHASE,
      schema: SetProductLocalizedFactsPayloadSchema,
      session: run.session,
      step: `${step} facts`,
    });
    const revision = yield* Ref.make(created.product.revision);
    yield* activateProduct(run, { productId: productRef.resourceId, revision, step, variantId: created.variantId });
    return { name: facts.name, productId: productRef.resourceId, revision } satisfies BusinessProduct;
  });

const publishOne = (
  run: BusinessRun,
  apiKey: Redacted.Redacted,
  label: string,
  productId: string,
  counterpartyId?: string,
) =>
  publishAssortment(
    () =>
      governedAction({
        audience: ASSORTMENT,
        candidate: {
          effect: 'ALLOW',
          provenanceRef: `${OWNER_ACTOR}:${run.runId}`,
          purpose: 'VISIBILITY',
          reason: reason(run),
          selector: {
            kind: 'PRODUCT',
            productRef: tenantRef(run, 'commerce.catalog', 'commerce.catalog.product', productId),
          },
          stableCode: `${OWNER_ACTOR}-${productId}`,
        },
        context: tenantContext(run.session, apiKey, ASSORTMENT, `${label} rule`),
        execute: executeCreateRuleWithAuthorization,
        idempotencyKey: idempotencyKey(run, `${label} rule`),
        phase: PHASE,
        schema: CreateRulePayloadSchema,
        session: run.session,
        step: `${label} rule`,
      }),
    (rule) =>
      Effect.gen(function* bind() {
        return yield* governedAction({
          audience: ASSORTMENT,
          candidate: {
            audience:
              counterpartyId === undefined
                ? { kind: 'SHARED' }
                : {
                    kind: 'SUBJECT',
                    subject: { counterpartyRef: counterpartyRef(run, counterpartyId), kind: 'COUNTERPARTY' },
                  },
            commercialScope: {
              channelRef: tenantRef(run, 'commerce.channel', 'commerce.channel.channel', 'B2B'),
              commerceMarketRef: tenantRef(
                run,
                'commerce.market-catalog',
                'commerce.market-catalog.market',
                run.client.marketId,
              ),
              sellingLegalEntityRef: tenantRef(
                run,
                'core.identity',
                'core.identity.legal-entity',
                run.client.sellingLegalEntityId,
              ),
              storefrontRef: tenantRef(
                run,
                'commerce.storefront-registry',
                'commerce.storefront-registry.storefront-application',
                run.client.storefrontApplicationId,
              ),
            },
            effectiveFrom: yield* isoNow,
            provenanceRef: `${OWNER_ACTOR}:${run.runId}`,
            reason: reason(run),
            ruleRevisionRef: rule.initialRuleRevisionRef,
          },
          context: ownerCallContext(run.session, PHASE, `${label} binding`, ASSORTMENT),
          execute: executeCreateApplicabilityBindingWithAuthorization,
          idempotencyKey: idempotencyKey(run, `${label} binding`),
          phase: PHASE,
          schema: CreateApplicabilityBindingPayloadSchema,
          session: run.session,
          step: `${label} binding`,
        });
      }),
  );

/**
 * Assortment on the B2B Channel of the B2B storefront: the shared Product for every company (SHARED), the private
 * Product for company A only (its Counterparty as SUBJECT). Rules in the Tenant context of demo-owner's API key,
 * Bindings from demo-owner's session, as the storefront proof publishes its Product on B2C.
 */
export const publishForCompanies = (
  run: BusinessRun,
  apiKey: Redacted.Redacted,
  grants: readonly { readonly counterpartyId?: string; readonly label: string; readonly productId: string }[],
) =>
  Effect.gen(function* publishAll() {
    for (const { counterpartyId, label, productId } of grants) {
      yield* publishOne(run, apiKey, label, productId, counterpartyId);
    }
  });

/** Commerce Search: an explicit reconcile of the B2B slice, so the companies' indexes are built from what is enrolled. */
export const requestReconcile = (run: BusinessRun, languageTag: string) =>
  governedAction({
    audience: SEARCH,
    candidate: {
      kind: 'RECONCILE',
      languageTag,
      marketId: run.client.marketId,
      storefrontAppId: run.client.storefrontAppId,
    },
    execute: executeRequestSearchProjectionWorkWithAuthorization,
    idempotencyKey: idempotencyKey(run, 'company indexes reconcile'),
    phase: PHASE,
    schema: RequestSearchProjectionWorkPayloadSchema,
    session: run.session,
    step: 'company indexes reconcile',
  });

/** Cleanup: Catalog retires the Product, which ends its discovery everywhere. */
export const retireProduct = (run: BusinessRun, product: BusinessProduct) =>
  Effect.gen(function* retire() {
    return yield* governedAction({
      audience: CATALOG,
      candidate: {
        expectedRevision: yield* Ref.get(product.revision),
        productRef: tenantRef(run, 'commerce.catalog', 'commerce.catalog.product', product.productId),
        reason: reason(run),
      },
      execute: executeRetireProductWithAuthorization,
      idempotencyKey: idempotencyKey(run, `retire ${product.productId}`),
      phase: PHASE,
      schema: RetireProductPayloadSchema,
      session: run.session,
      step: `retire ${product.productId}`,
    });
  });

/** Cleanup: Customer Context archives the company's purchasing profile. */
export const archiveProfile = (run: BusinessRun, company: SeededCompany) =>
  Effect.gen(function* archive() {
    return yield* governedAction({
      audience: CUSTOMER_CONTEXT,
      candidate: {
        effectiveAt: yield* isoNow,
        expectedRevision: company.profileRevision,
        expectedState: 'ACTIVE',
        profileRef: company.profileRef,
        reason: reason(run),
      },
      execute: executeArchiveCustomerProfileWithAuthorization,
      idempotencyKey: idempotencyKey(run, `archive ${company.counterpartyId}`),
      phase: PHASE,
      schema: ArchiveCustomerProfilePayloadSchema,
      session: run.session,
      step: `archive ${company.counterpartyId}`,
    });
  });

const GrantAnswerSchema = Schema.Struct({
  grant: Schema.Struct({
    grantId: Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('CounterpartyAccessGrantId')),
    state: Schema.Literal('ACTIVE'),
  }),
  outcome: Schema.Literal('APPLIED'),
});

/** The administrator grants a buyer counterparty.profile.read for this storefront, on the storefront API. */
export const grantBuyer = (administrator: EdgeCaller, counterpartyId: string, principalId: string, key: string) =>
  askEdge(
    administrator,
    `/storefront/v1/counterparties/${counterpartyId}/access-grants`,
    { permission: 'counterparty.profile.read', principalId, scope: 'STOREFRONT' },
    { idempotencyKey: key, method: 'POST' },
  ).pipe(
    Effect.map((answer) => ({
      answer,
      grantId:
        answer.status === 201
          ? Schema.decodeUnknownOption(Schema.fromJsonString(GrantAnswerSchema))(answer.body).pipe(
              Option.map(({ grant }) => grant.grantId),
            )
          : Option.none<string>(),
    })),
  );

/** The administrator revokes that grant, on the storefront API. */
export const revokeBuyer = (administrator: EdgeCaller, counterpartyId: string, grantId: string, key: string) =>
  askEdge(administrator, `/storefront/v1/counterparties/${counterpartyId}/access-grants/${grantId}`, undefined, {
    idempotencyKey: key,
    method: 'DELETE',
  }).pipe(Effect.map((answer) => ({ answer, revoked: answer.status === 200 || answer.status === 204 })));
