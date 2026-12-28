import { createHash, randomUUID } from 'node:crypto';

import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import { CartAdditionSchema, CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartPreWriteBase, CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartChange } from '../../src/services/cart-candidate.ts';
import { defineDatabaseIdentityEnrollment, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import type { CartRef } from '@app/commerce-cart-contracts/resources/cart';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { carts, cartRevisions, populationCartHeads } from '../../src/database/schema.ts';
import type { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import type { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import type { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import type { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { cartLifecycleService, holderIdentityOf } from '../../src/services/cart-lifecycle.service.ts';
import { cartPopulationService } from '../../src/services/cart-population.service.ts';
import type { CartDiagnosticSink } from '../../src/services/cart-diagnostic-log.ts';
import type { CartHandoffPortSet, HistoricalSelectionPort } from '../../src/services/cart-handoff-ports.ts';
import type {
  CartPrivacyRetentionPorts,
  CartRecordMeasureExecutor,
} from '../../src/services/cart-retention-sequence.ts';
import { approvingPorts } from './cart-owner-fixtures.ts';
import type { PortOverrides } from './cart-owner-fixtures.ts';

/*
 * One real PostgreSQL harness of the L1b Cart handoff suites: the owner schema, RLS and the runtime role are real, the
 * foreign owners are scripted ports. Time is aged by rewriting the stored `recordedAt` of a revision as the admin role.
 */

export class AdminSql extends Context.Service<AdminSql, PgClient.PgClient>()('CartL1bTests/AdminSql') {}
const envPath = new URL('../../../../.env', import.meta.url).pathname;
const runtimeClientLive = Layer.unwrap(
  loadDatabaseConnectionPair({ envPath }).pipe(
    Effect.map((pair) => PgClient.layer({ maxConnections: 8, url: Redacted.make(pair.runtime.connectionString) })),
  ),
);
const adminClientLive = Layer.effect(
  AdminSql,
  loadDatabaseConnectionPair({ envPath }).pipe(
    Effect.flatMap((pair) => PgClient.makeClient({ url: Redacted.make(pair.admin.connectionString) })),
  ),
);
export const l1bTestLive = Layer.mergeAll(runtimeClientLive, adminClientLive, NodeCrypto.layer).pipe(
  Layer.provide(Reactivity.layer),
);

export const principalA = '20000000-0000-4000-8000-0000000000a1';
export const principalB = '20000000-0000-4000-8000-0000000000b2';
const defaultLegalEntityId = '30000000-0000-4000-8000-000000000001';
export const legalEntityId = defaultLegalEntityId;
export const marketId = '60000000-0000-4000-8000-000000000001';
export const storefrontId = '70000000-0000-4000-8000-000000000001';
export const productId = '55555555-5555-4555-8555-555555555555';
export const unitId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const contextRef = 'ccc:purchase:abcdefghijklmnopqrstuvwxyz';
export const otherContextRef = 'ccc:purchase:zyxwvutsrqponmlkjihgfedcba';
export const noCart: CartPreWriteBase = { kind: 'NO_OPEN_CART' };
export const variant = (n: number) => `66666666-6666-4666-8666-${n.toString().padStart(12, '0')}`;
const relations = defineRelations({ cartRevisions, carts, populationCartHeads });
const decodeSelection = Schema.decodeUnknownSync(CatalogSelectionSchema);
const decodeUnit = Schema.decodeUnknownSync(ProductUnitRefSchema);
const decodeAddition = Schema.decodeUnknownSync(CartAdditionSchema);
const decodeScope = Schema.decodeUnknownSync(CartScopeSchema);

type ScopedExecutor = Parameters<typeof cartPopulationService>[0];

export interface L1bServices {
  readonly customerChange: typeof makeCartCustomerChange;
  readonly handoff: typeof cartHandoffService;
  readonly repeat: typeof cartRepeatService;
  readonly transfer: typeof cartTransferService;
}

/**
 * Time is rewritten as the table owner: the history is immutable for the runtime role. An age is an exact span of
 * seconds: `make_interval(days => ...)` counts calendar days of the session time zone, so across a daylight-saving
 * change "89 days" was 90 days long and put a Cart inside its boundary past it.
 */
const rewriteRevisionTime = (
  admin: PgClient.PgClient,
  at: {
    readonly cartId: string;
    readonly daysAgo: number;
    readonly extraSeconds: number;
    readonly revisionNumber: number;
    readonly tenantId: string;
  },
) =>
  admin.withTransaction(
    Effect.gen(function* rewriteTime() {
      yield* admin`alter table commerce_cart.cart_revisions disable trigger user`;
      yield* admin`update commerce_cart.cart_revisions
        set encoded_cart = jsonb_set(encoded_cart, '{recordedAt}', to_jsonb(to_char((now() - make_interval(secs => ${at.daysAgo * 86_400 + at.extraSeconds})) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
        where tenant_id = ${at.tenantId} and cart_id = ${at.cartId} and revision_number = ${at.revisionNumber}`;
      yield* admin`alter table commerce_cart.cart_revisions enable trigger user`;
      // The stored clock of inactivity is aged with the revision it was last moved by.
      yield* admin`alter table commerce_cart.carts disable trigger user`;
      yield* admin`update commerce_cart.carts
        set last_intent_change_at = least(last_intent_change_at, now() - make_interval(secs => ${at.daysAgo * 86_400 + at.extraSeconds}))
        where tenant_id = ${at.tenantId} and cart_id = ${at.cartId}`;
      yield* admin`alter table commerce_cart.carts enable trigger user`;
    }),
  );

const portsFactoryOf = (overrides: PortOverrides) => () => Effect.succeed(approvingPorts(overrides));

type CartHandoff = Effect.Success<ReturnType<typeof cartHandoffService>>;

const handoffIn = (
  services: L1bServices,
  where: { readonly executor: ScopedExecutor; readonly operational: OperationalScope },
  setup: { readonly overrides?: PortOverrides; readonly ports?: CartHandoffPortSet },
): ReturnType<typeof services.handoff> => {
  const portsFor = portsFactoryOf(setup.overrides ?? {});
  const change = services.customerChange({ portsFor, scope: where.operational, transaction: where.executor });
  const build = (customerChange: Effect.Success<typeof change>) =>
    services.handoff({
      ports: setup.ports,
      portsFor,
      read: customerChange.read,
      scope: where.operational,
      transaction: where.executor,
    });
  return change.pipe(Effect.flatMap(build));
};

const closeIn = (
  where: { readonly executor: ScopedExecutor; readonly operational: OperationalScope },
  close: {
    readonly cartRef: CartRef;
    readonly revision: number;
    readonly scope: CartScope;
  },
) => {
  const closeWith = (population: Effect.Success<ReturnType<typeof cartPopulationService>>) =>
    population.applyEffect(
      [
        {
          cartRef: close.cartRef,
          expectedRevision: close.revision,
          holder: holderIdentityOf(close.scope),
          kind: 'CLOSE',
        },
      ],
      randomUUID(),
    );
  return cartPopulationService(where.executor, where.operational).pipe(Effect.flatMap(closeWith));
};

export interface L1bHarnessOptions {
  /** The selling Legal Entity of this harness; a second harness may share the Tenant of the first under another one. */
  readonly legalEntityId?: string;
  /** The Storefront this harness's operation is proven for and its Cart Scopes name; another harness may use another one. */
  readonly storefrontId?: string;
  readonly tenantId?: string;
}

export const l1bHarness = (services: L1bServices, options: L1bHarnessOptions = {}) =>
  Effect.gen(function* makeL1bHarness() {
    const entityId = options.legalEntityId ?? defaultLegalEntityId;
    const storefront = options.storefrontId ?? storefrontId;
    const database = yield* makeWithDefaults({ relations });
    const admin = yield* AdminSql;
    const tenantId = options.tenantId ?? randomUUID();
    const ref = (resourceType: string, resourceId: string) => ({
      moduleId: 'commerce.catalog',
      resourceId,
      resourceType,
      tenantId,
    });
    const selection = (variantId: string) =>
      decodeSelection({
        productRef: ref('commerce.catalog.product', productId),
        variantRef: ref('commerce.catalog.variant', variantId),
      });
    const unit = decodeUnit(ref('commerce.catalog.product-unit', unitId));
    const addition = (variantId: string, amount: string) =>
      decodeAddition({ quantity: { amount, unitRef: unit }, selection: selection(variantId) });
    const addIndependent = (variantId: string, amount: string): CartChange => ({
      additions: [
        decodeAddition({ intent: 'INDEPENDENT', quantity: { amount, unitRef: unit }, selection: selection(variantId) }),
      ],
      kind: 'ADD',
    });
    const add = (variantId: string, amount: string): CartChange => ({
      additions: [addition(variantId, amount)],
      kind: 'ADD',
    });
    const operationScope = (principalId: string, withLegalEntity = true): OperationalScope => {
      const base = {
        authContextRef: 'cart-l1b-test',
        authMethod: 'session' as const,
        correlationId: 'cart-l1b-test',
        principalId,
        tenantId,
        trustedStorefrontId: storefront,
      };
      return withLegalEntity ? { ...base, legalEntityId: entityId } : base;
    };
    const principalScope = (principalId: string, kind: 'COUNTERPARTY' | 'RETAIL' = 'RETAIL'): CartScope =>
      decodeScope({
        channelId: kind === 'RETAIL' ? 'B2C' : 'B2B',
        holder: {
          kind: 'PRINCIPAL',
          principalId,
          purchasingSubject:
            kind === 'RETAIL'
              ? { kind: 'RETAIL_PROFILE', profileResourceId: `profile-${principalId}` }
              : { counterpartyResourceId: `counterparty-${principalId}`, kind: 'COUNTERPARTY' },
        },
        marketId,
        sellingLegalEntityId: entityId,
        storefrontId: storefront,
        tenantId,
      });
    const guestScope = (session: string): CartScope =>
      decodeScope({
        channelId: 'B2C',
        holder: { continuity: { guestEvidenceRef: `evidence-${session}`, guestSessionRef: session }, kind: 'GUEST' },
        marketId,
        sellingLegalEntityId: entityId,
        storefrontId: storefront,
        tenantId,
      });
    const inTransaction = <Value, Failure, Requirements>(
      actor: string,
      run: (executor: ScopedExecutor, operational: OperationalScope) => Effect.Effect<Value, Failure, Requirements>,
    ) => {
      const operational = operationScope(actor);
      const runIn = (executor: ScopedExecutor) => run(executor, operational);
      const body = (transaction: Parameters<typeof installOperationalScope>[0]) =>
        installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap(runIn),
        );
      return database.transaction(body);
    };
    const inChange = <Value, Failure, Requirements>(
      actor: string,
      overrides: PortOverrides,
      run: (
        service: Effect.Success<ReturnType<typeof makeCartCustomerChange>>,
      ) => Effect.Effect<Value, Failure, Requirements>,
      extras: { readonly diagnostics?: CartDiagnosticSink; readonly privacy?: CartPrivacyRetentionPorts } = {},
    ) =>
      inTransaction(actor, (executor, operational) =>
        services
          .customerChange({
            diagnostics: extras.diagnostics,
            portsFor: portsFactoryOf(overrides),
            privacy: extras.privacy,
            scope: operational,
            transaction: executor,
          })
          .pipe(Effect.flatMap(run)),
      );
    const inTransfer = <Value, Failure, Requirements>(
      actor: string,
      overrides: PortOverrides,
      run: (
        service: Effect.Success<ReturnType<typeof cartTransferService>>,
      ) => Effect.Effect<Value, Failure, Requirements>,
      diagnostics?: CartDiagnosticSink,
    ) =>
      inTransaction(actor, (executor, operational) =>
        services
          .transfer({ diagnostics, portsFor: portsFactoryOf(overrides), scope: operational, transaction: executor })
          .pipe(Effect.flatMap(run)),
      );
    const inRepeat = <Value, Failure, Requirements>(
      actor: string,
      ports: {
        readonly diagnostics?: CartDiagnosticSink | undefined;
        readonly historicalSelection?: HistoricalSelectionPort;
        readonly overrides?: PortOverrides;
      },
      run: (
        service: Effect.Success<ReturnType<typeof cartRepeatService>>,
      ) => Effect.Effect<Value, Failure, Requirements>,
    ) =>
      inTransaction(actor, (executor, operational) =>
        services
          .repeat({
            diagnostics: ports.diagnostics,
            historicalSelection: ports.historicalSelection,
            portsFor: portsFactoryOf(ports.overrides ?? {}),
            scope: operational,
            transaction: executor,
          })
          .pipe(Effect.flatMap(run)),
      );
    const inHandoff = <Value, Failure, Requirements>(
      actor: string,
      setup: { readonly overrides?: PortOverrides; readonly ports?: CartHandoffPortSet },
      run: (service: CartHandoff) => Effect.Effect<Value, Failure, Requirements>,
    ) =>
      inTransaction(actor, (executor, operational) =>
        handoffIn(services, { executor, operational }, setup).pipe(Effect.flatMap(run)),
      );
    /** `beforeCommit` runs inside the closing transaction, after the closing and before it commits (a held write). */
    const closeCart = <Failure = never>(
      actor: string,
      scope: CartScope,
      cartRef: CartRef,
      revision: number,
      beforeCommit: Effect.Effect<unknown, Failure> = Effect.void,
    ) =>
      inTransaction(actor, (executor, operational) =>
        closeIn({ executor, operational }, { cartRef, revision, scope }).pipe(Effect.tap(beforeCommit)),
      );
    const inLifecycle = <Value, Failure, Requirements>(
      actor: string,
      run: (
        service: Effect.Success<ReturnType<typeof cartLifecycleService>>,
      ) => Effect.Effect<Value, Failure, Requirements>,
      privacy?: CartPrivacyRetentionPorts,
      diagnostics?: CartDiagnosticSink,
      measures?: CartRecordMeasureExecutor,
    ) =>
      inTransaction(actor, (executor, operational) =>
        cartLifecycleService({ diagnostics, measures, privacy, scope: operational, transaction: executor }).pipe(
          Effect.flatMap(run),
        ),
      );
    const initialize = database.transaction((transaction) => {
      const operational = operationScope(principalA, false);
      return installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => cartPopulationService(executor, operational)),
        Effect.flatMap((service) => service.initialize(randomUUID())),
      );
    });
    const submit = (
      actor: string,
      scope: CartScope,
      base: CartPreWriteBase,
      change: CartChange,
      overrides: PortOverrides = {},
      invocation: string = randomUUID(),
      diagnostics?: CartDiagnosticSink,
    ) =>
      inChange(
        actor,
        overrides,
        (service) => service.submit({ base, contextRef, scope }, change, invocation, 'rev-1'),
        diagnostics === undefined ? {} : { diagnostics },
      );
    const read = (actor: string, scope: CartScope, overrides: PortOverrides = {}) =>
      inChange(actor, overrides, (service) => service.read({ contextRef, scope }, 'rev-1'));
    const revisionRows = (cartId: string) =>
      admin<{
        readonly encoded_cart: { readonly entries: readonly { readonly selectionId: string }[] };
        readonly revision_number: number;
        readonly status: string;
      }>`select revision_number::int as revision_number, status, encoded_cart from commerce_cart.cart_revisions where tenant_id = ${tenantId} and cart_id = ${cartId} order by revision_number`;
    const counts = Effect.gen(function* countCarts() {
      const [row] = yield* admin<{
        readonly n: number;
      }>`select count(*)::int as n from commerce_cart.carts where tenant_id = ${tenantId}`;
      return { carts: row?.n ?? -1 };
    });
    const cartRow = (cartId: string) =>
      admin<{
        readonly open_scope_key: string | null;
      }>`select open_scope_key from commerce_cart.carts where tenant_id = ${tenantId} and cart_id = ${cartId}`;
    /** Rewrites the stored time of one revision so the Cart looks that old; the only way to move a real clock here. */
    const ageRevision = (cartId: string, revisionNumber: number, daysAgo: number, extraSeconds = 0) =>
      rewriteRevisionTime(admin, { cartId, daysAgo, extraSeconds, revisionNumber, tenantId });
    /** Records a final submission of a Cart as the owner's own table would hold it (the candidate trigger is bypassed). */
    const recordFinalSubmission = (record: {
      readonly buyer: string;
      readonly cartId: string;
      readonly closingRevision: number;
      readonly sourceRevision: number;
      readonly time: string;
    }) => {
      const material = JSON.stringify({ orderCommitmentTime: record.time });
      const hash = createHash('sha256').update(material).digest('hex');
      const encoded = JSON.stringify({ candidateHash: hash, orderCommitmentTime: record.time });
      return admin.withTransaction(
        Effect.gen(function* insertSubmission() {
          yield* admin`alter table commerce_cart.final_cart_candidates disable trigger user`;
          yield* admin`insert into commerce_cart.final_cart_candidates
            (action_invocation_id, buyer_principal_id, candidate_hash, candidate_id, cart_id, encoded_candidate,
             final_revision_id, legal_entity_id, material_json, source_revision_id, tenant_id)
            select ${randomUUID()}, ${record.buyer}, ${hash}, ${randomUUID()}, ${record.cartId}, ${encoded}::jsonb,
              closing.revision_id, ${entityId}, ${material}, source.revision_id, ${tenantId}
            from commerce_cart.cart_revisions source, commerce_cart.cart_revisions closing
            where source.tenant_id = ${tenantId} and source.cart_id = ${record.cartId} and source.revision_number = ${record.sourceRevision}
              and closing.tenant_id = ${tenantId} and closing.cart_id = ${record.cartId} and closing.revision_number = ${record.closingRevision}`;
          yield* admin`alter table commerce_cart.final_cart_candidates enable trigger user`;
        }),
      );
    };
    return {
      add,
      addIndependent,
      addition,
      admin,
      ageRevision,
      cartRow,
      closeCart,
      counts,
      database,
      guestScope,
      inChange,
      inHandoff,
      initialize,
      inLifecycle,
      inRepeat,
      inTransaction,
      inTransfer,
      operationScope,
      principalScope,
      read,
      recordFinalSubmission,
      revisionRows,
      selection,
      submit,
      tenantId,
      unit,
    };
  });
