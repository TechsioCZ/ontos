import { Data, DateTime, Effect, Schema } from 'effect';
import { AcceptedPurchaseSchema } from '../../shared/domain/accepted-purchase.ts';
import { expect, it } from 'effect-rstest';
import { orderCustomerHistory } from '../../src/services/order-customer-history.ts';
import { acceptedPurchase } from '../support/accepted-purchase.ts';

const record = (kind: 'GUEST' | 'RETAIL' | 'COUNTERPARTY') => {
  const purchase = acceptedPurchase(kind);
  return {
    acceptedAt: purchase.operationTime,
    bundle: { purchase },
    orderNumber: '0000000012',
    orderRef: {
      moduleId: 'commerce.order',
      resourceId: kind,
      resourceType: 'commerce.order.order',
      tenantId: purchase.tenantId,
    },
  } as const;
};
const retail = record('RETAIL');
const company = record('COUNTERPARTY');
const subject = { kind: 'RETAIL', legalEntityId: 'seller-1', profileId: 'profile-1', tenantId: 'tenant-1' } as const;
const business = { ...subject, counterpartyId: 'counterparty-1', kind: 'COUNTERPARTY' } as const;
const grant = {
  evidenceRef: 'decision-1',
  observedAt: DateTime.makeUnsafe('2026-01-02T00:00:00Z'),
  outcome: 'VISIBLE',
  scope: 'RETAIL',
  sourceRevision: 'revision-2',
  state: 'CUSTOMER_VISIBLE',
} as const;
const missing = { outcome: 'NOT_FOUND' };
const principal = '12345678-4321-4123-a123-123456789abc';

for (const outcome of ['MISSING', 'INDETERMINATE', 'CUSTOMER_HIDDEN', 'DENIED'] as const) {
  it.effect(`withholds all projections for ${outcome} even from the submitter`, () =>
    Effect.gen(function* withheld() {
      const history = orderCustomerHistory([retail], subject, principal, () => Effect.succeed({ outcome }));
      for (const view of ['LIST', 'ARCHIVE'] as const) {
        expect(yield* history.list(view, 0, 1)).toEqual({ count: 0, items: [] });
      }
      expect(yield* history.getForHistoryDetailAuthorization(retail.orderRef)).toEqual(missing);
      expect(yield* history.getCustomerFacingDetail(retail.orderRef)).toEqual(missing);
      expect(yield* history.getForRepeat(retail.orderRef)).toEqual(missing);
    }),
  );
}

it.effect('checks the exact context before consulting visibility and gates detail separately', () =>
  Effect.gen(function* detail() {
    const views: string[] = [];
    const history = orderCustomerHistory([record('GUEST'), company, retail], subject, principal, ({ view }) => {
      views.push(view);
      return Effect.succeed(view === 'DETAIL_AUTHORIZATION' ? grant : { outcome: 'DENIED' as const });
    });
    expect(yield* history.getCustomerFacingDetail(company.orderRef)).toEqual(missing);
    expect(yield* history.getCustomerFacingDetail({ ...retail.orderRef, tenantId: 'other' })).toEqual(missing);
    expect(yield* history.getCustomerFacingDetail(retail.orderRef)).toEqual(missing);
    expect(views).toEqual(['DETAIL_AUTHORIZATION', 'DETAIL']);
    for (const changed of [{ profileId: 'another' }, { legalEntityId: 'other' }, { tenantId: 'other' }]) {
      const foreign = orderCustomerHistory([retail], { ...subject, ...changed }, principal, () =>
        Effect.succeed(grant),
      );
      expect(yield* foreign.getForRepeat(retail.orderRef)).toEqual(missing);
    }
  }),
);

it.effect('matches original attribution for own orders and the exact company for all orders', () =>
  Effect.gen(function* counterparty() {
    for (const scope of ['OWN_ORDERS', 'ALL_COUNTERPARTY_ORDERS'] as const) {
      for (const viewer of [principal, 'another']) {
        const authorize = () => Effect.succeed({ ...grant, scope });
        const history = orderCustomerHistory([company, retail], business, viewer, authorize);
        const visible = viewer === principal || scope === 'ALL_COUNTERPARTY_ORDERS';
        expect((yield* history.list('ARCHIVE', 0, 1)).count).toBe(visible ? 1 : 0);
        expect((yield* history.getCustomerFacingDetail(company.orderRef)).outcome).toBe(
          visible ? 'FOUND' : 'NOT_FOUND',
        );
        const repeat = yield* history.getForRepeat(company.orderRef);
        expect(repeat.outcome).toBe(visible ? 'FOUND' : 'NOT_FOUND');
        if (visible) {
          expect(repeat).toMatchObject({ value: { subject: business, submittedByPrincipalId: principal } });
        }
        const foreign = orderCustomerHistory([company], { ...business, counterpartyId: 'other' }, viewer, authorize);
        expect((yield* foreign.list('LIST', 0, 1)).count).toBe(0);
      }
    }
  }),
);

class Unavailable extends Data.TaggedError('Unavailable') {}
it.effect('propagates unavailable owner reads', () =>
  Effect.gen(function* unavailable() {
    const history = orderCustomerHistory([retail], subject, principal, () => Effect.fail(new Unavailable()));
    expect(yield* Effect.flip(history.list('LIST', 0, 1))).toBeInstanceOf(Unavailable);
    expect(yield* Effect.flip(history.getForRepeat(retail.orderRef))).toBeInstanceOf(Unavailable);
  }),
);

const catalogRef = (type: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${type}`,
  tenantId: subject.tenantId,
});

it.effect('releases only the historical selection and requested measure for Cart', () =>
  Effect.gen(function* repeat() {
    const history = orderCustomerHistory([retail], subject, principal, () => Effect.succeed(grant));
    const { purchase } = retail.bundle;
    const [line] = purchase.lines;
    expect(yield* history.getForRepeat(retail.orderRef)).toEqual({
      outcome: 'FOUND',
      value: {
        acceptedAt: purchase.operationTime,
        displayLabel: retail.orderNumber,
        evidenceRef: grant.evidenceRef,
        freshness: { observedAt: grant.observedAt, sourceRevision: grant.sourceRevision, status: 'CURRENT' },
        lines: [
          {
            catalogSelection: {
              configuration: { kind: 'NONE' },
              productRef: catalogRef('product', line.product.id),
              variantKind: 'ATOMIC',
              variantRef: catalogRef('variant', line.variant.id),
            },
            requestedQuantity: { unitRef: catalogRef('unit', 'pcs'), value: '1' },
            sourceLineRef: 'line-1',
          },
        ],
        orderRef: retail.orderRef,
        subject,
        submittedByPrincipalId: principal,
      },
    });
  }),
);

it.effect('stops before protected detail when the owner cannot establish visibility', () =>
  Effect.gen(function* blockedDetail() {
    const views: string[] = [];
    const history = orderCustomerHistory([retail], subject, principal, ({ view }) => {
      views.push(view);
      return Effect.succeed(view === 'DETAIL_AUTHORIZATION' ? { outcome: 'INDETERMINATE' as const } : grant);
    });
    expect(yield* history.getCustomerFacingDetail(retail.orderRef)).toEqual(missing);
    expect(views).toEqual(['DETAIL_AUTHORIZATION']);
  }),
);

it.effect('preserves configured packaged set intent and its pinned revisions', () =>
  Effect.gen(function* configured() {
    const { purchase } = retail.bundle;
    const [line] = purchase.lines;
    const source = <K extends string>(kind: K, revision: number) => ({ ...line.product, id: kind, kind, revision });
    const definition = source('ConfigurationDefinition', 3);
    const configuredLine = {
      ...line,
      configuration: [
        { choiceKey: 'finish', definition, value: 'red' },
        { choiceKey: 'length', definition, unit: 'cm', value: '30' },
      ],
      packageOption: {
        content: source('PackageContent', 4),
        option: source('PackageOption', 2),
        quantity: '5',
        unit: 'pcs',
      },
      set: { components: [line], composition: source('SetComposition', 7) },
    } as const;
    const history = orderCustomerHistory(
      [
        {
          ...retail,
          bundle: {
            purchase: yield* Schema.decodeUnknownEffect(Schema.toType(AcceptedPurchaseSchema))({
              ...purchase,
              lines: [configuredLine],
            }),
          },
        },
      ],
      subject,
      principal,
      () => Effect.succeed(grant),
    );
    const contentRevision = { revision: '4', sourceRef: catalogRef('package-definition', 'PackageContent') };
    expect(yield* history.getForRepeat(retail.orderRef)).toMatchObject({
      outcome: 'FOUND',
      value: {
        lines: [
          {
            catalogSelection: {
              configuration: {
                definitionRevision: {
                  revision: '3',
                  sourceRef: catalogRef('configuration-definition', 'ConfigurationDefinition'),
                },
                kind: 'CONFIGURED',
                value: { finish: 'red', length: { unit: 'cm', value: '30' } },
              },
              packageOption: { contentRevision, packageOptionRef: catalogRef('package-option', 'PackageOption') },
              setCompositionRevision: { revision: '7', sourceRef: catalogRef('set-composition', 'SetComposition') },
              variantKind: 'SET',
            },
            requestedQuantity: { packageContentBasis: contentRevision, unitRef: catalogRef('unit', 'pcs'), value: '1' },
          },
        ],
      },
    });
  }),
);
