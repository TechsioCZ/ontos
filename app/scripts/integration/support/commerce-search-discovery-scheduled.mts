import { randomUUID } from 'node:crypto';

import {
  executeCreateRuleRevisionWithAuthorization,
  executeReplaceApplicabilityBindingWithAuthorization,
} from '@app/assortment/api/client';
import { DateTime, Duration, Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import type { Statement } from 'effect/sql';

import { StorefrontProductSearchResponseSchema } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import {
  CreateRuleRevisionPayloadSchema,
  CreateRuleRevisionResultSchema,
} from '../../../verticals/assortment/shared/actions/create-rule-revision.ts';
import {
  ReplaceApplicabilityBindingPayloadSchema,
  ReplaceApplicabilityBindingResultSchema,
} from '../../../verticals/assortment/shared/actions/replace-applicability-binding.ts';
import { ASSORTMENT_CANONICAL_REFERENCES } from '../../../verticals/assortment/shared/domain/canonical-references.ts';
import { assortmentMeaningFingerprint } from '../../../verticals/assortment/shared/domain/policy-fingerprint.ts';
import { ACTION_GATEWAY_AUDIENCE as assortment } from '../../../verticals/assortment/src/api/action-gateway.ts';
import { discoveryRankingCorpus } from './commerce-search-discovery-expected.mts';
import { runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

/**
 * G4 #1700: Assortment schedules the end of a Product's Guest visibility for a later instant. The owner records the
 * change now, but until that instant the Product stays exactly where it was. Once the instant passes, the very next
 * storefront search no longer shows it, and every other hit keeps its place, with nothing in between: no message is
 * consumed and Search neither reseals nor rebuilds the serving lane. Time alone ends the positive use.
 *
 * Recording the change moves Assortment's policy generation past the lane's seal, so until a reseal Search decides
 * each page live and withholds what the page alone cannot attest: the total, counts and continuation (`fast-path.ts`
 * `release`, `filterReleasedPage`; #1700 G4-F05). The hits are what #1700 holds to the instant; a total, when one is
 * stated, must be the exact one.
 */
const locale = 'cs-CZ';
const productName = 'Potah desky';
const query = productName;
/** Enough for the two owner Actions and one search on a loaded CI host, short enough to wait for. */
const leadSeconds = 20;
/** Past the instant by more than any clock skew between the test and the owners on the same host. */
const margin = Duration.seconds(1);
const reason = 'D26 G4 scheduled end of Guest visibility';

interface Input {
  readonly admin: Statement.Constructor;
  readonly bearer: Redacted.Redacted;
  readonly commercialScope: (typeof ReplaceApplicabilityBindingPayloadSchema.Encoded)['proposedCommercialScope'];
  readonly compositionRevision: string;
  readonly d24BaseUrl: string;
  readonly languageTag: string;
  readonly legalEntityId: string;
  readonly marketId: string;
  readonly ownerBaseUrl: (owner: typeof assortment) => string | URL;
  readonly rankingProductIds: readonly string[];
  readonly signBuyer: (owner: typeof assortment, legalEntity: boolean) => Effect.Effect<Redacted.Redacted, unknown>;
  readonly storefrontAppId: string;
  readonly storefrontRegistrationId: string;
  readonly tenantId: string;
}

const failure = (why: string) => new Error(`D26 scheduled Assortment change: ${why}`);
const assortmentModuleId = 'commerce.assortment' as const;
const decodeProducts = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResponseSchema));
const routes = ['product-searches', 'searches', 'search-suggestions'] as const;
const [productRoute, fullRoute, suggestionRoute] = routes;

const exchange = Effect.fnUntraced(function* exchange(input: Input, route: (typeof routes)[number]) {
  const request = route === suggestionRoute ? { locale, query } : { limit: 24, locale, query };
  const response = yield* HttpBody.json(request).pipe(
    Effect.flatMap((body) =>
      HttpClient.post(`${input.d24BaseUrl}/storefront/v1/${route}`, {
        body,
        headers: {
          authorization: `Bearer ${Redacted.value(input.bearer)}`,
          'ontos-channel': 'B2C',
          'x-correlation-id': randomUUID(),
        },
      }),
    ),
    Effect.withTracerEnabled(false),
    Effect.mapError(() => failure(`${route} transport failure`)),
  );
  const text = yield* response.text.pipe(Effect.mapError(() => failure(`${route} unreadable`)));
  if (
    response.status !== 200 ||
    response.headers['cache-control'] !== 'no-store' ||
    response.headers['content-type']?.split(';')[0] !== 'application/json'
  ) {
    return yield* Effect.fail(failure(`${route} answered HTTP ${response.status}`));
  }
  return text;
});

/** A stated total is exact for the one complete page; a withheld one states nothing. */
const statesExactly = (total: number | undefined, count: number) => total === undefined || total === count;

/** The Product hits in order, on one page that holds every match, with the count when one is stated. */
const listing = Effect.fnUntraced(function* listing(input: Input) {
  const answer = Option.getOrUndefined(decodeProducts(yield* exchange(input, productRoute)));
  if (answer?.state !== 'results' || answer.nextCursor !== undefined) {
    return yield* Effect.fail(failure('the Product search is not one complete page of results'));
  }
  return { ids: answer.items.map(({ productId }) => productId), total: answer.total };
});

interface BindingRow {
  readonly bindingId: string;
  readonly bindingKind: 'SHARED';
  readonly channelResourceId: string;
  readonly effectiveFromMs: string;
  readonly latestRevision: number;
  readonly marketResourceId: string;
  readonly provenanceRef: string;
  readonly ruleRevisionId: string;
  readonly stableRuleId: string;
  readonly storefrontResourceId: string;
}

/** The one SHARED ALLOW Binding that admits the Product on this storefront's Market today. */
const currentAllow = Effect.fnUntraced(function* currentAllow(input: Input, productId: string) {
  const rows = yield* input.admin<BindingRow>`
    select b.applicability_binding_id::text as "bindingId", b.binding_kind as "bindingKind",
      b.channel_resource_id as "channelResourceId", b.market_resource_id as "marketResourceId",
      b.storefront_resource_id as "storefrontResourceId", b.rule_revision_id::text as "ruleRevisionId",
      r.stable_rule_id::text as "stableRuleId", b.provenance_ref as "provenanceRef",
      floor(extract(epoch from b.effective_from) * 1000)::bigint::text as "effectiveFromMs",
      (select max(x.revision_number) from assortment.assortment_rule_revisions x
        where x.tenant_id = r.tenant_id and x.stable_rule_id = r.stable_rule_id)::int as "latestRevision"
    from assortment.assortment_applicability_bindings b
    join assortment.assortment_rule_revisions r
      on r.tenant_id = b.tenant_id and r.rule_revision_id = b.rule_revision_id
    where b.tenant_id = ${input.tenantId} and b.legal_entity_id = ${input.legalEntityId}
      and b.binding_kind = 'SHARED' and b.channel_resource_id = 'B2C'
      and b.market_resource_id = ${input.marketId} and b.storefront_resource_id = ${input.storefrontRegistrationId}
      and r.purpose = 'VISIBILITY' and r.effect = 'ALLOW' and r.selector_kind = 'PRODUCT'
      and r.selector_target_resource_id = ${productId}
      and b.effective_from <= statement_timestamp()
      and not exists (
        select 1 from assortment.assortment_applicability_binding_end_facts e
        where e.tenant_id = b.tenant_id and e.legal_entity_id = b.legal_entity_id
          and e.applicability_binding_id = b.applicability_binding_id
      )
    limit 2
  `.pipe(Effect.mapError(() => failure('the Assortment Binding is unreadable')));
  const [binding, extra] = rows;
  if (binding === undefined || extra !== undefined) {
    return yield* Effect.fail(failure('the Product is not admitted by exactly one current SHARED ALLOW Binding'));
  }
  return binding;
});

/** The serving Czech Guest lane, as the projection revision Search answers from. */
const servingLane = (input: Input) =>
  input.admin<{ readonly revision: string }>`
    select l.lane_id::text || ':' || l.seal_revision::text || ':' || l.core_active_revision::text || ':' ||
      l.core_invalidation_revision::text as revision
    from commerce_search.discovery_slices s
    join commerce_search.slice_lanes l
      on l.tenant_id = s.tenant_id and l.slice_id = s.slice_id and l.lane_id = s.serving_lane_id
    where s.tenant_id = ${input.tenantId} and s.selling_legal_entity_id = ${input.legalEntityId}
      and s.storefront_app_id = ${input.storefrontAppId} and s.market_id = ${input.marketId}
      and s.language_tag = ${input.languageTag} and s.channel = 'B2C' and s.subject_class = 'GUEST'
      and s.state = 'ACTIVE' and l.state = 'SERVING'
    limit 2
  `.pipe(
    Effect.mapError(() => failure('the serving lane is unreadable')),
    Effect.flatMap((rows) =>
      rows.length === 1 && rows[0] !== undefined
        ? Effect.succeed(rows[0].revision)
        : Effect.fail(failure('the storefront has no single serving Guest lane')),
    ),
  );

/** Through the owner's own Actions: a DENY Revision, then the ALLOW Binding replaced by it from `at` on. */
const scheduleDeny = Effect.fnUntraced(function* scheduleDeny(
  input: Input,
  productId: string,
  binding: BindingRow,
  at: DateTime.Utc,
) {
  const { tenantId } = input;
  const invocation = Effect.fnUntraced(function* authorize(legalEntity: boolean) {
    const authorization = yield* input
      .signBuyer(assortment, legalEntity)
      .pipe(Effect.mapError(() => failure('buyer authorization unavailable')));
    const options = {
      baseUrl: input.ownerBaseUrl(assortment),
      compositionRevision: input.compositionRevision,
      idempotencyKey: randomUUID(),
    };
    return [Redacted.value(authorization), randomUUID(), options] as const;
  });
  const revisionPayload = yield* Schema.decodeEffect(CreateRuleRevisionPayloadSchema)({
    effect: 'DENY',
    expectedLatestRevision: binding.latestRevision,
    provenanceRef: binding.provenanceRef,
    purpose: 'VISIBILITY',
    reason,
    selector: {
      kind: 'PRODUCT',
      productRef: { ...ASSORTMENT_CANONICAL_REFERENCES.product, resourceId: productId, tenantId },
    },
    stableRuleRef: {
      moduleId: assortmentModuleId,
      resourceId: binding.stableRuleId,
      resourceType: 'commerce.assortment.stable-rule',
      tenantId,
    },
  });
  const revision = yield* runDiscoveryOwnerAction(
    'create-rule-revision',
    CreateRuleRevisionResultSchema,
    executeCreateRuleRevisionWithAuthorization(revisionPayload, ...(yield* invocation(false))),
  );
  if (
    !revision.created ||
    revision.revisionNumber !== binding.latestRevision + 1 ||
    revision.ruleRevisionRef.sourceRef.tenantId !== tenantId
  ) {
    return yield* Effect.fail(failure('Assortment did not record the DENY Revision'));
  }
  const effectiveAt = DateTime.formatIso(at);
  const replacementPayload = yield* Schema.decodeEffect(ReplaceApplicabilityBindingPayloadSchema)({
    effectiveAt,
    existingBindingRef: {
      moduleId: assortmentModuleId,
      resourceId: binding.bindingId,
      resourceType: 'commerce.assortment.applicability-binding',
      tenantId,
    },
    expectedExistingBasisFingerprint: assortmentMeaningFingerprint({
      bindingKind: binding.bindingKind,
      channelResourceId: binding.channelResourceId,
      customerGroupResourceId: null,
      effectiveFrom: DateTime.formatIso(DateTime.makeUnsafe(Number(binding.effectiveFromMs))),
      marketResourceId: binding.marketResourceId,
      ruleRevisionId: binding.ruleRevisionId,
      storefrontResourceId: binding.storefrontResourceId,
      subjectKind: null,
      subjectResourceId: null,
    }),
    proposedAudience: { kind: 'SHARED' },
    proposedCommercialScope: input.commercialScope,
    proposedEffectiveFrom: effectiveAt,
    proposedRuleRevisionRef: revision.ruleRevisionRef,
    provenanceRef: binding.provenanceRef,
    reason,
  });
  const replacement = yield* runDiscoveryOwnerAction(
    'replace-applicability-binding',
    ReplaceApplicabilityBindingResultSchema,
    executeReplaceApplicabilityBindingWithAuthorization(replacementPayload, ...(yield* invocation(true))),
  );
  if (
    !replacement.replaced ||
    replacement.endedBindingRef.tenantId !== tenantId ||
    replacement.endedBindingRef.resourceId !== binding.bindingId ||
    replacement.createdBindingRef.tenantId !== tenantId ||
    replacement.createdBindingRef.resourceId === binding.bindingId
  ) {
    return yield* Effect.fail(failure('Assortment did not schedule the replacement'));
  }
  return yield* Effect.void;
});

export const runDiscoveryScheduledChange = Effect.fnUntraced(function* runDiscoveryScheduledChange(input: Input) {
  const productId = input.rankingProductIds[discoveryRankingCorpus.products.indexOf(productName)];
  if (productId === undefined) {
    return yield* Effect.fail(failure(`missing the "${productName}" Product`));
  }
  const before = yield* listing(input);
  if (!before.ids.includes(productId) || !(yield* exchange(input, fullRoute)).includes(productId)) {
    return yield* Effect.fail(failure('the Product is not found before the change is scheduled'));
  }
  const lane = yield* servingLane(input);
  const binding = yield* currentAllow(input, productId);
  const at = DateTime.add(yield* DateTime.now, { seconds: leadSeconds });
  yield* scheduleDeny(input, productId, binding, at);

  // Recorded, not yet effective: the very same answer, observed before the instant.
  const pending = yield* listing(input);
  const observedAt = yield* DateTime.now;
  if (!DateTime.isLessThan(observedAt, at)) {
    return yield* Effect.fail(failure('the instant passed before the pending answer was observed; widen the lead'));
  }
  if (pending.ids.join('\n') !== before.ids.join('\n') || !statesExactly(pending.total, before.ids.length)) {
    return yield* Effect.fail(failure('the scheduled change took effect before its instant'));
  }

  // Only time passes. No Search worker runs here, and the lane check below holds Search to no reseal or rebuild.
  yield* Effect.sleep(Duration.sum(DateTime.distance(observedAt, at), margin));
  const after = yield* listing(input);
  const expected = before.ids.filter((id) => id !== productId);
  if (after.ids.join('\n') !== expected.join('\n')) {
    return yield* Effect.fail(
      failure('the next search after the instant still shows the Product or moved another hit'),
    );
  }
  if (!statesExactly(after.total, expected.length)) {
    return yield* Effect.fail(failure('the next search after the instant still counts the Product'));
  }
  for (const route of [fullRoute, suggestionRoute]) {
    if ((yield* exchange(input, route)).includes(productId)) {
      return yield* Effect.fail(failure(`${route} still shows the Product after the instant`));
    }
  }
  if ((yield* servingLane(input)) !== lane) {
    return yield* Effect.fail(
      failure('Search resealed or rebuilt the lane; the change must end the hit by time alone'),
    );
  }
  return { productId };
});
