import { createHash, randomUUID } from 'node:crypto';

import { CartDraftSchema } from '@app/commerce-cart-contracts/domain/cart-draft';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { PreapprovalCartObservationRequestSchema } from '@app/commerce-cart-contracts/preapproval-cart-observation';
import { makeFinalCartCandidateWire } from '@app/commerce-cart-finalization-contracts/testing/final-cart-candidate';
import type { FinalCartCandidateRequest } from '@app/commerce-cart-finalization-contracts/final-cart-candidate';
import {
  defineDatabaseIdentityEnrollment,
  ReadHandlerNotFound,
  ReadPermissionDenied,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { Layer, Effect, Option, Schema } from 'effect';
import { WebCrypto } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { unavailableHandoffPorts } from '../../src/services/cart-handoff-ports.ts';
import { cartPopulationService } from '../../src/services/cart-population.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { finalCartCandidateService } from '../../src/services/final-cart-candidate.service.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { preapprovalCartObservationService } from '../../src/services/preapproval-cart-observation.service.ts';
import {
  contextRef,
  l1bHarness,
  l1bTestLive,
  legalEntityId,
  noCart,
  principalA,
  principalB,
  variant,
} from '../support/cart-l1b-harness.ts';
import { readyAnswer } from '../support/cart-owner-fixtures.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1929 (A5), the delta matrix of GOLD section D against the code at this HEAD, on a real PostgreSQL. The issue text
 * defines three rows and one rule, and each test below is named by its row:
 *
 *   KEPT      Cart Draft, revision and population (a signed-in Principal Cart)  -> "A5 D1"
 *   EXTENDED  the Principal-only identity, for a Guest, no invented Principal    -> "A5 D2"
 *   KEPT      Preapproval Cart Observation, decimal Quantity                      -> "A5 D3"
 *   KEPT      FINAL_CART_CANDIDATE.v1, exact binding and both recovery reads      -> "A5 D4"
 *   RULE      decimal Quantity/Unit stays exact for Guest, Retail and direct B2B  -> "A5 B3" (handoff to #2107, no Approval)
 *   RULE      population V1 vs V2 (V2: paged, includes Guest, generation-fenced)  -> "A5 B2"
 *
 * The limits 1,000 / 1,001 / exactly 2 MiB / above 2 MiB / a moved generation are proven once, in
 * cart-population-v2-postgres.test.ts (#1929 B2); row "A5 B2" here states the V1/V2 delta itself and does not repeat them.
 * The #2086 path is exercised only through its published reads; nothing of it is changed.
 */
const services = {
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
};
const harness = () => l1bHarness(services);
type Harness = Effect.Success<ReturnType<typeof harness>>;

const holders = {
  counterparty: (h: Harness): CartScope => h.principalScope(principalA, 'COUNTERPARTY'),
  guest: (h: Harness): CartScope => h.guestScope(`ccc:guest-session:${randomUUID()}`),
  retail: (h: Harness): CartScope => h.principalScope(principalA),
} as const;

const inPopulation = <Value, Failure>(
  h: Harness,
  read: (service: Effect.Success<ReturnType<typeof cartPopulationService>>) => Effect.Effect<Value, Failure>,
) =>
  h.database
    .transaction((transaction) => {
      const operational = h.operationScope(principalA, false);
      return installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => cartPopulationService(executor, operational)),
        Effect.flatMap(read),
      );
    })
    .pipe(Effect.provideService(WebCrypto.WebCrypto, globalThis.crypto));
const readV1 = (h: Harness) => inPopulation(h, (service) => service.readPopulation(h.tenantId));
const readV2 = (h: Harness) =>
  inPopulation(h, (service) =>
    service.readPopulationPage({ after: Option.none(), pageSize: Option.none(), tenantId: h.tenantId }),
  );

const decodeDrafts = (rows: readonly { readonly encoded_cart: unknown }[]) =>
  rows.map(({ encoded_cart }) => Schema.decodeUnknownSync(CartDraftSchema)(encoded_cart));

const trustedOf = (tenantId: string, principalId: string, correlation: string, withActor = false): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeSync(TrustedPrincipalContextSchema)({
        authBindingId: '10000000-0000-4000-8000-000000000001',
        authContextRef: correlation,
        authMethod: 'session',
        legalEntityId,
        principalId,
        tenantId,
      }),
      correlationId: correlation,
    },
    'c'.repeat(64),
    undefined,
    withActor ? { appId: 'commerce-order', buildMarker: 'test-build', principalId: randomUUID() } : undefined,
  );

const observationKeptScenario = Effect.gen(function* observationKept() {
  const h = yield* harness();
  yield* h.initialize;
  const retail = yield* h.submit(principalA, holders.retail(h), noCart, h.add(variant(1), '2.537'), {
    catalog: { prepare: ({ amount, selection }) => Effect.succeed(readyAnswer(selection, amount, '2.54')) },
  });
  const guest = yield* h.submit(principalA, holders.guest(h), noCart, h.add(variant(2), '1.5'));
  const observe = (principalId: string, ack: { readonly cartRef: typeof retail.cartRef }, revision: number) =>
    h.database.transaction((transaction) => {
      const operational = trustedOf(h.tenantId, principalId, 'matrix-observation');
      const request = Schema.decodeUnknownSync(PreapprovalCartObservationRequestSchema)({
        cartRef: ack.cartRef,
        revision,
      });
      return installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => preapprovalCartObservationService(executor, operational)),
        Effect.flatMap((service) => service.read(request)),
      );
    });
  const observed = yield* observe(principalA, retail, 1);
  expect(observed.cart.entries.map(({ quantity }) => quantity.amount)).toEqual(['2.537']);
  expect(observed.materialHash).toMatch(/^[0-9a-f]{64}$/u);
  expect(Schema.is(ReadPermissionDenied)(yield* observe(principalB, retail, 1).pipe(Effect.flip))).toBe(true);
  // a Guest Cart is no approval-specific buyer evidence: no Principal can observe it
  const refused = yield* observe(principalA, guest, 1).pipe(Effect.flip);
  expect(Schema.is(ReadHandlerNotFound)(refused) || Schema.is(ReadPermissionDenied)(refused)).toBe(true);
});

const finalCandidateKeptScenario = Effect.gen(function* finalCandidateKept() {
  const h = yield* harness();
  yield* h.initialize;
  const scope = holders.retail(h);
  const added = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '2.537'), {
    catalog: { prepare: ({ amount, selection }) => Effect.succeed(readyAnswer(selection, amount, '2.54')) },
  });
  yield* h.closeCart(principalA, scope, added.cartRef, added.revision);
  const rows = yield* h.revisionRows(added.cartRef.resourceId);
  const ids = yield* h.admin<{
    readonly revision_id: string;
    readonly revision_number: number;
  }>`select revision_id, revision_number::int as revision_number from commerce_cart.cart_revisions where tenant_id = ${h.tenantId} and cart_id = ${added.cartRef.resourceId} order by revision_number`;
  expect(rows.map(({ status }) => status)).toEqual(['OPEN', 'CLOSED']);
  const source =
    ids.find(({ revision_number }) => revision_number === 1) ?? (yield* Effect.die('The Cart holds a source revision'));
  const closing =
    ids.find(({ revision_number }) => revision_number === 2) ??
    (yield* Effect.die('The Cart holds a closing revision'));
  const candidateId = randomUUID();
  const wire = makeFinalCartCandidateWire({
    buyerPrincipalId: principalA,
    candidateHash: 'a'.repeat(64),
    candidateId,
    legalEntityId,
    tenantId: h.tenantId,
  });
  const [firstLine] = wire.pricing.decision.lines;
  const fixtureLine = firstLine ?? (yield* Effect.die('The candidate fixture holds one line'));
  const { candidateHash: _placeholder, ...material } = {
    ...wire,
    finalCartRevision: { cartRef: added.cartRef, revision: 2, revisionId: closing.revision_id },
    pricing: {
      ...wire.pricing,
      decision: {
        ...wire.pricing.decision,
        lines: [
          {
            ...fixtureLine,
            catalog: {
              ...fixtureLine.catalog,
              divisible: true,
              quantity: {
                ...fixtureLine.catalog.quantity,
                changed: true,
                notice: 'ROUNDED',
                requested: '2.537',
                resulting: '2.54',
                step: '0.01',
              },
            },
            pricingBasis: { ...fixtureLine.pricingBasis, quantity: '2.54' },
          },
        ],
      },
    },
    sourceCart: { cartRef: added.cartRef, revision: 1, revisionId: source.revision_id },
  };
  const materialJson = JSON.stringify(material);
  const candidateHash = createHash('sha256').update(materialJson).digest('hex');
  yield* h.admin.withTransaction(
    Effect.gen(function* recordCandidate() {
      yield* h.admin`alter table commerce_cart.final_cart_candidates disable trigger user`;
      yield* h.admin`insert into commerce_cart.final_cart_candidates
          (action_invocation_id, buyer_principal_id, candidate_hash, candidate_id, cart_id, encoded_candidate,
           final_revision_id, legal_entity_id, material_json, source_revision_id, tenant_id)
          values (${randomUUID()}, ${principalA}, ${candidateHash}, ${candidateId}, ${added.cartRef.resourceId},
            ${JSON.stringify({ ...material, candidateHash })}::jsonb, ${closing.revision_id}, ${legalEntityId}, ${materialJson}, ${source.revision_id}, ${h.tenantId})`;
      yield* h.admin`alter table commerce_cart.final_cart_candidates enable trigger user`;
    }),
  );
  const read = (principalId: string, withActor: boolean, request: FinalCartCandidateRequest) =>
    h.database.transaction((transaction) => {
      const operational = trustedOf(h.tenantId, principalId, 'matrix-final-candidate', withActor);
      return installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => finalCartCandidateService(executor, operational)),
        Effect.flatMap((service) => service.read(request)),
      );
    });
  const candidateRef = {
    moduleId: 'commerce.cart',
    resourceId: candidateId,
    resourceType: 'commerce.cart.final-cart-candidate',
    tenantId: h.tenantId,
  } as const;
  const byRecovery = yield* read(principalA, false, {
    recovery: {
      kind: 'SOURCE_CART_REVISION',
      sourceCart: { cartRef: added.cartRef, revision: 1, revisionId: source.revision_id },
    },
  });
  const byReference = yield* read(principalA, true, { candidateHash, candidateRef });
  expect(byRecovery).toEqual(byReference);
  expect(byRecovery.pricing.decision.lines[0]?.catalog.quantity.requested).toBe('2.537');
  expect(byRecovery.pricing.decision.lines[0]?.catalog.quantity.resulting).toBe('2.54');
  // the exact binding: the recorded buyer and the exact source and closing revisions, nobody else
  expect(byRecovery.sourceCart.revisionId).toBe(source.revision_id);
  expect(byRecovery.finalCartRevision.revisionId).toBe(closing.revision_id);
  expect(
    yield* read(principalB, false, {
      recovery: {
        kind: 'SOURCE_CART_REVISION',
        sourceCart: { cartRef: added.cartRef, revision: 1, revisionId: source.revision_id },
      },
    }).pipe(Effect.flip),
  ).toMatchObject({ code: 'cart_permission_denied' });
  // the closing revision is never taken for the source
  expect(
    yield* read(principalA, false, {
      recovery: {
        kind: 'SOURCE_CART_REVISION',
        sourceCart: { cartRef: added.cartRef, revision: 2, revisionId: closing.revision_id },
      },
    }).pipe(Effect.flip),
  ).toMatchObject({ code: expect.any(String) });
});

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'A5 D1 KEPT: Cart Draft, revisions and ADD/RETAIN of a signed-in Principal Cart keep their v1 meaning',
    () =>
      Effect.gen(function* draftKept() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = holders.retail(h);
        const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1.5'));
        const second = yield* h.submit(
          principalA,
          scope,
          { cartRef: first.cartRef, kind: 'OPEN_CART', revision: first.revision },
          h.add(variant(2), '2'),
        );
        expect([first.revision, second.revision]).toEqual([1, 2]);
        const drafts = decodeDrafts(yield* h.revisionRows(first.cartRef.resourceId));
        const one = drafts[0] ?? (yield* Effect.die('The Cart holds a first revision'));
        const two = drafts[1] ?? (yield* Effect.die('The Cart holds a second revision'));
        // v1 meaning: the Cart is held by exactly the Principal and its entries name that Principal
        for (const draft of [one, two]) {
          expect(draft.preparationPrincipalId).toBe(principalA);
          expect(draft.guestHolder).toBeUndefined();
          expect(draft.status).toBe('OPEN');
          expect(draft.entries.every(({ createdByPrincipalId }) => createdByPrincipalId === principalA)).toBe(true);
        }
        // RETAIN: the first occurrence keeps its identity and origin across revisions; ADD: the second carries revision 2
        const [kept, added] = two.entries;
        expect(kept?.selectionId).toBe(one.entries[0]?.selectionId);
        expect(kept?.originRevisionId).toBe(one.revisionRef.revisionId);
        expect(added?.originRevisionId).toBe(two.revisionRef.revisionId);
        // the population V1 states exactly what it holds, for the Principal
        const v1 = yield* readV1(h);
        expect(v1.protocol).toBe('CART_OPEN_SELECTION_POPULATION.v1');
        expect(v1.scope).toBe('TENANT_ALL_DURABLE_OPEN_PRINCIPAL_CART_SELECTIONS');
        expect(v1.entries.map(({ preparationPrincipalId }) => preparationPrincipalId)).toEqual([
          principalA,
          principalA,
        ]);
      }),
  );

  suite.effect(
    'A5 D2 EXTENDED: a Guest holds a Cart with no Principal, the Principal-only identity is not invented',
    () =>
      Effect.gen(function* guestExtended() {
        const h = yield* harness();
        yield* h.initialize;
        const retail = holders.retail(h);
        const guest = holders.guest(h);
        yield* h.submit(principalA, retail, noCart, h.add(variant(1), '1'));
        const ack = yield* h.submit(principalA, guest, noCart, h.add(variant(2), '1.5'));
        const [draft] = decodeDrafts(yield* h.revisionRows(ack.cartRef.resourceId));
        // no Principal anywhere in the stored revision: the Guest continuity is the holder
        expect(draft?.preparationPrincipalId).toBeUndefined();
        expect(draft?.guestHolder?.guestSessionRef).toBe(
          guest.holder.kind === 'GUEST' ? guest.holder.continuity.guestSessionRef : undefined,
        );
        expect(draft?.entries.every(({ createdByPrincipalId }) => createdByPrincipalId === undefined)).toBe(true);
        // the draft invariant refuses the invented mixture: both holders, and neither
        const stored = yield* Schema.encodeEffect(CartDraftSchema)(
          draft ?? (yield* Effect.die('The Guest Cart holds its first revision')),
        );
        const { guestHolder: _guest, ...withoutHolder } = stored;
        expect(
          Option.isNone(Schema.decodeUnknownOption(CartDraftSchema)({ ...stored, preparationPrincipalId: principalA })),
        ).toBe(true);
        expect(Option.isNone(Schema.decodeUnknownOption(CartDraftSchema)(withoutHolder))).toBe(true);
        // V1 names its own narrowing and keeps its meaning: Principal Carts only, so a Guest is not in it, never as "complete"
        const v1 = yield* readV1(h);
        expect(v1.scope).toBe('TENANT_ALL_DURABLE_OPEN_PRINCIPAL_CART_SELECTIONS');
        expect(v1.entries).toHaveLength(1);
        // V2 carries the Guest with its holder kind, no Principal and no session secret
        const v2 = yield* readV2(h);
        const guestEntries = v2.entries.filter(({ holder }) => holder.kind === 'GUEST');
        expect(guestEntries).toHaveLength(1);
        expect(guestEntries.every((entry) => Option.isNone(entry.createdByPrincipalId))).toBe(true);
        expect(JSON.stringify(v2)).not.toContain('guest-session');
        expect(v2.entries).toHaveLength(2);
      }),
  );

  suite.effect(
    'A5 B2 RULE: population V1 stays Principal-only, V2 is paged, includes Guest and is generation-fenced',
    () =>
      Effect.gen(function* populationDelta() {
        const h = yield* harness();
        yield* h.initialize;
        const retail = yield* h.submit(principalA, holders.retail(h), noCart, h.add(variant(1), '1.5'));
        yield* h.submit(principalA, holders.guest(h), noCart, h.add(variant(2), '0.25'));
        const v1 = yield* readV1(h);
        const v2 = yield* readV2(h);
        // the two reads of one snapshot name the same generation, and V2 is a superset of V1
        expect(v2.generation).toBe(v1.generation);
        expect(v1.entries).toHaveLength(1);
        expect(v2.entries).toHaveLength(2);
        expect(Option.isNone(v2.next)).toBe(true);
        // a change moves the generation of both
        yield* h.submit(
          principalA,
          holders.retail(h),
          { cartRef: retail.cartRef, kind: 'OPEN_CART', revision: retail.revision },
          h.add(variant(3), '1'),
        );
        const after = yield* readV2(h);
        expect(after.generation).not.toBe(v2.generation);
      }),
  );

  suite.effect(
    'A5 D3 KEPT: the Preapproval Cart Observation keeps the exact decimal request and is no Guest approval',
    () => observationKeptScenario,
  );

  suite.effect(
    'A5 D4 KEPT: FINAL_CART_CANDIDATE.v1 keeps its exact binding and both recovery reads with a decimal Quantity',
    () => finalCandidateKeptScenario,
  );

  for (const [name, scopeOf] of Object.entries(holders)) {
    suite.effect(
      `A5 B3 RULE: a ${name} intent with a decimal Quantity reaches the direct-path output exactly, with no Approval and no Principal stand-in`,
      () =>
        Effect.gen(function* decimalDownstream() {
          const h = yield* harness();
          yield* h.initialize;
          const scope = scopeOf(h);
          const ack = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1.5'));
          yield* h.closeCart(principalA, scope, ack.cartRef, ack.revision);
          yield* h.recordFinalSubmission({
            buyer: principalA,
            cartId: ack.cartRef.resourceId,
            closingRevision: ack.revision + 1,
            sourceRevision: ack.revision,
            time: '2026-12-21T10:00:00.000Z',
          });
          const given = yield* h.inHandoff(
            principalA,
            {
              ports: {
                ...unavailableHandoffPorts,
                recipient: { verify: () => Effect.succeed({ status: 'AUTHORIZED' }) },
              },
            },
            (service) =>
              service.directPathOutput(
                { compositionRevision: 'rev-1', contextRef, scope },
                { cartRef: ack.cartRef, closingRevision: ack.revision + 1, sourceRevision: ack.revision },
              ),
          );
          expect(given.kind).toBe('OUTPUT');
          if (given.kind !== 'OUTPUT') {
            return;
          }
          expect(given.output.occurrences.map(({ requested }) => requested.amount)).toEqual(['1.5']);
          const wire = JSON.stringify(given.output);
          expect(wire).not.toMatch(/approval/iu);
          expect(wire).not.toContain('guest-session');
          expect(wire).not.toContain(principalA);
          // nothing was created by handing it over: still the two revisions of the close
          expect((yield* h.revisionRows(ack.cartRef.resourceId)).map(({ status }) => status)).toEqual([
            'OPEN',
            'CLOSED',
          ]);
        }),
    );
  }
});
