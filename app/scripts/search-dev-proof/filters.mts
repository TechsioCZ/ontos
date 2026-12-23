import { Effect, Option, Ref, Schema } from 'effect';
import type { Duration, Redacted } from 'effect';

import { recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import { activateProduct } from '../search-local/storefront-setup.mts';
import { runCategoryMoveChecks } from './category-moves.mts';
import {
  assignRunCategory,
  createRunCategory,
  createRunProduct,
  grantRunCategoryFacets,
  moveRunCategory,
  publishRunRule,
  retireRunCategory,
  retireRunProduct,
} from './catalog-run.mts';
import type { FilterRun, RunCategory, RunProduct } from './catalog-run.mts';
import type { StorefrontClient } from './config.mts';
import { runHiddenPin, missingHiddenPin } from './pin.mts';
import { liveSettingsOwner } from './settings.mts';
import { runDisclosureChecks } from './assortment-disclosure.mts';
import { newTally, recordAvailability } from './outcomes.mts';
import type { GuestRead } from './outcomes.mts';
import { runInvalidation, runPagingChecks } from './paging.mts';
import { check, record } from './report.mts';
import { PRODUCT_NAME, ownerStep } from './seed.mts';
import type { PinnedConfig } from './storefront.mts';
import { openGuestReader, withOwnerApiKey } from './storefront.mts';

/*
 * The filter, paging and disclosure checks of the DEV proof (#1629, #1683–#1686, #1693), after the configuration
 * lifecycle so no timed read runs under their Catalog and Assortment changes. As demo-owner in the OntOS Demo tenant
 * the run creates three Products carrying one run word and a Category tree (`parent` with `child` under it, and an
 * empty `other`), assigns the first two Products to `child` and the other two to `parent`, grants guest FACET use of the
 * three Categories, activates and publishes the Products on the registered storefront. Then, in order: an Assortment
 * DENY rule hides one run Product (disclosure), the two visible ones are paged, and `child` moves under `other`.
 * Whatever the run created is retired at the end, also after a failure or an interruption.
 */

export interface FilterChecksInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: PinnedConfig;
  readonly runId: string;
  readonly timeout: Duration.Duration;
  readonly token: string;
}

const PHASE = 'storefront';
const SUITE = 'filters, paging and disclosure';

const CategoryKeySchema = Schema.Literals(['child', 'other', 'parent']);
type CategoryKey = typeof CategoryKeySchema.Type;

/** The run word of the filter Products and the words of its three Categories: ordinals no other check uses. */
export const filterWords = (token: string) => ({
  child: recordMarker(token, 33),
  other: recordMarker(token, 32),
  parent: recordMarker(token, 31),
  products: recordMarker(token, 30),
});

const blocked = (expected: string) =>
  record(check(PHASE, SUITE, 'BLOCKED', { expected })).pipe(Effect.andThen(missingHiddenPin));

type CreatedCategories = readonly { readonly current: Ref.Ref<RunCategory>; readonly key: CategoryKey }[];
type CreatedProducts = readonly { readonly product: RunProduct; readonly revision: Ref.Ref<number> }[];

interface Created {
  /** Newest first, so the cleanup retires a child before its parent. */
  readonly categories: Ref.Ref<CreatedCategories>;
  readonly products: Ref.Ref<CreatedProducts>;
  readonly retired: Set<string>;
}

/** What the checks run against: the run, its storefront and Guest reader, and what it created so far. */
interface FilterState {
  readonly client: StorefrontClient;
  readonly created: Created;
  readonly input: FilterChecksInput;
  readonly read: GuestRead;
  readonly run: FilterRun;
  readonly words: ReturnType<typeof filterWords>;
}

const createCategory = (state: FilterState, key: CategoryKey, name: string, parent?: RunCategory) =>
  Effect.gen(function* category() {
    const word = state.words[key];
    const created = yield* ownerStep(
      PHASE,
      `filters: create category ${key} "${word}"`,
      createRunCategory(state.run, `category ${key}`, `${name} ${word}`, parent),
      ({ categoryRef }) => ({ resourceId: categoryRef.resourceId }),
    );
    if (Option.isNone(created)) {
      return Option.none<Ref.Ref<RunCategory>>();
    }
    const current = yield* Ref.make(created.value);
    yield* Ref.update(state.created.categories, (all) => [{ current, key }, ...all]);
    return Option.some(current);
  });

const createProduct = (state: FilterState, ordinal: number) => {
  const name = `${PRODUCT_NAME} ${state.words.products} ${String(ordinal)}`;
  return ownerStep(
    PHASE,
    `filters: create product ${String(ordinal)} "${state.words.products}"`,
    createRunProduct(state.run, `product ${String(ordinal)}`, name, (product) =>
      Effect.flatMap(Ref.make(product.revision), (revision) =>
        Ref.update(state.created.products, (all) => [...all, { product, revision }]),
      ),
    ),
    ({ productId, variantId }) => ({ productId, variantId }),
  );
};

/** The run's Category tree and its three Products, as far as the owners created them. */
interface Fixture {
  readonly child: Ref.Ref<RunCategory>;
  readonly other: RunCategory;
  readonly parent: RunCategory;
  readonly products: readonly [RunProduct, RunProduct, RunProduct];
}

const createFixture = (state: FilterState) =>
  Effect.gen(function* fixture() {
    const parent = yield* createCategory(state, 'parent', 'Nářadí');
    const other = yield* createCategory(state, 'other', 'Dílna');
    const child = Option.isNone(parent)
      ? Option.none<Ref.Ref<RunCategory>>()
      : yield* createCategory(state, 'child', 'Vrtáky', yield* Ref.get(parent.value));
    const first = yield* createProduct(state, 1);
    const second = yield* createProduct(state, 2);
    const third = yield* createProduct(state, 3);
    if (
      Option.isNone(parent) ||
      Option.isNone(other) ||
      Option.isNone(child) ||
      Option.isNone(first) ||
      Option.isNone(second) ||
      Option.isNone(third)
    ) {
      return Option.none<Fixture>();
    }
    return Option.some<Fixture>({
      child: child.value,
      other: yield* Ref.get(other.value),
      parent: yield* Ref.get(parent.value),
      products: [first.value, second.value, third.value],
    });
  });

/** Assignments, guest facet grants, activation and publication; answers whether every owner committed. */
const serveFixture = (state: FilterState, { child: childRef, other, parent, products }: Fixture) =>
  Effect.gen(function* serve() {
    const child = yield* Ref.get(childRef);
    const placements = [
      [products[0], child, 'child'],
      [products[1], parent, 'parent'],
      [products[2], parent, 'parent'],
      [products[1], child, 'child'],
    ] as const;
    for (const [index, [product, target, key]] of placements.entries()) {
      const assigned = yield* ownerStep(
        PHASE,
        `filters: assign product ${product.productId} to category ${key}`,
        assignRunCategory(state.run, `assignment ${String(index + 1)}`, product, target),
        ({ assignmentRevision }) => ({ assignmentRevision }),
      );
      if (Option.isNone(assigned)) {
        return false;
      }
    }
    const granted = yield* ownerStep(
      PHASE,
      'filters: grant guest facets for the three run categories',
      grantRunCategoryFacets(state.run, 'category facets', [parent, other, child]),
      ({ changes }) => ({ grants: changes.length }),
    );
    if (Option.isNone(granted)) {
      return false;
    }
    for (const { product, revision } of yield* Ref.get(state.created.products)) {
      const activated = yield* ownerStep(
        PHASE,
        `filters: catalog activates product ${product.productId}`,
        activateProduct(state.run, {
          productId: product.productId,
          revision,
          step: `filters ${product.productId}`,
          variantId: product.variantId,
        }),
        () => ({ productId: product.productId }),
      );
      if (Option.isNone(activated)) {
        return false;
      }
    }
    const allow = (apiKey: Redacted.Redacted) =>
      Effect.all(
        products.map((product, index) =>
          publishRunRule(state.run, `allow ${String(index + 1)}`, apiKey, state.client, product.productId, {
            effect: 'ALLOW',
          }),
        ),
      );
    const published = yield* ownerStep(
      PHASE,
      `filters: assortment publishes the three run products on ${state.client.storefrontAppId}`,
      withOwnerApiKey(`filters-${state.run.runId}`, state.run.session, allow),
      (bindings) => ({ bindings: bindings.length }),
    );
    return Option.isSome(published);
  });

/** Catalog moves `child` under `other`, touching no Product; the child's new revision is kept for the cleanup. */
const moveChild = (state: FilterState, fixture: Fixture) =>
  Effect.gen(function* move() {
    const moved = yield* ownerStep(
      PHASE,
      'filters: catalog moves category child under other (no Product edit)',
      moveRunCategory(state.run, 'category move', yield* Ref.get(fixture.child), fixture.other),
      ({ revision }) => ({ revision }),
    );
    if (Option.isSome(moved)) {
      yield* Ref.set(fixture.child, moved.value);
    }
    return Option.isSome(moved);
  });

/** Assortment hides one run Product with a DENY rule of its own. */
const hideProduct = (state: FilterState, productId: string) =>
  ownerStep(
    PHASE,
    `filters: assortment hides product ${productId} by a DENY rule`,
    withOwnerApiKey(`filters-deny-${productId}`, state.run.session, (apiKey) =>
      publishRunRule(state.run, `deny ${productId}`, apiKey, state.client, productId, {
        effect: 'DENY',
        retired: state.created.retired,
      }),
    ),
    () => ({ productId }),
  ).pipe(Effect.map(Option.isSome));

const runChecks = (state: FilterState, fixture: Fixture) =>
  Effect.gen(function* checks() {
    const child = yield* Ref.get(fixture.child);
    const [inChild, inParent, toHide] = fixture.products;
    const tally = newTally();
    const common = { query: state.words.products, read: state.read, tally, timeout: state.input.timeout };
    const visible = [inChild.productId, inParent.productId] as const;
    const denied = yield* runDisclosureChecks({
      ...common,
      categoryId: fixture.parent.categoryRef.resourceId,
      childCategoryId: child.categoryRef.resourceId,
      hidden: toHide.productId,
      hide: hideProduct(state, toHide.productId),
      visible,
    });
    if (denied) {
      const { client, input, run } = state;
      yield* runHiddenPin(
        {
          ...common,
          owner: liveSettingsOwner(run.session, run.runId, client),
          queries: [common.query],
          storefrontAppId: client.storefrontAppId,
          tenantId: run.session.tenantId,
          token: input.token,
        },
        common.query,
        toHide.productId,
        visible,
      );
    } else {
      yield* missingHiddenPin;
    }
    yield* runPagingChecks({ ...common, categoryId: fixture.parent.categoryRef.resourceId, productIds: visible });
    yield* runCategoryMoveChecks({
      ...common,
      inChild: inChild.productId,
      inParent: inParent.productId,
      move: moveChild(state, fixture),
      tree: {
        child: child.categoryRef.resourceId,
        other: fixture.other.categoryRef.resourceId,
        parent: fixture.parent.categoryRef.resourceId,
      },
    });
    yield* runInvalidation({ ...common, hide: (id) => hideProduct(state, id), productIds: visible });
    yield* recordAvailability('filter, paging and disclosure questions', tally);
  });

/** Products first, then each Category newest first (a child before its parent), so a retire leaves nothing below. */
const retireCreated = (state: FilterState) =>
  Effect.gen(function* retire() {
    for (const { product, revision } of yield* Ref.get(state.created.products)) {
      const expectedRevision = yield* Ref.get(revision);
      const receipt = yield* ownerStep(
        'cleanup',
        `filters: retire product ${product.productId}`,
        retireRunProduct(state.run, `retire product ${product.productId}`, product.productId, expectedRevision),
        () => ({ productId: product.productId }),
      );
      if (Option.isSome(receipt)) {
        state.created.retired.add(product.productId);
      }
    }
    for (const { current, key } of yield* Ref.get(state.created.categories)) {
      const category = yield* Ref.get(current);
      yield* ownerStep(
        'cleanup',
        `filters: retire category ${key}`,
        retireRunCategory(state.run, `retire category ${key}`, category),
        () => ({ resourceId: category.categoryRef.resourceId }),
      );
    }
  });

const seedAndCheck = (state: FilterState) =>
  Effect.gen(function* seedAndCheckRun() {
    const fixture = yield* createFixture(state);
    if (Option.isNone(fixture)) {
      yield* blocked('the run Category tree and three run Products');
      return;
    }
    if (!(yield* serveFixture(state, fixture.value))) {
      yield* blocked('the three run Products placed, granted, activated and published');
      return;
    }
    yield* runChecks(state, fixture.value);
  });

export const runFilterChecks = (input: FilterChecksInput) =>
  Effect.gen(function* filterChecks() {
    const expected = 'demo-owner signed in and the Demo Storefront Client with a token';
    if (Option.isNone(input.actor) || Option.isNone(input.config.storefrontClient)) {
      yield* blocked(expected);
      return;
    }
    const client = input.config.storefrontClient.value;
    const guest = yield* openGuestReader(input.config, client);
    if (Option.isNone(guest)) {
      yield* blocked(expected);
      return;
    }
    const state: FilterState = {
      client,
      created: {
        categories: yield* Ref.make<CreatedCategories>([]),
        products: yield* Ref.make<CreatedProducts>([]),
        retired: new Set(),
      },
      input,
      read: guest.value,
      run: { runId: input.runId, session: input.actor.value },
      words: filterWords(input.token),
    };
    // The run's Assortment rules are removed by the proof scope at the end of the run, after these Products retired.
    yield* seedAndCheck(state).pipe(Effect.ensuring(retireCreated(state)));
  });
