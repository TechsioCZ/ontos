import { randomUUID } from 'node:crypto';

import { candidateDigestOf } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type {
  InventoryQualifiedContextRequest,
  InventoryQualifiedContextResponse,
} from '@app/commerce-customer-context-contracts/inventory-qualified-context';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { commitmentEvidencePortOf, heldReadMaterialOf } from '../../src/services/cart-commitment-evidence-port.ts';
import type { InventoryQualifiedContextCall } from '../../src/services/cart-commitment-evidence-port.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { unavailableHandoffPorts } from '../../src/services/cart-handoff-ports.ts';
import type { CartHandoffPortSet } from '../../src/services/cart-handoff-ports.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { contextRef, l1bHarness, l1bTestLive, noCart, principalA, variant } from '../support/cart-l1b-harness.ts';

/*
 * E29 #1996 (H5) against a real PostgreSQL: the Cart's commitment-evidence port is bound to Customer Context's published
 * `inventory-qualified-context` Read as a declared call. Customer Context is scripted ONLY at the published-client
 * boundary (the call outcome the Core SDK hands the Cart); the Cart service, its stored revisions and the frozen
 * submission are real. The handoff states a reference and never creates an approval, a commitment or a reservation
 * (#1906 rule 12).
 */

const harness = () =>
  l1bHarness({
    customerChange: makeCartCustomerChange,
    handoff: cartHandoffService,
    repeat: cartRepeatService,
    transfer: cartTransferService,
  });
type Harness = Effect.Success<ReturnType<typeof harness>>;

const authorized: Partial<CartHandoffPortSet> = {
  recipient: { verify: () => Effect.succeed({ status: 'AUTHORIZED' }) },
};
const TIME = '2026-12-21T10:00:00.000Z';

type CurrentSlice = Extract<
  InventoryQualifiedContextResponse,
  { readonly _tag: 'INVENTORY_QUALIFIED_CONTEXT_CURRENT' }
>;

const currentFor = (scope: CartScope, override: Partial<CurrentSlice> = {}): CurrentSlice => ({
  _tag: 'INVENTORY_QUALIFIED_CONTEXT_CURRENT',
  channel: scope.channelId,
  commerceMarketRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: scope.marketId,
    resourceType: 'commerce.market-catalog.market',
    tenantId: scope.tenantId,
  },
  customerConfigurationId: 'customer-configuration-1',
  evidenceRef: 'inventory-evidence-1',
  observedAt: '2026-12-21T09:59:00.000Z',
  sellingLegalEntityRef: {
    moduleId: 'core.identity',
    resourceId: scope.sellingLegalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId: scope.tenantId,
  },
  storefrontRef: { appId: scope.storefrontId, tenantId: scope.tenantId },
  tenantId: scope.tenantId,
  ...override,
});

const ok = (value: InventoryQualifiedContextResponse): CallOutcome<InventoryQualifiedContextResponse> => ({
  _tag: 'Ok',
  value,
});

/** What each producer answer must become for the Order commitment source. */
const rows = (scope: CartScope) =>
  [
    { answer: ok(currentFor(scope)), name: 'Current and bound to the scope', released: true },
    {
      answer: ok({
        _tag: 'INVENTORY_QUALIFIED_CONTEXT_UNAVAILABLE',
        reason: 'CUSTOMER_CONFIGURATION_OWNER_UNAVAILABLE',
        retryable: true,
      }),
      name: 'missing, stale or conflicting Customer Configuration',
      released: false,
    },
    {
      answer: ok({ _tag: 'INVENTORY_QUALIFIED_CONTEXT_REFUSED', reason: 'CONTEXT_NOT_AUTHORIZED' }),
      name: 'a context the producer does not authorize',
      released: false,
    },
    {
      answer: ok({ _tag: 'INVENTORY_QUALIFIED_CONTEXT_REFUSED', reason: 'CONTEXT_MISMATCH' }),
      name: 'a context for another purchase intent',
      released: false,
    },
    {
      answer: { _tag: 'Unavailable', reason: 'owner down', retryable: true } as const,
      name: 'an unreachable producer',
      released: false,
    },
    {
      answer: { _tag: 'Forbidden', reason: 'not admitted' } as const,
      name: 'a producer that does not admit the Cart',
      released: false,
    },
    {
      answer: ok(currentFor(scope, { tenantId: `${scope.tenantId}-foreign` })),
      name: 'a Current slice of a foreign Tenant',
      released: false,
    },
    {
      answer: ok(currentFor(scope, { channel: scope.channelId === 'B2C' ? 'B2B' : 'B2C' })),
      name: 'a Current slice of another Channel',
      released: false,
    },
    {
      answer: ok(
        currentFor(scope, {
          commerceMarketRef: {
            moduleId: 'commerce.market-catalog',
            resourceId: randomUUID(),
            resourceType: 'commerce.market-catalog.market',
            tenantId: scope.tenantId,
          },
        }),
      ),
      name: 'a Current slice of another Market',
      released: false,
    },
    {
      answer: ok(currentFor(scope, { storefrontRef: { appId: randomUUID(), tenantId: scope.tenantId } })),
      name: 'a Current slice of another Storefront',
      released: false,
    },
    {
      answer: ok(
        currentFor(scope, {
          sellingLegalEntityRef: {
            moduleId: 'core.identity',
            resourceId: randomUUID(),
            resourceType: 'core.identity.legal-entity',
            tenantId: scope.tenantId,
          },
        }),
      ),
      name: 'a Current slice of another selling company',
      released: false,
    },
  ] as const;

const holders = [
  { name: 'a Principal', scopeOf: (h: Harness) => h.principalScope(principalA) },
  {
    name: 'a Guest',
    // the references exactly as Customer Context issues them: a Guest whose references are not those is never vouched for
    scopeOf: (h: Harness): CartScope => {
      const base = h.guestScope(`ccc:guest-session:${randomUUID()}`);
      return {
        ...base,
        holder: {
          continuity: {
            guestEvidenceRef: `ccc:guest-evidence:${randomUUID()}`,
            guestSessionRef: `ccc:guest-session:${randomUUID()}`,
          },
          kind: 'GUEST',
        },
      };
    },
  },
] as const;

for (const holder of holders) {
  it.live(
    `releases the Order commitment context for ${holder.name} only on Current, scope-bound producer evidence and creates nothing (#1996)`,
    () =>
      Effect.gen(function* commitmentEvidence() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = holder.scopeOf(h);
        const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1.5'));
        yield* h.closeCart(principalA, scope, first.cartRef, first.revision);
        const closingRevision = first.revision + 1;
        yield* h.recordFinalSubmission({
          buyer: principalA,
          cartId: first.cartRef.resourceId,
          closingRevision,
          sourceRevision: first.revision,
          time: TIME,
        });
        const before = yield* h.revisionRows(first.cartRef.resourceId);
        const cartsBefore = yield* h.counts;
        const target = { cartRef: first.cartRef, revision: first.revision, submissionRef: 'submission-1' };
        const material = heldReadMaterialOf(scope, target);
        const digest = yield* candidateDigestOf(material);

        const contextFor = (call?: InventoryQualifiedContextCall, revision = first.revision) =>
          Effect.gen(function* ask() {
            // The Read asks the producer before the Cart's transaction opens, then hands the answer to the service.
            const evidence = yield* commitmentEvidencePortOf(call).issue({
              ...target,
              contextRef,
              revision,
              scope,
            });
            return yield* h.inHandoff(principalA, { ports: { ...unavailableHandoffPorts, ...authorized } }, (service) =>
              service.commitmentContext(
                { compositionRevision: 'rev-1', contextRef, scope },
                { ...target, revision },
                evidence,
              ),
            );
          });

        // the producer is asked for exactly the READ claim of the submitted revision, with the customer's own context
        const asked: InventoryQualifiedContextRequest[] = [];
        const ready = yield* contextFor((request) =>
          Effect.sync(() => {
            asked.push(request);
            return ok(currentFor(scope));
          }),
        );
        expect(asked).toHaveLength(1);
        expect(asked[0]?.contextRef).toBe(contextRef);
        expect(asked[0]?.request).toMatchObject({
          candidateDigest: digest,
          operation: 'READ',
          purpose: 'PURCHASE',
          scope: { holder: { kind: scope.holder.kind }, tenantId: scope.tenantId },
        });
        expect(ready).toMatchObject({
          context: {
            evidenceRef: 'inventory-evidence-1',
            kind: 'CONTEXT_READY',
            orderCommitmentTime: TIME,
            source: {
              creates: { approval: 'NONE', commitment: 'NONE', reservation: 'NONE' },
              revision: first.revision,
            },
            submissionRef: 'submission-1',
          },
        });

        for (const row of rows(scope)) {
          const answered = yield* contextFor(() => Effect.succeed(row.answer));
          expect(answered, row.name).toMatchObject({
            context: row.released
              ? { evidenceRef: 'inventory-evidence-1', kind: 'CONTEXT_READY' }
              : { code: 'COMMITMENT_EVIDENCE_UNAVAILABLE', kind: 'UNAVAILABLE' },
            kind: 'CONTEXT',
          });
        }
        // no producer call installed: the default stays unavailable
        expect((yield* contextFor()).kind).toBe('CONTEXT');
        expect(yield* contextFor()).toMatchObject({ context: { kind: 'UNAVAILABLE' } });
        // another revision than the frozen one is not found, whatever the producer says
        expect((yield* contextFor(() => Effect.succeed(ok(currentFor(scope))), closingRevision)).kind).toBe(
          'NOT_FOUND',
        );

        // the handoff created no approval, commitment, reservation, revision, Cart or candidate
        expect(yield* h.revisionRows(first.cartRef.resourceId)).toEqual(before);
        expect(yield* h.counts).toEqual(cartsBefore);
      }).pipe(Effect.provide(l1bTestLive), Effect.scoped),
  );
}
