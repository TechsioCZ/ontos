import {
  MerchandiseOrderErpConflictProblemSchema,
  OrderErpConflictCodeSchema,
  RecordOrderErpImportPayloadSchema,
} from '@app/merchandise/contracts/record-order-erp-import';
import type { OrderErpConflictCode } from '@app/merchandise/contracts/record-order-erp-import';
import { RecordOrderErpImportActionNotFoundProblemSchema } from '@app/merchandise/apis/record-order-erp-import-action';
import { moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';
import { SYMMY_REST_PREFIX } from '@app/shared-contracts/symmy';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { HttpApi } from '@modern-js/bff-effect/effect-client';
import { dispatchEffectBffRequest } from '@modern-js/bff-effect/effect-edge';
import { DateTime, Effect, Layer, Match, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { SymmyIngressAuthenticationLive, SymmyIngressDefectLive } from '../../api/index.ts';
import { symmyUnavailableProblem } from '../../api/symmy/contract.ts';
import { symmyDemoCatalogOwnerOperation } from '../../api/symmy/demo-catalog.ts';
import { symmyDemoOrderErpImportOwnerOperation } from '../../api/symmy/demo-order-erp-import.ts';
import { symmyDocumentedRoutes } from '../../api/symmy/docs.ts';
import {
  SymmyHostMountLive,
  SymmyIngress,
  SymmyIngressHandlersLive,
  SymmyIngressSchemaErrorLive,
  SymmyIngressTransportLive,
} from '../../api/symmy/transport.ts';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { ShellAuthenticationApi } from '../../shared/api.ts';

const host = 'https://shell.example.test';
const validKey = 'fedcba9876543210fedcba9876543210';
const revision = 'fixture-approved-revision';
const orderId = '00000000-0000-4000-8000-0000000000a1';
const statePath = `/api/symmy/v1/orders/${orderId}/erp-state`;
const importPath = `/api/symmy/v1/orders/${orderId}/erp-import`;
const documentPath = `/api/symmy/v1/orders/${orderId}/erp-documents`;
const ownerActionUrl =
  'https://symmy-owner-relay.invalid/module-api/merchandise/fixture-build/merchandise-api/merchandise/actions/record-order-erp-import';
const decodeRoute = Schema.decodeUnknownSync(SymmyRouteContextResponseSchema);
const enrolledRoute = {
  allowedOwnerOperations: [symmyDemoOrderErpImportOwnerOperation],
  issuerId: 'issuer-one',
  legalEntityId: '22222222-2222-4222-8222-222222222222',
  mappingVersion: '1',
  routeId: '70000000-0000-4000-8000-000000000001',
  routeRevision: '1',
  sourceEntityKind: 'PRODUCT',
  sourceMappingVersion: '1',
  sourceNamespace: 'orders',
  sourceRouteId: '70000000-0000-4000-8000-000000000001',
  sourceRouteRevision: '1',
  tenantId: '11111111-1111-4111-8111-111111111111',
} as const;
const erpDocument = { id: '2A00000101', number: 'OPP-47/2025' } as const;
const shipped = symmyDocumentedRoutes.demoOrderErpState.requestExamples.shipped.value;
const paid = symmyDocumentedRoutes.demoOrderErpState.requestExamples.paid.value;

type OwnerPayload = typeof RecordOrderErpImportPayloadSchema.Type;
interface OwnerCall {
  readonly authorization: string | null;
  readonly idempotencyKey: string | null;
  readonly payload: OwnerPayload;
  readonly url: string;
}
/** The owner's answer to its `call`-th request (0-based). */
type OwnerAnswer = (payload: OwnerPayload, call: number) => Response;
interface OwnerOperation {
  readonly entrypointKey: string;
  readonly moduleId: string;
  readonly schemaVersion: string;
}
type JsonBody = typeof Schema.Json.Type;

const decodeOwnerPayload = Schema.decodeUnknownSync(RecordOrderErpImportPayloadSchema);
const decodeAnswerBody = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
/** The state report a call carried, or `null` for an import report. */
const reportOf = ({ command }: OwnerPayload) =>
  Match.value(command.result).pipe(
    Match.tagsExhaustive({
      DocumentFiled: () => null,
      Imported: () => null,
      Rejected: () => null,
      StateReported: (report) => report,
    }),
  );
/** The document a call filed, or `null` for any other report. */
const filedOf = ({ command }: OwnerPayload) =>
  Match.value(command.result).pipe(
    Match.tagsExhaustive({
      DocumentFiled: ({ document, file }) => ({ document, file }),
      Imported: () => null,
      Rejected: () => null,
      StateReported: () => null,
    }),
  );
const applied = (erpState: { readonly outcome: string; readonly paymentStatus?: string; readonly status: string }) =>
  Response.json({ entityIds: [orderId], erpState, revision: 42 });
/** What the Merchandise owner answers for each rule an ERP report breaks. */
const ownerRefusals = {
  order_erp_already_imported:
    'The order is already imported as ERP document OPP-47/2025 and cannot be reported again as ERP document OPP-48/2025.',
  order_erp_cancel_after_shipped:
    'The ERP reports status CANCELLED but the order is already SHIPPED; a shipped order cannot be cancelled.',
  order_erp_company_not_approved:
    'The company of the order is not approved for ERP export; the order takes no ERP report.',
  order_erp_currency_mismatch: 'The ERP payment is in EUR but the order is in CZK.',
  order_erp_document_id_mismatch: 'ERP document OPP-47/2025 was reported with ERP id 2A00000101, not 2A00000102.',
  order_erp_document_mismatch: 'The order was imported as ERP document OPP-47/2025, not OPP-48/2025.',
  order_erp_documents_limit: 'The order already holds 50 ERP documents; another document is refused.',
  order_erp_not_imported: 'The order has not been reported as imported yet; report its import first.',
  order_erp_observed_at_conflict:
    'A report observed at 2026-12-18T09:00:00.000Z is already stored with different content; send a new observedAt.',
  order_erp_order_cancelled: 'The order is CANCELLED and stays cancelled; the ERP reports status CONFIRMED.',
  order_erp_paid_amount_decreased:
    'The ERP reports paidMinor 10000, lower than the paidMinor 70701 already reported; a paid amount never decreases.',
  order_erp_payment_cancelled_order:
    'The ERP reports paidMinor 70701 of the 70701 order total but the order is CANCELLED; a cancelled order never becomes paid.',
  order_erp_payment_card: 'The order is paid by card through the payment gateway, so the ERP payment is not recorded.',
  order_erp_payment_missing:
    'The order has no bank transfer, cash on delivery or cash at the store payment, so the ERP payment cannot be recorded.',
  order_erp_payment_unconfirmed:
    'The card payment has not been confirmed by Comgate; the order is not available for ERP import.',
  order_erp_shipping_unconfirmed:
    'The shipping price has not been confirmed; the order is not available for ERP import.',
  order_erp_state_missing:
    'The order has no ERP state reported yet; report its erp-state before sending its documents.',
  order_erp_status_backwards:
    'The ERP reports status CONFIRMED but the order is already SHIPPED; the status never moves back.',
  order_erp_test_order:
    'The order is a write-verification test order, which the ERP may only cancel; it reports status SHIPPED.',
} satisfies Record<OrderErpConflictCode, string>;
const refusalCodes = OrderErpConflictCodeSchema.literals;
const refusalProblem = (code: OrderErpConflictCode) =>
  MerchandiseOrderErpConflictProblemSchema.make({
    code,
    detail: ownerRefusals[code],
    status: 409,
    title: 'Order ERP report conflict',
    type: 'https://ontos.dev/problems/order-erp-conflict',
  });
const conflict = (code: OrderErpConflictCode) =>
  Response.json(refusalProblem(code), { headers: { 'content-type': 'application/problem+json' }, status: 409 });

/**
 * The real Symmy HTTP mount, admission middleware, route handler and owner client; only the API-key admission and the
 * Merchandise owner behind the native relay are stand-ins, the owner answering with `answer` and recording each call.
 */
const start = (
  answer: OwnerAnswer,
  allowedOwnerOperations: readonly OwnerOperation[] = enrolledRoute.allowedOwnerOperations,
) => {
  const route = decodeRoute({ ...enrolledRoute, allowedOwnerOperations });
  const calls: OwnerCall[] = [];
  const ownerFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const payload = decodeOwnerPayload(await request.json());
    const call = calls.length;
    calls.push({
      authorization: request.headers.get('authorization'),
      idempotencyKey: request.headers.get('idempotency-key'),
      payload,
      url: request.url,
    });
    return answer(payload, call);
  };
  const ingress = Layer.succeed(SymmyIngress, {
    admit: (key) =>
      key === validKey
        ? Effect.succeed({
            acquireOwnerAssertion: ({ audience }) =>
              Effect.succeed({
                apiBaseUrl: moduleReleaseApiBaseUrl(audience, 'fixture-build'),
                assertion: Redacted.make('fresh-company-assertion'),
                compositionRevision: revision,
              }),
            acquireRouteAssertion: () =>
              Effect.succeed({
                apiBaseUrl: moduleReleaseApiBaseUrl('symmy-integration', 'fixture-build'),
                assertion: Redacted.make('route-assertion'),
                compositionRevision: revision,
                route,
              }),
            apiBaseUrl: moduleReleaseApiBaseUrl('symmy-integration', 'fixture-build'),
            assertion: Redacted.make('admission-assertion'),
            compositionRevision: revision,
          })
        : Effect.fail(symmyUnavailableProblem),
    dispatch: {
      apply: () => Effect.fail(symmyUnavailableProblem),
      poll: () => Effect.fail(symmyUnavailableProblem),
      read: () => Effect.fail(symmyUnavailableProblem),
      submit: () => Effect.fail(symmyUnavailableProblem),
    },
  });
  const api = HttpApi.make(ShellAuthenticationApi.identifier).add(ShellAuthenticationApi.groups.symmy);
  const runtime = assembleEffectBffRuntime({
    api,
    handlers: SymmyIngressHandlersLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          SymmyIngressAuthenticationLive.pipe(Layer.provideMerge(ingress)),
          SymmyIngressSchemaErrorLive,
          SymmyIngressDefectLive,
          Layer.succeed(FetchHttpClient.Fetch, ownerFetch),
          SecureRandom.layerWebCrypto,
        ),
      ),
    ),
    transport: SymmyIngressTransportLive.pipe(Layer.provide(SymmyHostMountLive)),
  }).createHandler({ dataPlatform: { batch: { enabled: false }, enabled: false } });
  const post = (path: string, body: JsonBody, idempotencyKey: string) =>
    Effect.promise(async () => {
      const response = await dispatchEffectBffRequest(
        (request) => runtime.handler(request),
        new Request(host + path, {
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey, 'x-api-key': validKey },
          method: 'POST',
        }),
        { prefix: SYMMY_REST_PREFIX },
      );
      return { body: decodeAnswerBody(await response.json()), status: response.status };
    });
  return Effect.acquireRelease(Effect.succeed({ calls, post }), () => Effect.promise(runtime.dispose));
};

it.effect('a state report reaches the owner as StateReported and answers what the owner did', () =>
  Effect.gen(function* report() {
    const server = yield* start(() => applied({ outcome: 'applied', paymentStatus: 'UNPAID', status: 'SHIPPED' }));
    const answer = yield* server.post(statePath, shipped, 'erp-state-2A00000101-7');
    expect(answer).toEqual({
      body: {
        orderId,
        outcome: 'applied',
        ownerModuleId: 'demo.merchandise',
        paymentStatus: 'UNPAID',
        revision: 42,
        status: 'SHIPPED',
      },
      status: 200,
    });
    const [call] = server.calls;
    expect(call?.url).toBe(ownerActionUrl);
    expect(call?.authorization).toBe('Bearer fresh-company-assertion');
    expect(call?.idempotencyKey).toHaveLength(64);
    expect(call?.payload).toEqual({
      command: {
        _tag: 'RecordOrderErpImport',
        orderId,
        result: {
          _tag: 'StateReported',
          abraStatus: 'Expedováno',
          erpDocument,
          observedAt: DateTime.makeUnsafe('2026-12-18T08:00:00Z'),
          shipments: [
            {
              carrier: 'PPL',
              trackingNumber: '40512345678',
              trackingUrl: 'https://www.ppl.cz/vyhledat-zasilku?shipmentId=40512345678',
            },
          ],
          status: 'SHIPPED',
        },
      },
      expectedRevision: 0,
    });
  }),
);

it.effect(
  'the paid amount ABRA reports reaches the owner whole; an order without payment answers no payment status',
  () =>
    Effect.gen(function* payment() {
      const server = yield* start((payload) =>
        reportOf(payload)?.payment === undefined
          ? applied({ outcome: 'applied', status: 'SHIPPED' })
          : applied({ outcome: 'applied', paymentStatus: 'PAID', status: 'CONFIRMED' }),
      );
      const paidAnswer = yield* server.post(statePath, paid, 'erp-state-paid');
      expect(paidAnswer.body).toMatchObject({ outcome: 'applied', paymentStatus: 'PAID', status: 'CONFIRMED' });
      const [first] = server.calls.map(({ payload }) => reportOf(payload));
      expect(first?.payment).toEqual({
        currencyCode: 'CZK',
        documentNumber: 'ZF-3/2025',
        paidAt: DateTime.makeUnsafe('2026-12-18T07:00:00Z'),
        paidMinor: 65_701,
      });
      // A report without `payment` asks the owner for no payment change; a document alone is not a payment.
      const documents = [{ kind: 'DEPOSIT_INVOICE', number: 'ZF-3/2025', totalMinor: 65_701 }];
      const invoiced = yield* server.post(
        statePath,
        { documents, erpDocument, observedAt: '2026-12-18T09:00:00Z' },
        'erp-state-documents',
      );
      expect(invoiced.status).toBe(200);
      expect(invoiced.body).not.toHaveProperty('paymentStatus');
      const [, second] = server.calls.map(({ payload }) => reportOf(payload));
      expect([second?.payment, second?.documents]).toEqual([undefined, documents]);
    }),
);

it.effect('shipments are sent as the whole set, an empty list clears it and a missing list is not sent', () =>
  Effect.gen(function* shipments() {
    const server = yield* start(() => applied({ outcome: 'applied', paymentStatus: 'UNPAID', status: 'SHIPPED' }));
    yield* server.post(statePath, shipped, 'erp-state-shipments-1');
    yield* server.post(statePath, { erpDocument, observedAt: '2026-12-18T09:00:00Z', shipments: [] }, 'erp-state-2');
    yield* server.post(statePath, { erpDocument, observedAt: '2026-12-18T10:00:00Z', status: 'DELIVERED' }, 'erp-3');
    expect(server.calls.map(({ payload }) => reportOf(payload)?.shipments?.length)).toEqual([1, 0, undefined]);
  }),
);

it.effect('every refused erp-state and erp-import report answers 409 with the owner rule code and its detail', () =>
  Effect.gen(function* refusals() {
    const server = yield* start((_payload, call) =>
      conflict(refusalCodes[call % refusalCodes.length] ?? 'order_erp_not_imported'),
    );
    const report = { erpDocument, observedAt: '2026-12-18T09:00:00Z', status: 'CONFIRMED' };
    const imported = { documentNumber: 'OPP-48/2025', outcome: 'imported' };
    const answers = [];
    for (const [index, code] of refusalCodes.entries()) {
      answers.push([code, yield* server.post(statePath, report, `erp-state-refused-${index}`)] as const);
    }
    for (const [index, code] of refusalCodes.entries()) {
      answers.push([code, yield* server.post(importPath, imported, `erp-import-refused-${index}`)] as const);
    }
    for (const [code, answer] of answers) {
      expect(answer).toEqual({ body: refusalProblem(code), status: 409 });
    }
  }),
);

it.effect('a retry with the same key and body is the same owner request; a new key and erp-import never share it', () =>
  Effect.gen(function* replay() {
    const server = yield* start((payload, call) =>
      reportOf(payload) === null
        ? Response.json({ entityIds: [orderId], revision: 42 })
        : applied({ outcome: call === 0 ? 'applied' : 'unchanged', paymentStatus: 'UNPAID', status: 'SHIPPED' }),
    );
    const first = yield* server.post(statePath, shipped, 'erp-state-2A00000101-7');
    const retry = yield* server.post(statePath, shipped, 'erp-state-2A00000101-7');
    const repeated = yield* server.post(statePath, shipped, 'erp-state-2A00000101-8');
    yield* server.post(
      importPath,
      { documentNumber: erpDocument.number, outcome: 'imported' },
      'erp-state-2A00000101-7',
    );
    expect([first, retry, repeated].map(({ body }) => body['outcome'])).toEqual(['applied', 'unchanged', 'unchanged']);
    const keys = server.calls.map(({ idempotencyKey }) => idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(new Set(keys).size).toBe(3);
  }),
);

it.effect('an order of another company answers 404, a route not enrolled for order reports 403 before the owner', () =>
  Effect.gen(function* boundaries() {
    const foreign = yield* start(() =>
      Response.json(
        RecordOrderErpImportActionNotFoundProblemSchema.make({
          code: 'merchandise_not_found',
          detail: 'Objednávka nebyla nalezena.',
          status: 404,
          title: 'Not found',
          type: 'https://ontos.dev/problems/merchandise-not-found',
        }),
        { headers: { 'content-type': 'application/problem+json' }, status: 404 },
      ),
    );
    expect((yield* foreign.post(statePath, shipped, 'erp-state-foreign')).status).toBe(404);
    const catalogOnly = yield* start(
      () => applied({ outcome: 'applied', status: 'SHIPPED' }),
      [symmyDemoCatalogOwnerOperation],
    );
    expect((yield* catalogOnly.post(statePath, shipped, 'erp-state-catalog')).status).toBe(403);
    expect(catalogOnly.calls).toEqual([]);
  }),
);

it.effect('a body outside the owner report answers 400 and never reaches the owner', () =>
  Effect.gen(function* invalid() {
    const server = yield* start(() => applied({ outcome: 'applied', status: 'SHIPPED' }));
    for (const body of [
      { erpDocument, status: 'SHIPPED' },
      { erpDocument: { number: erpDocument.number }, observedAt: '2026-12-18T09:00:00Z' },
      { erpDocument, observedAt: '2026-12-18T09:00:00Z', status: 'NEW' },
      { erpDocument, observedAt: '2026-12-18T09:00:00Z', payment: { paidMinor: 100 } },
      { erpDocument, observedAt: '2026-12-18T09:00:00Z', shipments: [{ trackingUrl: 'http://tracking.example' }] },
      { erpDocument, observedAt: '2026-12-18T09:00:00Z', shipments: Array.from({ length: 21 }, () => ({})) },
      { erpDocument, observedAt: '2026-12-18T09:00:00Z', orderStatus: 'SHIPPED' },
    ]) {
      expect((yield* server.post(statePath, body, 'erp-state-invalid')).status).toBe(400);
    }
    expect(server.calls).toEqual([]);
  }),
);

it.effect('erp-import still records only the import and answers no order status', () =>
  Effect.gen(function* importOnly() {
    const server = yield* start(() => Response.json({ entityIds: [orderId], revision: 41 }));
    const answer = yield* server.post(
      importPath,
      { documentNumber: erpDocument.number, outcome: 'imported' },
      'erp-import-run-1',
    );
    expect(answer).toEqual({
      body: { orderId, outcome: 'imported', ownerModuleId: 'demo.merchandise', revision: 41 },
      status: 200,
    });
    expect(server.calls.map(({ payload }) => payload.command)).toEqual([
      { _tag: 'RecordOrderErpImport', orderId, result: { _tag: 'Imported', documentNumber: erpDocument.number } },
    ]);
  }),
);

it.effect('an owner answer without the state outcome is never passed off as a success', () =>
  Effect.gen(function* missingOutcome() {
    const server = yield* start(() => Response.json({ entityIds: [orderId], revision: 42 }));
    expect((yield* server.post(statePath, shipped, 'erp-state-no-outcome')).status).toBe(503);
  }),
);

it.effect('a document PDF reaches the owner as DocumentFiled; its storage id never leaves OntOS', () =>
  Effect.gen(function* fileDocument() {
    const invoice = symmyDocumentedRoutes.demoOrderErpDocument.requestExamples.invoice.value;
    const file = {
      byteSize: 48,
      contentSha256: '4cd9cee060ad985e44c2c3f6c6427ab82440aafe683a3675a486a843790b6103',
      filename: 'FV-2026-0001.pdf',
      mediaAssetId: '00000000-0000-4000-8000-0000000000f1',
    };
    const server = yield* start((_payload, call) =>
      Response.json({
        entityIds: [orderId],
        erpDocument: { file, outcome: call === 0 ? 'applied' : 'unchanged' },
        revision: 43,
      }),
    );
    const answer = yield* server.post(documentPath, invoice, 'erp-document-1');
    expect(answer).toEqual({
      body: {
        document: {
          file: { byteSize: 48, contentSha256: file.contentSha256, filename: 'FV-2026-0001.pdf' },
          kind: 'INVOICE',
          number: 'FV-2026-0001',
        },
        orderId,
        outcome: 'applied',
        ownerModuleId: 'demo.merchandise',
        revision: 43,
      },
      status: 200,
    });
    const [call] = server.calls;
    expect(call === undefined ? null : filedOf(call.payload)).toEqual({
      document: {
        dueAt: DateTime.makeUnsafe('2027-01-01T00:00:00Z'),
        issuedAt: DateTime.makeUnsafe('2026-12-18T09:00:00Z'),
        kind: 'INVOICE',
        number: 'FV-2026-0001',
        totalMinor: 65_701,
        variableSymbol: '20260001',
      },
      file: invoice.file,
    });
    // A state report with the same key is another owner request: keys are scoped to the document.
    yield* server.post(statePath, shipped, 'erp-document-1');
    const keys = server.calls.map(({ idempotencyKey }) => idempotencyKey);
    expect(new Set(keys).size).toBe(2);
    // A body that is not a document (no file) never reaches the owner.
    const { file: _file, ...withoutFile } = invoice;
    expect((yield* server.post(documentPath, withoutFile, 'erp-document-2')).status).toBe(400);
    expect(server.calls).toHaveLength(2);
  }),
);
