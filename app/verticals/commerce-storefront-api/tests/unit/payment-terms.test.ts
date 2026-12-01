import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type {
  StorefrontChangeChannelContext,
  StorefrontCustomerChannelContext,
} from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { channelOutboundTransport } from '../../api/ingress/channel-gateway.ts';
import { readPaymentTerms } from '../../api/ingress/payment-terms-read.ts';
import {
  clearRetailPaymentTermPreference,
  setRetailPaymentTermPreference,
} from '../../api/ingress/retail-payment-term-preference-changes.ts';

/*
 * The signed-in customer's current payment terms and preference (#1422, #1423, #332): Customer Context decides as the
 * customer, Payment Term Catalog only names what that answer holds, and one preference change is forwarded once.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const company = '22222222-2222-4222-8222-222222222222';
const profileId = '33333333-3333-4333-8333-333333333333';
const heldTerm = '44444444-4444-4444-8444-444444444444';
const retiredTerm = '55555555-5555-4555-8555-555555555555';
const revisionId = '66666666-6666-4666-8666-666666666666';
const ownerBase = 'https://owner.example.test/commerce-customer-context-api';
const catalogBase = 'https://catalog.example.test/payment-term-catalog-api';
const effectiveFrom = '2026-01-01T00:00:00.000Z';
const idempotencyKey = 'storefront preference intent #1';

const termRef = (resourceId: string) => ({
  moduleId: 'payment.term-catalog',
  resourceId,
  resourceType: 'payment.term-catalog.payment-term',
  tenantId,
});
const profileRef = {
  moduleId: 'commerce.customer-context',
  resourceId: profileId,
  resourceType: 'commerce.customer-context.retail-customer-profile',
  tenantId,
};

const entitlement = (resourceId: string) => ({
  effectiveFrom,
  entitlementRef: { resourceId: 'owner-internal-entitlement' },
  paymentTermRef: termRef(resourceId),
  semanticRevisionId: revisionId,
  status: 'ACTIVE',
});
const preference = { effectiveFrom, paymentTermRef: termRef(heldTerm) };
const ownerTerms = (held: readonly string[]) => ({
  _tag: 'CUSTOMER_PAYMENT_TERMS',
  currentEntitlements: held.map(entitlement),
  currentPreference: preference,
  state: { entitlements: [], preferences: [preference], profileRef, revision: 4 },
});

const provenance = {
  actionInvocationId: 'invocation-secret',
  actorPrincipalId: 'staff-secret',
  at: effectiveFrom,
  reason: 'internal',
};
const definition = (resourceId: string, semantics: Schema.JsonObject, retired: boolean) => ({
  code: 'TERM_CODE',
  compatibilityId: 'payment-term.v2',
  created: provenance,
  definitionRevisionId: revisionId,
  description: 'internal description',
  lifecycle: retired
    ? { effectiveFrom, effectiveTo: '2026-06-01T00:00:00.000Z', state: 'RETIRED' }
    : { effectiveFrom, effectiveTo: null, state: 'ACTIVE' },
  metadataRevision: 1,
  name: retired ? 'Ihned' : '30 dnů',
  paymentTermRef: termRef(resourceId),
  retired: retired ? provenance : null,
  semanticFingerprint: 'a'.repeat(64),
  semanticRevisionId: revisionId,
  semantics,
  updated: provenance,
});
const netDays = {
  calculationRuleVersion: 2,
  calendarRule: 'CALENDAR_DAYS',
  days: 30,
  dueDateAnchor: 'INVOICE_ISSUE_DATE',
  kind: 'NET_DAYS',
};
const immediate = { calculationRuleVersion: 2, calendarRule: 'NOT_APPLICABLE', kind: 'IMMEDIATE' };
const usable = {
  definition: definition(heldTerm, netDays, false),
  kind: 'USABLE',
  requestedPaymentTermRef: termRef(heldTerm),
};
const retired = {
  definition: definition(retiredTerm, immediate, true),
  kind: 'RETIRED',
  requestedPaymentTermRef: termRef(retiredTerm),
};
const catalogAnswer = (referenceOutcomes: readonly Schema.JsonObject[]) => ({
  /** The catalog's own page of the Tenant's terms; the edge must publish none of it. */
  current: [definition('77777777-7777-4777-8777-777777777777', netDays, false)],
  effectiveAt: effectiveFrom,
  observedAt: effectiveFrom,
  referenceOutcomes,
  truncated: false,
});

const decodeSentBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface OwnerCall {
  readonly authorization: string | null;
  readonly body: unknown;
  readonly idempotencyKey: string | null;
  readonly url: string;
}

const channelOf = (marks: string[]): StorefrontChangeChannelContext => {
  const delegation = (kind: string, baseUrl: string) => (audience: string) =>
    Effect.sync(() => {
      marks.push(`${kind}:${audience}`);
      return {
        apiBaseUrl: new URL(baseUrl),
        authorization: Redacted.make(`Bearer ${kind}-assertion`),
        compositionRevision: 'revision-1',
      };
    });
  return {
    change: { forwarding: Effect.sync(() => marks.push('forwarding')), idempotencyKey },
    channel: 'B2C',
    correlationId: 'support-42',
    customer: { delegate: delegation('customer', ownerBase) },
    delegate: delegation('workload', catalogBase),
    refuse: (cause) =>
      makeStorefrontProblem(cause, 'support-42').pipe(Effect.flatMap((problem) => Effect.fail(problem))),
    sellingLegalEntityId: company,
    startedAtMillis: 0,
    storefrontAppId: 'shop-cz',
    tenantId,
  };
};

/** Runs one request against scripted owners and records everything that reached them. */
const run = <Answer, Failure, Requirements>(
  request: (channel: StorefrontChangeChannelContext) => Effect.Effect<Answer, Failure, Requirements>,
  owner: (url: string) => Response,
) =>
  Effect.gen(function* runRequest() {
    const calls: OwnerCall[] = [];
    const marks: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const outbound = new Request(input, init);
      calls.push({
        authorization: outbound.headers.get('authorization'),
        body: decodeSentBody(await outbound.text()),
        idempotencyKey: outbound.headers.get('idempotency-key'),
        url: outbound.url,
      });
      return owner(outbound.url);
    };
    const result = yield* request(channelOf(marks)).pipe(
      Effect.match({ onFailure: (problem) => ({ problem }), onSuccess: (answer) => ({ answer }) }),
      Effect.provideContext(channelOutboundTransport),
      Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    );
    return { calls, marks, result };
  });

const owners =
  (held: Schema.JsonObject, catalog: () => Response = () => Response.json(catalogAnswer([usable, retired]))) =>
  (url: string) =>
    url.startsWith(ownerBase) ? Response.json(held) : catalog();

const readRetail = (channel: StorefrontCustomerChannelContext) =>
  readPaymentTerms(channel, (asOf) => ({
    asOf,
    authorizationSubject: { kind: 'RETAIL' },
    includeHistorical: false,
    profileRef: {
      ...profileRef,
      moduleId: 'commerce.customer-context',
      resourceType: 'commerce.customer-context.retail-customer-profile',
    },
  }));

const problem = (tag: string, status: number, facts: Readonly<Record<string, boolean | string>> = {}) =>
  Response.json(
    { _tag: tag, detail: 'refused', status, title: 'refused', type: 'https://ontos.dev/problems/owner', ...facts },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );

describe('current payment terms', () => {
  it.effect('asks the owner as the customer, then names exactly the held meanings as the workload', () =>
    Effect.gen(function* composes() {
      const { calls, marks, result } = yield* run(readRetail, owners(ownerTerms([heldTerm, retiredTerm])));
      expect(marks).toStrictEqual(['customer:commerce-customer-context', 'workload:payment-term-catalog']);
      expect(calls.map(({ authorization }) => authorization)).toStrictEqual([
        'Bearer customer-assertion',
        'Bearer workload-assertion',
      ]);
      expect(calls[1]?.url).toBe(`${catalogBase}/reads/current-payment-terms`);
      expect(calls[1]?.body).toMatchObject({
        limit: 2,
        references: [
          { expectedSemanticRevisionId: revisionId, paymentTermRef: termRef(heldTerm) },
          { expectedSemanticRevisionId: revisionId, paymentTermRef: termRef(retiredTerm) },
        ],
      });
      expect(result).toStrictEqual({
        answer: {
          preference: { effectiveFrom, paymentTermId: heldTerm },
          revision: 4,
          terms: [
            { days: 30, effectiveFrom, kind: 'NET_DAYS', name: '30 dnů', paymentTermId: heldTerm, state: 'ACTIVE' },
            { effectiveFrom, kind: 'IMMEDIATE', name: 'Ihned', paymentTermId: retiredTerm, state: 'RETIRED' },
          ],
        },
      });
    }),
  );

  it.effect('asks the catalog nothing when no term is held', () =>
    Effect.gen(function* noTerms() {
      const { marks, result } = yield* run(
        readRetail,
        owners({ _tag: 'CUSTOMER_PAYMENT_TERMS', currentEntitlements: [], state: { revision: 1 } }),
      );
      expect(marks).toStrictEqual(['customer:commerce-customer-context']);
      expect(result).toStrictEqual({ answer: { revision: 1, terms: [] } });
    }),
  );

  it.effect('answers a missing, mismatched or inactive profile alike and never asks the catalog', () =>
    Effect.gen(function* hidden() {
      for (const _tag of ['PROFILE_NOT_FOUND', 'BROKEN_CONFIGURATION']) {
        const { calls, result } = yield* run(readRetail, owners({ _tag, reason: 'owner fact' }));
        expect(result).toMatchObject({ problem: { code: 'CUSTOMER_DATA_NOT_FOUND' } });
        expect(calls).toHaveLength(1);
      }
      const refused = yield* run(readRetail, () => problem('CustomerPaymentTermEntitlementReadForbiddenProblem', 403));
      expect(refused.result).toMatchObject({ problem: { code: 'PROFILE_ACCESS_DENIED' } });
      expect(refused.calls).toHaveLength(1);
    }),
  );

  it.effect('is unavailable, never a shorter list, when the catalog cannot name one held term exactly', () =>
    Effect.gen(function* unnamed() {
      const outcomes = {
        'a legacy calculation rule': [
          {
            ...usable,
            definition: definition(
              heldTerm,
              {
                ...netDays,
                calculationRuleVersion: 1,
                calendarRule: 'CALENDAR_DAYS_UTC',
                dueDateAnchor: 'INVOICE_ISSUED_AT',
              },
              false,
            ),
          },
        ],
        'a missing term': [{ kind: 'MISSING', requestedPaymentTermRef: termRef(heldTerm) }],
        'an answer about another term': [retired],
        'no answer': [],
      };
      for (const [name, referenceOutcomes] of Object.entries(outcomes)) {
        const { result } = yield* run(
          readRetail,
          owners(ownerTerms([heldTerm]), () => Response.json(catalogAnswer(referenceOutcomes))),
        );
        expect(result, name).toMatchObject({ problem: { code: 'CUSTOMER_DATA_UNAVAILABLE' } });
      }
      const refused = yield* run(
        readRetail,
        owners(ownerTerms([heldTerm]), () => problem('CurrentPaymentTermsForbiddenProblem', 403)),
      );
      expect(refused.result).toMatchObject({ problem: { code: 'CUSTOMER_DATA_UNAVAILABLE' } });
    }),
  );
});

const ownerChange = () =>
  Response.json({ changed: true, state: { entitlements: [], preferences: [preference], profileRef, revision: 5 } });

const setPreference = (channel: StorefrontChangeChannelContext) =>
  setRetailPaymentTermPreference(
    { params: { profileId }, payload: { effectiveFrom, expectedRevision: 4, paymentTermId: heldTerm } },
    channel,
  );

describe('payment term preference', () => {
  it.effect('forwards each change once as the customer with the storefront key', () =>
    Effect.gen(function* forwards() {
      const set = yield* run(setPreference, ownerChange);
      expect(set.marks).toStrictEqual(['customer:commerce-customer-context', 'forwarding']);
      expect(set.calls).toStrictEqual([
        {
          authorization: 'Bearer customer-assertion',
          body: {
            change: { _tag: 'SET_PREFERENCE', effectiveFrom, paymentTermRef: termRef(heldTerm) },
            expectedRevision: 4,
            profileRef,
          },
          idempotencyKey,
          url: `${ownerBase}/commerce-customer-context/actions/change-retail-payment-term-preference`,
        },
      ]);
      expect(set.result).toStrictEqual({ answer: { changed: true, revision: 5 } });

      const cleared = yield* run(
        (channel) =>
          clearRetailPaymentTermPreference(
            { params: { profileId }, payload: { effectiveAt: effectiveFrom, expectedRevision: 5 } },
            channel,
          ),
        ownerChange,
      );
      expect(cleared.calls[0]?.body).toStrictEqual({
        change: { _tag: 'CLEAR_PREFERENCE', effectiveAt: effectiveFrom },
        expectedRevision: 5,
        profileRef,
      });
    }),
  );

  it.effect('keeps each owner refusal and never claims a rollback it cannot prove', () =>
    Effect.gen(function* refusals() {
      const cases = [
        ['ForbiddenProblem', 403, 'action_permission_denied', 'ACTION_PERMISSION_DENIED'],
        ['ConflictProblem', 409, 'PREFERENCE_CONFLICT', 'ACTION_REVISION_CONFLICT'],
        ['IneligibleProblem', 422, 'PAYMENT_TERM_NOT_ENTITLED', 'ACTION_INVALID_INPUT'],
        ['UnavailableProblem', 503, 'PERSISTENCE_UNAVAILABLE', 'ACTION_SERVICE_UNAVAILABLE'],
        ['UnavailableProblem', 503, 'OUTCOME_INDETERMINATE', 'ACTION_COMMIT_UNCONFIRMED'],
      ] as const;
      for (const [suffix, status, code, expected] of cases) {
        const facts = status === 503 ? { code, retryable: true } : { code };
        const { calls, result } = yield* run(setPreference, () =>
          problem(`ChangeRetailPaymentTermPreferenceAction${suffix}`, status, facts),
        );
        expect(result, code).toMatchObject({ problem: { code: expected } });
        expect(calls, code).toHaveLength(1);
      }
    }),
  );
});
