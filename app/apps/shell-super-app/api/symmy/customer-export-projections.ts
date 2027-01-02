import {
  CustomerProfileExportPageApi,
  CustomerProfileExportPageRequestSchema,
  CustomerProfileExportPageResponseSchema,
} from '@app/commerce-customer-context/api/customer-profile-export-page';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { DateTime, Effect, Option, Predicate, Redacted, Schema } from 'effect';
import {
  CustomerProfileSourcePageApi,
  CustomerProfileSourcePageRequestSchema,
  CustomerProfileSourcePageResponseSchema,
} from '@app/commerce-customer-context/api/customer-profile-source-page';
import { symmyCustomerExportNotEnabledProblem, symmyInvalidProblem, symmyUnavailableProblem } from './contract.ts';
import type { SymmyIngressProblem } from './contract.ts';
import { mapSymmyCustomerExportProjection } from './customer-export-public-contract.ts';
import type { SymmyCustomerExportResponseSchema } from './customer-export-public-contract.ts';
import { acquireSymmyReadAssertion, mapSymmyOwnerReadProblem, requireRouteRead } from './source-read-projections.ts';
import type { SymmySourceReadScope } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';

const customerContextApiPrefix = '/commerce-customer-context-api';
type ExportPage = typeof CustomerProfileExportPageResponseSchema.Type;

/** Independent OLD source admission, not the export route's source identity or receiver. Scoped mutation never escapes. */
export const enrichCustomerExportAssociations = Effect.fn('SymmyCustomerExport.associations')(function* enrich(
  page: ExportPage,
  scope: SymmySourceReadScope,
  admission: SymmyIngressAdmission,
  requestIdentifier: Effect.Effect<string, typeof symmyUnavailableProblem>,
): Effect.fn.Return<ExportPage, SymmyIngressProblem> {
  if (page.customers.length === 0) {
    return page;
  }
  const acquireRoute = admission.acquireRouteAssertion;
  if (acquireRoute === undefined) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const probe = Effect.gen(function* probeOldSource() {
    const selected = yield* acquireRoute({ routeKey: 'adminCustomers' });
    const source = selected.route;
    if (
      source.tenantId !== scope.tenantId ||
      source.legalEntityId !== scope.legalEntityId ||
      source.sourceEntityKind === undefined
    ) {
      return yield* Effect.fail(symmyUnavailableProblem);
    }
    yield* requireRouteRead(
      source,
      'commerce.customer-context',
      'commerce.customer-context.api.customer-profile-source-page',
    );
    const input = yield* Schema.decodeUnknownEffect(CustomerProfileSourcePageRequestSchema)({
      issuer: source.issuerId,
      limit: page.customers.length,
      mappingRevision: source.sourceMappingVersion,
      namespace: source.sourceNamespace,
      offset: 0,
      recordType: source.sourceEntityKind,
      route: { id: source.sourceRouteId, revision: source.sourceRouteRevision },
      targets: page.customers.map(({ exportRef, profileRef }) => ({ partyRef: exportRef.partyRef, profileRef })),
    }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
    const issued = yield* acquireSymmyReadAssertion(admission, 'commerce-customer-context', source.legalEntityId);
    const raw = yield* makeGovernedEffectBffClient(
      {
        api: CustomerProfileSourcePageApi,
        credential: Redacted.make(`Bearer ${Redacted.value(issued.assertion)}`),
        defaultApiPrefix: customerContextApiPrefix,
        requestCorrelation: yield* requestIdentifier,
      },
      { baseUrl: issued.apiBaseUrl, compositionRevision: issued.compositionRevision },
    ).pipe(
      Effect.flatMap((client) => client.customerProfileSourcePage.execute({ payload: input })),
      Effect.map(Option.some),
      Effect.catchTag('CustomerProfileSourcePageForbiddenProblem', () => Effect.succeed(Option.none())),
      Effect.mapError(mapSymmyOwnerReadProblem),
    );
    if (Option.isNone(raw)) {
      return Option.none();
    }
    const result = yield* Schema.decodeUnknownEffect(CustomerProfileSourcePageResponseSchema, {
      onExcessProperty: 'error',
    })(raw.value).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
    if (result.count !== result.items.length || result.items.length > page.customers.length) {
      return yield* Effect.fail(symmyUnavailableProblem);
    }
    const associations = new Map<string, NonNullable<ExportPage['customers'][number]['sourceCorrelation']>>();
    for (const item of result.items) {
      const customer = page.customers.find(
        ({ exportRef, profileRef }) =>
          profileRef.resourceId === item.profile.profileRef.resourceId &&
          profileRef.kind === item.profile.profileRef.kind &&
          profileRef.tenantId === item.profile.profileRef.tenantId &&
          exportRef.partyRef.resourceId === item.partyRef.resourceId &&
          exportRef.partyRef.tenantId === item.partyRef.tenantId,
      );
      const id = item.profile.profileRef.resourceId;
      if (
        customer === undefined ||
        associations.has(id) ||
        item.profile.state !== 'ACTIVE' ||
        item.source.issuer !== input.issuer ||
        item.source.namespace !== input.namespace ||
        item.source.recordType !== input.recordType ||
        item.source.mappingRevision !== input.mappingRevision ||
        item.source.route.id !== input.route.id ||
        item.source.route.revision !== input.route.revision
      ) {
        return yield* Effect.fail(symmyUnavailableProblem);
      }
      associations.set(id, {
        issuer: item.source.issuer,
        namespace: item.source.namespace,
        recordId: item.source.recordId,
        recordType: item.source.recordType,
      });
    }
    return Option.some(associations);
  }).pipe(Effect.catchTag('GatewayForbiddenProblem', () => Effect.succeed(Option.none())));
  const associations = yield* probe.pipe(
    Effect.onExit(() =>
      Effect.gen(function* restoreExportRoute() {
        // Effect's uninterruptible finalizer restores on success, denial, failure and interruption.
        const restored = yield* acquireRoute({ routeKey: 'adminCustomerExport' });
        if (
          restored.route.tenantId !== scope.tenantId ||
          restored.route.legalEntityId !== scope.legalEntityId ||
          restored.route.routeId !== scope.routeId ||
          restored.route.routeRevision !== scope.routeRevision
        ) {
          return yield* Effect.fail(symmyUnavailableProblem);
        }
        return yield* Effect.void;
      }),
    ),
  );

  if (Option.isNone(associations)) {
    return page;
  }
  return {
    ...page,
    customers: page.customers.map((customer) => {
      const sourceCorrelation = associations.value.get(customer.profileRef.resourceId);
      return sourceCorrelation === undefined ? customer : { ...customer, sourceCorrelation };
    }),
  };
});

/** This explicit company export is NOT the imported-source /admin/customers inspection. */
export const projectSymmyCustomerExport = Effect.fn('SymmyCustomerExport.project')(function* project(
  scope: SymmySourceReadScope,
  query: { readonly limit?: number; readonly offset?: number; readonly q?: string },
  admission: SymmyIngressAdmission,
  requestIdentifier: Effect.Effect<string, typeof symmyUnavailableProblem>,
): Effect.fn.Return<typeof SymmyCustomerExportResponseSchema.Type, SymmyIngressProblem> {
  if (scope.legalEntityId === undefined) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  yield* requireRouteRead(
    scope,
    'commerce.customer-context',
    'commerce.customer-context.api.customer-profile-export-page',
  );
  const pageInput = { limit: query.limit ?? 50, offset: query.offset ?? 0 };
  const input = yield* Schema.decodeUnknownEffect(CustomerProfileExportPageRequestSchema)(
    query.q === undefined ? pageInput : { ...pageInput, q: query.q },
  ).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
  const assertion = yield* acquireSymmyReadAssertion(admission, 'commerce-customer-context', scope.legalEntityId);
  const raw = yield* makeGovernedEffectBffClient(
    {
      api: CustomerProfileExportPageApi,
      credential: Redacted.make(`Bearer ${Redacted.value(assertion.assertion)}`),
      defaultApiPrefix: customerContextApiPrefix,
      requestCorrelation: yield* requestIdentifier,
    },
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  ).pipe(
    Effect.flatMap((client) => client.customerProfileExportPage.execute({ payload: input })),
    Effect.mapError((error) =>
      Predicate.isTagged(error, 'CustomerProfileExportPageForbiddenProblem')
        ? symmyCustomerExportNotEnabledProblem
        : mapSymmyOwnerReadProblem(error),
    ),
  );
  const result = yield* Schema.decodeUnknownEffect(Schema.toType(CustomerProfileExportPageResponseSchema))(raw).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
  );
  const disclosureDeadline = result.profileExportValidUntil.pipe(
    Option.map((deadline) => DateTime.toEpochMillis(DateTime.makeUnsafe(deadline))),
  );
  const hasConsistentDisclosureDeadline = Option.match(disclosureDeadline, {
    onNone: () => result.customers.length === 0 && !result.hasMore,
    onSome: (deadline) =>
      result.customers.every(
        ({ party }) => DateTime.toEpochMillis(DateTime.makeUnsafe(party.profileExportValidUntil)) >= deadline,
      ),
  });
  const ids = new Set(result.customers.map(({ exportRef }) => exportRef.partyRef.resourceId));
  if (
    result.limit !== input.limit ||
    result.offset !== input.offset ||
    result.customers.length > input.limit ||
    (result.hasMore && result.customers.length !== input.limit) ||
    ids.size !== result.customers.length ||
    !hasConsistentDisclosureDeadline ||
    result.customers.some(
      ({ exportRef, party, profileRef, sourceCorrelation }) =>
        exportRef.sellingLegalEntityRef.tenantId !== scope.tenantId ||
        exportRef.sellingLegalEntityRef.resourceId !== scope.legalEntityId ||
        exportRef.partyRef.tenantId !== scope.tenantId ||
        party.partyRef.tenantId !== scope.tenantId ||
        profileRef.tenantId !== scope.tenantId ||
        exportRef.partyRef.resourceId !== party.partyRef.resourceId ||
        sourceCorrelation !== undefined,
    )
  ) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const page = yield* enrichCustomerExportAssociations(result, scope, admission, requestIdentifier);
  // Offset, nonmatches and lookahead also contribute disclosure authority, even for an empty page.
  // Check only after association reads and their uninterruptible route restoration have finished.
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  if (
    (Option.isSome(page.profileExportValidUntil) &&
      DateTime.toEpochMillis(DateTime.makeUnsafe(page.profileExportValidUntil.value)) <= now) ||
    page.customers.some(
      ({ party }) => DateTime.toEpochMillis(DateTime.makeUnsafe(party.profileExportValidUntil)) <= now,
    )
  ) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  return mapSymmyCustomerExportProjection(page);
});
