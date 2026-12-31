import { CatalogSelectionSchema } from '@app/catalog-selection-contracts';
import { CartAdditionSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Layer, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import type { CartChange } from '../../src/services/cart-candidate.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import type { CandidateRequest } from '../../src/services/cart-owner-ports.ts';
import { l1bHarness, l1bTestLive, noCart, principalA, productId } from '../support/cart-l1b-harness.ts';
import { answered, verdict } from '../support/cart-owner-fixtures.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1953 against a real PostgreSQL under the request role: the Cart adopts the Assortment Set decision. A Set is one
 * purchase occurrence pinned to one Set Composition Revision; Assortment states one PURCHASE verdict for it after it
 * judged the Set and every required component (its own conjunctive rule, proven over PostgreSQL by
 * assortment/tests/integration/purchase-evidence-set-postgres.test.ts), and the Cart writes no line for a component.
 * Assortment is scripted at the Cart's port of its published verification answer.
 */
const services = {
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
};
const componentVariantA = '77777777-7777-4777-8777-00000000000a';
const componentVariantB = '77777777-7777-4777-8777-00000000000b';
const setVariant = '66666666-6666-4666-8666-0000000000e1';
const compositionId = '16000000-0000-4000-8000-000000000001';

const ModeSchema = Schema.Literals(['ALL_ELIGIBLE', 'COMPONENT_INELIGIBLE', 'COMPONENT_INDETERMINATE']);
type Mode = typeof ModeSchema.Type;

const verdictOf = (mode: Mode, occurrenceId: string) => {
  if (mode === 'ALL_ELIGIBLE') {
    return verdict('ASSORTMENT', occurrenceId, 'CURRENT');
  }
  return mode === 'COMPONENT_INELIGIBLE'
    ? verdict('ASSORTMENT', occurrenceId, 'REJECTED', 'NOT_PURCHASABLE')
    : verdict('ASSORTMENT', occurrenceId, 'UNVERIFIABLE', 'EVIDENCE_INDETERMINATE');
};

/**
 * What Assortment states for the one Set occurrence once it judged the Set and its required components: the Cart
 * receives one verdict about the occurrence, never a list of components.
 */
const assortmentFor = (mode: Mode, asked: CandidateRequest[]): NonNullable<PortOverrides['assortment']> => ({
  decide: (request) => {
    asked.push(request);
    return Effect.succeed(answered(request.occurrences.map(({ occurrenceId }) => verdictOf(mode, occurrenceId))));
  },
});

const setHarness = () =>
  Effect.gen(function* makeSetHarness() {
    const h = yield* l1bHarness(services);
    yield* h.initialize;
    const ref = (resourceType: string, resourceId: string) => ({
      moduleId: 'commerce.catalog',
      resourceId,
      resourceType,
      tenantId: h.tenantId,
    });
    const selection = yield* Schema.decodeUnknownEffect(CatalogSelectionSchema)({
      productRef: ref('commerce.catalog.product', productId),
      setComposition: { resourceRef: ref('commerce.catalog.set-composition', compositionId), revision: 2 },
      variantRef: ref('commerce.catalog.variant', setVariant),
    });
    const addSet: CartChange = {
      additions: [
        yield* Schema.decodeUnknownEffect(CartAdditionSchema)({
          quantity: { amount: '2', unitRef: h.unit },
          selection,
        }),
      ],
      kind: 'ADD',
    };
    return { addSet, h, scope: h.principalScope(principalA) };
  });

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'adds a Set as one occurrence when Assortment states every required component allowed, and writes no line for a component (#1953 H5)',
    () =>
      Effect.gen(function* allEligible() {
        const { addSet, h, scope } = yield* setHarness();
        const asked: CandidateRequest[] = [];
        const added = yield* h.submit(principalA, scope, noCart, addSet, {
          assortment: assortmentFor('ALL_ELIGIBLE', asked),
        });
        expect(added).toMatchObject({ outcome: 'CREATED', revision: 1 });
        // Assortment was asked for exactly one occurrence, the pinned Set; the Cart names no component to it.
        expect(asked).toHaveLength(1);
        expect(asked[0]?.occurrences).toHaveLength(1);
        expect(asked[0]?.occurrences[0]?.selection).toMatchObject({
          setComposition: { resourceRef: { resourceId: compositionId }, revision: 2 },
          variantRef: { resourceId: setVariant },
        });
        const stored = JSON.stringify(yield* h.revisionRows(added.cartRef.resourceId));
        expect(stored).not.toContain(componentVariantA);
        expect(stored).not.toContain(componentVariantB);
        const view = yield* h.read(principalA, scope, { assortment: assortmentFor('ALL_ELIGIBLE', []) });
        expect(view.state === 'OPEN_CART' ? view.occurrences : []).toHaveLength(1);
        expect(view).toMatchObject({ readiness: { blockers: [], state: 'READY' }, state: 'OPEN_CART' });
      }),
  );

  suite.effect(
    'refuses a Set with one refused required component as ineligible, never as indeterminate, and writes nothing (#1953 H5)',
    () =>
      Effect.gen(function* componentRefused() {
        const { addSet, h, scope } = yield* setHarness();
        const refused = yield* h
          .submit(principalA, scope, noCart, addSet, { assortment: assortmentFor('COMPONENT_INELIGIBLE', []) })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({
          code: 'cart_change_rejected',
          verdicts: [expect.objectContaining({ outcome: 'REJECTED', owner: 'ASSORTMENT', reason: 'NOT_PURCHASABLE' })],
        });
        expect(JSON.stringify(refused)).not.toContain(componentVariantA);
        expect(yield* h.counts).toEqual({ carts: 0 });
        // An undecidable required component is a different answer: unverifiable, not a refusal and not an admission.
        const undecided = yield* h
          .submit(principalA, scope, noCart, addSet, { assortment: assortmentFor('COMPONENT_INDETERMINATE', []) })
          .pipe(Effect.flip);
        expect(undecided).toMatchObject({
          code: 'cart_change_unverifiable',
          verdicts: [expect.objectContaining({ outcome: 'UNVERIFIABLE', owner: 'ASSORTMENT' })],
        });
        expect(yield* h.counts).toEqual({ carts: 0 });
      }),
  );

  suite.effect(
    'keeps a held Set and blocks Checkout with a safe reason when a required component is refused later, and asks again at every read (#1953 B3)',
    () =>
      Effect.gen(function* componentRefusedLater() {
        const { addSet, h, scope } = yield* setHarness();
        yield* h.submit(principalA, scope, noCart, addSet, { assortment: assortmentFor('ALL_ELIGIBLE', []) });
        const asked: CandidateRequest[] = [];
        const blocked = yield* h.read(principalA, scope, { assortment: assortmentFor('COMPONENT_INELIGIBLE', asked) });
        expect(asked).toHaveLength(1);
        expect(blocked).toMatchObject({
          readiness: {
            blockers: [
              expect.objectContaining({ code: 'PURCHASE_ELIGIBILITY', outcome: 'REJECTED', owner: 'ASSORTMENT' }),
            ],
          },
          state: 'OPEN_CART',
        });
        // The Set stays as the customer chose it: one occurrence, not changed and not replaced by its components.
        expect(blocked.state === 'OPEN_CART' ? blocked.occurrences : []).toHaveLength(1);
        expect(JSON.stringify(blocked)).not.toContain(componentVariantA);
        // Once Assortment states the Set purchasable again the same Cart is ready: the check is made again, never remembered.
        const again = yield* h.read(principalA, scope, { assortment: assortmentFor('ALL_ELIGIBLE', asked) });
        expect(asked).toHaveLength(2);
        expect(again).toMatchObject({ readiness: { blockers: [], state: 'READY' } });
      }),
  );
});
