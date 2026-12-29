import { Cause, Effect, Exit, Option, Ref, Schema } from 'effect';

import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import {
  seedCartPopulationAuthority,
  seedCommerceQuantityRule,
  seedPurchasable,
  seedTaxCategory,
  seedTaxState,
} from './commerce-storefront-cart-fixtures.ts';
import { unitOfVariant } from './commerce-storefront-price.ts';
import { assortmentPolicyOf, seedCatalogProducts } from './commerce-storefront-products.ts';
import type { Answer, ShellInterceptor, World } from './commerce-storefront-world.ts';

/*
 * Helpers of the Cart visibility proofs (E29 #1906 / #1979, #1980, #1977, #1973, #1974, #1925): the composed world's
 * seeds for one purchasable Variant, the Shell's owner-call trail, the exact-seconds ageing of a Cart and of a recorded
 * Action invocation, and the reading of an answer. Nothing here decides an outcome; the suites assert them.
 */

export interface Purchasable {
  readonly productId: string;
  readonly unitId: string;
  readonly variantId: string;
}

/**
 * One purchasable Variant. Only its IDs escape: close the seeders' database pools before the
 * concurrent Cart requests need those same PostgreSQL connection slots.
 */
export const seedPurchasableVariant = (accessCase: AccessAdminCase, world: World) =>
  Effect.gen(function* seed() {
    const [product] = yield* seedCatalogProducts(accessCase, { count: 1, tenantId: world.tenantA });
    const productId = product?.productId ?? '';
    const [row] = yield* accessCase.admin
      .unsafe<{ readonly variant_id: string }>(
        `select variant_id from catalog.product_variants where product_id = '${productId}' and lifecycle_state = 'ACTIVE' and combination_key is not null order by variant_id`,
      )
      .pipe(Effect.orDie);
    const variantId = row?.variant_id ?? '';
    const unitId = yield* unitOfVariant(accessCase, variantId);
    yield* seedCartPopulationAuthority(accessCase, { tenantId: world.tenantA });
    yield* seedTaxCategory(accessCase, { productId, tenantId: world.tenantA, variantId });
    yield* seedTaxState(accessCase, {
      nonPayerCompanyId: world.siblingCompany,
      payerCompanyId: world.companyA,
      tenantId: world.tenantA,
    });
    const visibility = yield* assortmentPolicyOf(accessCase, {
      legalEntityId: world.companyA,
      marketId: world.marketId,
      storefrontApplicationId: world.applicationId,
      tenantId: world.tenantA,
    });
    yield* visibility({ effect: 'ALLOW' }).pipe(Effect.orDie);
    yield* seedPurchasable(accessCase, {
      amount: '100',
      applicationId: world.applicationId,
      legalEntityId: world.companyA,
      marketId: world.marketId,
      onHand: '25',
      productId,
      storefrontAppId: world.storefrontAppId,
      tenantId: world.tenantA,
      unitId,
      variantId,
    });
    yield* seedCommerceQuantityRule(accessCase, {
      actorPrincipalId: world.customer.principalId,
      legalEntityId: world.companyA,
      marketId: world.marketId,
      tenantId: world.tenantA,
      unitId,
    });
    return { productId, unitId, variantId } satisfies Purchasable;
  }).pipe(Effect.scoped);

export const addBodyOf = (line: Purchasable, amount: string): Schema.JsonObject => ({
  additions: [{ productId: line.productId, quantity: { amount, unitId: line.unitId }, variantId: line.variantId }],
});

/** One Shell-relayed owner call: who was asked, what path, and how it answered. */
export interface OwnerCall {
  readonly body: string;
  readonly owner: string;
  readonly path: string;
  readonly status: number;
}

const ownerOf = (pathname: string) => /module-api\/(?<owner>[^/]+)\//u.exec(pathname)?.groups?.['owner'] ?? '';
const operationPathOf = (pathname: string) =>
  pathname.replace(/^.*module-api\/[^/]+\//u, '').replace(/^[^/]+-api\//u, '');

const recordedCall = (pathname: string, response: Response) =>
  Effect.promise(async () => await response.clone().text()).pipe(
    Effect.map((body): OwnerCall => ({
      body,
      owner: ownerOf(pathname),
      path: operationPathOf(pathname),
      status: response.status,
    })),
  );

const appendTo = (seen: Ref.Ref<readonly OwnerCall[]>) => (entry: OwnerCall) =>
  Ref.update(seen, (calls) => [...calls, entry]);

const recordingTap =
  (seen: Ref.Ref<readonly OwnerCall[]>): ShellInterceptor =>
  (call, forward) =>
    forward.pipe(
      Effect.tap((response) =>
        call.pathname.includes('/module-api/')
          ? recordedCall(call.pathname, response).pipe(Effect.flatMap(appendTo(seen)))
          : Effect.void,
      ),
    );

/** Records every owner call the Shell relays to a module; the recorder is reset between intents. */
export const recordOwnerCalls = (world: World) =>
  Effect.gen(function* recording() {
    const seen = yield* Ref.make<readonly OwnerCall[]>([]);
    yield* world.intercept(recordingTap(seen));
    return { calls: Ref.get(seen), reset: Ref.set(seen, []) };
  });

/**
 * Ages one Cart so that it looks `daysAgo` days and `extraSeconds` seconds old: the stored time of one revision and the
 * clock of inactivity (the same rewrite the Cart's own harness does; the only way to move a real clock here).
 */
export const ageCart = (
  world: World,
  input: {
    readonly cartId: string;
    readonly daysAgo: number;
    readonly extraSeconds?: number;
    readonly revision: number;
  },
) =>
  Effect.gen(function* aging() {
    const seconds = input.daysAgo * 86_400 + (input.extraSeconds ?? 0);
    const { admin } = world.accessCase;
    yield* admin.withTransaction(
      Effect.gen(function* rewrite() {
        yield* admin.unsafe('alter table commerce_cart.cart_revisions disable trigger user');
        yield* admin.unsafe(
          `update commerce_cart.cart_revisions
             set encoded_cart = jsonb_set(encoded_cart, '{recordedAt}', to_jsonb(to_char((now() - make_interval(secs => ${seconds})) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
           where tenant_id = '${world.tenantA}' and cart_id = '${input.cartId}' and revision_number = ${input.revision}`,
        );
        yield* admin.unsafe('alter table commerce_cart.cart_revisions enable trigger user');
        yield* admin.unsafe('alter table commerce_cart.carts disable trigger user');
        yield* admin.unsafe(
          `update commerce_cart.carts
             set last_intent_change_at = least(last_intent_change_at, now() - make_interval(secs => ${seconds}))
           where tenant_id = '${world.tenantA}' and cart_id = '${input.cartId}'`,
        );
        yield* admin.unsafe('alter table commerce_cart.carts enable trigger user');
      }),
    );
  }).pipe(Effect.orDie);

/**
 * Moves the completion of the recorded Action invocations under one Idempotency-Key to `seconds` seconds ago (the replay
 * window's clock), and, where asked, drops the saved reply body (a recorded invocation without an available body).
 */
export const ageRecordedInvocation = (
  world: World,
  input: { readonly dropBody?: boolean; readonly idempotencyKey: string; readonly seconds: number },
) =>
  Effect.gen(function* aging() {
    const { admin } = world.accessCase;
    const rows = yield* admin.withTransaction(
      Effect.gen(function* rewrite() {
        yield* admin.unsafe('alter table core.action_invocations disable trigger user');
        const updated = yield* admin.unsafe<{ readonly action_invocation_id: string }>(
          `update core.action_invocations
             set completed_at = now() - make_interval(secs => ${input.seconds})
                 ${input.dropBody === true ? ', committed_reply_json = null' : ''}
           where tenant_id = '${world.tenantA}' and status = 'succeeded' and idempotency_key = '${input.idempotencyKey}'
           returning action_invocation_id`,
        );
        yield* admin.unsafe('alter table core.action_invocations enable trigger user');
        return updated;
      }),
    );
    return rows.length;
  }).pipe(Effect.orDie);

/** How many Carts, OPEN Carts and revisions the Cart holds for the Tenant, from the Cart's own tables. */
export const cartCounts = (world: World) =>
  world.accessCase.admin
    .unsafe<{ readonly carts: number; readonly open: number; readonly revisions: number }>(
      `select (select count(*)::int from commerce_cart.carts where tenant_id = '${world.tenantA}') as carts,
              (select count(*)::int from commerce_cart.carts where tenant_id = '${world.tenantA}' and open_scope_key is not null) as open,
              (select count(*)::int from commerce_cart.cart_revisions where tenant_id = '${world.tenantA}') as revisions`,
    )
    .pipe(
      Effect.map(([row]) => row ?? { carts: -1, open: -1, revisions: -1 }),
      Effect.orDie,
    );

/** What a response lets a shared cache do: its `Cache-Control`, `ETag`, `Vary`, `Set-Cookie` and `Age`, lower-cased. */
export const cacheFacts = (answer: Pick<Answer, 'headers'>) => ({
  age: answer.headers.get('age'),
  cacheControl: (answer.headers.get('cache-control') ?? '').toLowerCase(),
  etag: answer.headers.get('etag'),
  setCookie: answer.headers.get('set-cookie'),
  vary: (answer.headers.get('vary') ?? '').toLowerCase(),
});

/** A response a shared cache could store and serve to somebody else: `public`, or a freshness lifetime without `private`/`no-store`. */
export const isSharedCacheable = (answer: Pick<Answer, 'headers'>) => {
  const { cacheControl } = cacheFacts(answer);
  if (cacheControl.includes('no-store') || cacheControl.includes('private')) {
    return false;
  }
  return cacheControl.includes('public') || /max-age=[1-9]/u.test(cacheControl) || cacheControl === '';
};

const CartId = Schema.String.pipe(Schema.brand('CartId'));
const LineId = Schema.String.pipe(Schema.brand('CartLineId'));

/** What a change answers: a Cart reference, the outcome, the revision and, for a Guest, the continuity. */
const AcknowledgementSchema = Schema.Struct({
  cartId: CartId,
  guest: Schema.optionalKey(Schema.Struct({ guestSessionRef: Schema.String })),
  outcome: Schema.String,
  revision: Schema.Number,
});
export const decodeAcknowledgement = Schema.decodeUnknownSync(Schema.fromJsonString(AcknowledgementSchema));

const HeldCartSchema = Schema.Struct({
  cartId: Schema.optionalKey(CartId),
  lines: Schema.optionalKey(
    Schema.Array(Schema.Struct({ lineId: LineId, quantity: Schema.Struct({ amount: Schema.String }) })),
  ),
  revision: Schema.optionalKey(Schema.Number),
  state: Schema.String,
});
export const decodeHeldCart = Schema.decodeUnknownSync(Schema.fromJsonString(HeldCartSchema));

/** The top-level names of a JSON object answer, in order. */
export const keysOf = (text: string): readonly string[] =>
  Option.getOrElse(
    Option.map(
      Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))(text),
      (value) => Object.keys(value).toSorted(),
    ),
    () => [],
  );

const ProtectedKey = /receipt|contextRef|evidenceRef|candidateRef|sessionRef|token|secret/iu;
const decodeJsonValue = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json));
const isText = Schema.is(Schema.String);

const collectProtected = (value: Schema.Json, key: string, found: Set<string>): void => {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectProtected(item, key, found);
    }
  } else if (isJsonObject(value)) {
    for (const [name, item] of Object.entries(value)) {
      collectProtected(item, name, found);
    }
  } else if (isText(value) && ProtectedKey.test(key) && value.length >= 8) {
    found.add(value);
  }
};

/** The values an owner answered under a key that names a receipt, context, evidence reference, session or token. */
export const protectedValuesOf = (calls: readonly OwnerCall[]): readonly string[] => {
  const found = new Set<string>();
  for (const { body } of calls) {
    const parsed = decodeJsonValue(body);
    if (Option.isSome(parsed)) {
      collectProtected(parsed.value, '', found);
    }
  }
  return [...found];
};

const decodeProblem = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ code: Schema.optionalKey(Schema.String) })),
);

/** The `code` of a problem answer, or an empty text where the body states none. */
export const problemCodeOf = (text: string): string =>
  Option.getOrElse(
    Option.map(decodeProblem(text), ({ code }) => code ?? ''),
    () => '',
  );

/** What a suite observed, named: every value is JSON, so that it can be written as the run's evidence. */
export type Observed = Record<string, Schema.Json>;

/** Runs the sections of one proof: a failed assertion is recorded under the section's name and the next section still runs. */
export const makeSections = () => {
  const problems: string[] = [];
  const section = <Failure, Requirements>(name: string, body: Effect.Effect<void, Failure, Requirements>) =>
    Effect.exit(body).pipe(
      Effect.flatMap((exit) =>
        Exit.isFailure(exit)
          ? Effect.sync(() => {
              problems.push(`section ${name}: ${Cause.pretty(exit.cause).slice(0, 1500)}`);
            })
          : Effect.void,
      ),
    );
  return { problems, section };
};
