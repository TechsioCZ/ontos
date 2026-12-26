import { Effect, FileSystem, Path, Schema } from 'effect';

import { shellAuthenticationApiContract } from '../../../../shared/browser-api.ts';
import { seedDisplayPrices } from '../../commerce-storefront-price.ts';
import { assortmentPolicyOf } from '../../commerce-storefront-products.ts';
import { seedSecondMarket } from '../../commerce-storefront-second-market.ts';
import { deploymentProfileOf } from '../profiles.ts';
import { runCommand, startDeployments } from '../deployments.ts';
import type { DeploymentStartupFailure } from '../deployments.ts';
import { appDirectory } from '../repository.ts';
import { FactsJson, HOST, INPUT_VARIABLE, OUTPUT_VARIABLE, PORT_VARIABLE } from './browser-facts.ts';
import type { Facts } from './browser-facts.ts';
import type { BrowserWorld } from './browser-world.ts';
import { check, JourneyFailure } from './journey-failure.ts';
import type { PlatformError } from 'effect/PlatformError';

/*
 * The Market choice journey of the Cart (E29 #1930, #1931, #1975; IC-01), one journey per invocation. The world of the
 * Cart's browser journeys gets a second eligible Market (`seedSecondMarket`, Market Catalog's own routines) with its own
 * price list, Assortment policy, stock and Quantity rule, and the reference Storefront is served a second time from the
 * same build with a deployment profile that states no Market, so a visitor has to choose one. Chromium does the visiting
 * (`tests/cart-browser/cart-journey-market.spec.ts`); this side judges what it saw against what D24 and the owners answered.
 *
 * Substituted, as everywhere in this world: the owner seeds that are SQL (stock, display price, Quantity rule, TAX state),
 * the plain-http `localhost` origin, and the customer session (not used here: the visitor is a Guest). The second Market
 * itself is written by the owner's routines, not by SQL.
 */

const { apiPrefix } = shellAuthenticationApiContract;
const API = '/commerce-storefront-api-api/storefront/v1';
/** Any base resolves the relative path of a recorded request; the URL is only parsed. */
const RELAY_BASE = 'https://relay.invalid';
const SECOND_CODE = 'D24_CZ_B';
const FIRST_CODE = 'D24_CZ';
/** The first Market sells at 100, the second at 150: the same Variant, another price list. */
const PRICE_B = '150';

type JourneyError = DeploymentStartupFailure | JourneyFailure | PlatformError;

export interface MarketChoiceRecord {
  readonly calls: readonly string[];
  readonly firstFailingStep?: string;
  readonly observed: string;
  readonly outcome: 'FAILED' | 'PASSED';
}

/** The origin the deployments reach an owner at: the port of the owner's loopback origin, by the name `localhost`. */
const loopbackOf = (origin: string): string => {
  const { port, protocol } = new URL(origin);
  return `${protocol}//localhost:${port}`;
};

/** The profile of a deployment that serves the reference Storefront on `localhost` and states no Market. */
const profileWithoutMarket: typeof deploymentProfileOf = (fixture, identity, endpoints) => {
  const profile = deploymentProfileOf(fixture, identity, endpoints);
  const d24 = { ...profile.d24 };
  Reflect.deleteProperty(d24, 'marketId');
  Reflect.deleteProperty(d24, 'sellingLegalEntityId');
  return {
    ...profile,
    approvedHosts: [{ host: HOST, origin: `http://${HOST}` }],
    contentUses: { homepage: [], product: [] },
    d24,
    reservedPaths: ['/health', '/cart'],
  };
};

/** Seeds the second Market's facts for the Product of the world and starts the deployment that states no Market. */
const prepare = (bw: BrowserWorld) =>
  Effect.gen(function* preparing() {
    const { world } = bw;
    const { accessCase } = world;
    const { productId, unitId, variantId } = bw.products.purchasable;
    const second = yield* seedSecondMarket(accessCase, {
      businessCode: SECOND_CODE,
      sellingLegalEntityId: world.companyA,
      storefrontAppId: world.storefrontAppId,
      tenantId: world.tenantA,
    });
    const visibility = yield* assortmentPolicyOf(accessCase, {
      legalEntityId: world.companyA,
      marketId: second.marketId,
      storefrontApplicationId: world.applicationId,
      tenantId: world.tenantA,
    });
    yield* visibility({ effect: 'ALLOW' }).pipe(Effect.orDie);
    yield* visibility({ effect: 'ALLOW', purpose: 'PURCHASE' }).pipe(Effect.orDie);
    // The company's currency policy and the Storefront's currency are held already: only this Market's prices.
    yield* seedDisplayPrices(accessCase, {
      currencyCode: 'CZK',
      legalEntityId: world.companyA,
      marketId: second.marketId,
      pricesOnly: true,
      tenantId: world.tenantA,
      variants: [{ amount: PRICE_B, productId, unitId, variantId }],
    });
    // The Variant has one Stock Item for the Tenant: the stock of the first Market is shared into the second one too
    // (a second Stock Item or Backend of the same Variant is refused by Inventory's unique keys).
    yield* accessCase.admin
      .unsafe(
        `insert into inventory.stock_sharing_eligibilities
           (eligibility_id, tenant_id, customer_configuration_id, owner_configuration_id, stock_position_id,
            selling_legal_entity_id, channel, commerce_market_id, storefront_app_id, commerce_validation_evidence_ref,
            commerce_validation_observed_at, lifecycle_state, effective_from, current_revision)
         select gen_random_uuid(), tenant_id, customer_configuration_id, owner_configuration_id, stock_position_id,
                selling_legal_entity_id, channel, '${second.marketId}', storefront_app_id, commerce_validation_evidence_ref,
                commerce_validation_observed_at, lifecycle_state, effective_from, current_revision
           from inventory.stock_sharing_eligibilities
          where tenant_id = '${world.tenantA}' and commerce_market_id = '${world.marketId}' and lifecycle_state = 'CURRENT'
            and stock_position_id in (
              select p.stock_position_id from inventory.stock_positions p
                join inventory.stock_items i on i.tenant_id = p.tenant_id and i.stock_item_id = p.stock_item_id
               where i.tenant_id = '${world.tenantA}' and i.exact_selection_meaning_id = 'catalog-variant:${variantId}')`,
      )
      .pipe(Effect.orDie);
    // The company's Quantity rule state is one generation (a second write of it is a generation conflict): the open envelope
    // of the first Market is copied to the second one, revision by revision.
    yield* accessCase.admin
      .unsafe(
        `insert into commerce_customer_context.commerce_quantity_rule_revisions
           (policy_revision_id, legal_entity_id, tenant_id, scope_kind, channel_id, commerce_market_id, storefront_id,
            effective_from, effective_to, lifecycle, idempotency_key, action_invocation_id, actor_principal_id, reason,
            selector_kind, selector_resource_module_id, selector_resource_type, selector_resource_id, selector_tenant_id,
            rule_kind, quantity_target_module_id, quantity_target_resource_type, quantity_target_resource_id,
            quantity_target_tenant_id, quantity_target_divisibility_revision, quantity_unit_module_id,
            quantity_unit_resource_type, quantity_unit_resource_id, quantity_unit_tenant_id, restriction_kind, minimum,
            maximum, multiple, applicable_from, applicable_to, quantity_unit_rule_revision, audience)
         select gen_random_uuid(), legal_entity_id, tenant_id, scope_kind, channel_id, '${second.marketId}', storefront_id,
                effective_from, effective_to, lifecycle, idempotency_key || '-${second.marketId}', gen_random_uuid(),
                actor_principal_id, reason, selector_kind, selector_resource_module_id, selector_resource_type,
                selector_resource_id, selector_tenant_id, rule_kind, quantity_target_module_id, quantity_target_resource_type,
                quantity_target_resource_id, quantity_target_tenant_id, quantity_target_divisibility_revision,
                quantity_unit_module_id, quantity_unit_resource_type, quantity_unit_resource_id, quantity_unit_tenant_id,
                restriction_kind, minimum, maximum, multiple, applicable_from, applicable_to, quantity_unit_rule_revision,
                audience
           from commerce_customer_context.commerce_quantity_rule_revisions
          where tenant_id = '${world.tenantA}' and legal_entity_id = '${world.companyA}'
            and commerce_market_id = '${world.marketId}'`,
      )
      .pipe(Effect.orDie);
    const outputs: { id: string; output: BrowserWorld['output'] }[] = [];
    const { deployments } = yield* startDeployments(
      [
        {
          client: bw.deployment.client,
          fixture: bw.deployment.fixture,
          identity: {
            applicationUuid: world.applicationId,
            marketId: world.marketId,
            sellingLegalEntityId: world.companyA,
            tenantId: world.tenantA,
          },
        },
      ],
      {
        apiBaseUrl: `${loopbackOf(bw.relay.origin)}/commerce-storefront-api-api`,
        tokenUrl: `${loopbackOf(world.shellOrigin)}${apiPrefix}/auth/oauth2/token`,
      },
      outputs,
      profileWithoutMarket,
    );
    const [deployment] = deployments;
    if (deployment === undefined) {
      return yield* new JourneyFailure({ step: 'the deployment that states no Market did not start' });
    }
    return { deployment, second };
  });

const runSpec = (bw: BrowserWorld, port: number, markets: { readonly first: string; readonly second: string }) =>
  Effect.gen(function* runningSpec() {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const { denied, purchasable } = bw.products;
    const product = (one: typeof purchasable) => ({
      name: one.name,
      path: one.path,
      product: one.productId,
      unit: one.unitId,
      variant: one.variantId,
    });
    yield* fileSystem.writeFileString(
      path.join(directory, 'input.json'),
      JSON.stringify({ buyerSession: '', denied: product(denied), purchasable: product(purchasable), session: '' }),
    );
    const { code, output } = yield* runCommand({
      args: ['test', '--config', 'playwright-cart-browser.config.mts', '--grep', String.raw`(^|\s)market\.choice$`],
      directory: path.join(appDirectory, 'apps/shell-super-app'),
      environment: {
        [INPUT_VARIABLE]: path.join(directory, 'input.json'),
        ONTOS_MARKET_A: markets.first,
        ONTOS_MARKET_B: markets.second,
        [OUTPUT_VARIABLE]: path.join(directory, 'facts'),
        [PORT_VARIABLE]: String(port),
      },
      executable: './node_modules/.bin/playwright',
      what: 'The Market choice browser spec',
    });
    const text = yield* fileSystem.readFileString(path.join(directory, 'facts', 'market.choice.json')).pipe(
      Effect.mapError(
        () =>
          new JourneyFailure({
            step: `the browser run wrote no facts (exit ${String(code)}): ${output.tail().slice(-900)}`,
          }),
      ),
    );
    return yield* Schema.decodeUnknownEffect(FactsJson)(text).pipe(
      Effect.mapError(() => new JourneyFailure({ step: 'the facts of market.choice are not readable' })),
    );
  });

/** The cart calls D24 saw since a mark, as `METHOD path marketId status`, in order. */
const cartCallsSince = (bw: BrowserWorld, mark: number) =>
  bw.relay
    .calls()
    .slice(mark)
    .filter(({ request }) => request.path.startsWith(`${API}/carts`))
    .map(({ request, response }) => ({
      market: new URL(request.path, RELAY_BASE).searchParams.get('marketId') ?? '',
      method: request.method ?? '',
      path: request.path.slice(API.length).split('?')[0] ?? '',
      status: response.status,
      text: `${request.method ?? ''} ${request.path.slice(API.length).split('?')[0] ?? ''} ${new URL(request.path, RELAY_BASE).searchParams.get('marketId') ?? ''} -> ${String(response.status)}`,
    }));

const said = (facts: Facts, key: string): string => facts.steps[key] ?? '';

interface Judged {
  readonly a: string;
  readonly b: string;
  readonly bw: BrowserWorld;
  readonly calls: ReturnType<typeof cartCallsSince>;
  readonly carts: readonly {
    readonly lines: string;
    readonly market: string;
    readonly open_scope_key: string | null;
    readonly status: string;
  }[];
  readonly facts: Facts;
  readonly owners: BrowserWorld['trail']['calls'];
}

const judge = ({ a, b, calls, carts, facts, owners }: Judged): Effect.Effect<MarketChoiceRecord, JourneyError> =>
  Effect.gen(function* judging() {
    const offered = said(facts, 'choice1.buttons');
    const addedStatus = said(facts, 'addA.status');
    const cartA2Text = said(facts, 'cartA2.text');
    // The choice page: asked before the address, the owner's choices, none preselected, no script, not indexable.
    yield* check(
      said(facts, 'choice1.status') === '409',
      `the first visit answered ${said(facts, 'choice1.status')}, not 409`,
    );
    yield* check(
      said(facts, 'choice1.title') === 'Vyberte, kde nakupujete',
      `the choice page says ${said(facts, 'choice1.title')}`,
    );
    yield* check(said(facts, 'choice1.group') === '1', 'the choices are not one labelled group “Trh”');
    yield* check(
      offered === 'D24_CZ (CZK) | D24_CZ_B (CZK)' || offered === 'D24_CZ_B (CZK) | D24_CZ (CZK)',
      `the choice page offers ${offered}`,
    );
    yield* check(said(facts, 'choice1.robots') === 'noindex', 'the choice page is indexable');
    yield* check(said(facts, 'choice1.lang') === 'cs', `the choice page is in ${said(facts, 'choice1.lang')}`);
    yield* check(said(facts, 'choice1.script') === '0', 'the choice page needs a script');
    yield* check(said(facts, 'choice1.addOffered') === '0', 'the choice page offers Add before a Market is chosen');
    yield* check(
      said(facts, 'choice1.namesProduct') === 'false',
      'the choice page names the Product before a Market is chosen',
    );
    // Market A: chosen by keyboard, the Product page and Add.
    yield* check(said(facts, 'pdpA.cookie') === 'true', 'the choice set no cookie');
    yield* check(
      addedStatus === '201' || addedStatus === '200',
      `the add for A answered ${addedStatus}: ${said(facts, 'addA.text')}`,
    );
    yield* check(said(facts, 'addA.state') === 'ADDED', `the add for A said ${said(facts, 'addA.text')}`);
    yield* check(
      said(facts, 'cartA.state') === 'LINES' && said(facts, 'cartA.text').includes('100'),
      `the Cart of A shows ${said(facts, 'cartA.text')}`,
    );
    // Market B: asked again, another and empty Cart, its own price.
    yield* check(said(facts, 'choice2.status') === '409', `the second visit answered ${said(facts, 'choice2.status')}`);
    yield* check(
      said(facts, 'cartB0.state') === 'EMPTY',
      `the Cart of B before an add is ${said(facts, 'cartB0.state')}`,
    );
    yield* check(said(facts, 'addB.state') === 'ADDED', `the add for B said ${said(facts, 'addB.text')}`);
    yield* check(
      said(facts, 'cartB.state') === 'LINES' && said(facts, 'cartB.text').includes('150'),
      `the Cart of B shows ${said(facts, 'cartB.text')}`,
    );
    // Back to A: untouched.
    yield* check(
      said(facts, 'cartA2.state') === 'LINES' &&
        said(facts, 'cartA2.lines') === '1' &&
        said(facts, 'cartA2.quantity') === said(facts, 'cartA.quantity') &&
        cartA2Text.includes('100') &&
        !cartA2Text.includes('150'),
      `the Cart of A after B is ${cartA2Text}`,
    );
    // The choice lost: the BFF refuses, the page changes nothing, and the next address asks again.
    yield* check(
      said(facts, 'addLost.status') === '409' && said(facts, 'addLost.code') === 'MARKET_SELECTION_REQUIRED',
      `the add with no choice answered ${said(facts, 'addLost.status')} ${said(facts, 'addLost.code')}`,
    );
    yield* check(said(facts, 'addLost.state') === 'UNAVAILABLE', `the page said ${said(facts, 'addLost.text')}`);
    yield* check(
      said(facts, 'choice3.status') === '409',
      `the visit after the loss answered ${said(facts, 'choice3.status')}`,
    );
    // D24: every Cart call carried the chosen Market, and none was made for the refused add.
    yield* check(
      calls.length > 0 && calls.every(({ market }) => market === a || market === b),
      `a Cart call carried another Market: ${calls.map(({ text }) => text).join(' | ')}`,
    );
    const additions = calls.filter(({ method, path }) => method === 'POST' && path.includes('/carts/current/lines'));
    yield* check(
      additions.length === 2 && additions[0]?.market === a && additions[1]?.market === b,
      `D24 saw the additions ${additions.map(({ text }) => text).join(' | ')}, not one for A then one for B`,
    );
    yield* check(
      additions.every(({ status }) => status < 300),
      'an addition was refused by D24',
    );
    const reads = calls.filter(({ method }) => method === 'GET');
    yield* check(
      reads.some(({ market, status }) => market === b && status === 200) && reads.some(({ market }) => market === a),
      'D24 was not read for both Markets',
    );
    // The owners answer for the Market: Customer Context verifies each purpose, Pricing prices B at 150.
    const verified = owners.filter(({ path }) => path.endsWith('verify-purchase-purpose-context'));
    yield* check(
      verified.length >= 2 &&
        verified.every(
          ({ status }) => status === 200 && !/MARKET_NOT_ELIGIBLE/u.test(verified.map(({ body }) => body).join('')),
        ),
      `Customer Context verified ${verified.length} purposes: ${verified.map(({ status }) => String(status)).join(', ')}`,
    );
    const priced = owners.filter(({ path }) => path.endsWith('purchase-purpose-pricing')).map(({ body }) => body);
    yield* check(
      priced.some((body) => body.includes('"amount":"100')) && priced.some((body) => body.includes('"amount":"150')),
      'Pricing did not price the Variant at both price lists',
    );
    // The Cart owner: one OPEN Cart for each exact scope, the two scopes differ by Market only.
    const open = carts.filter(({ status }) => status === 'OPEN');
    yield* check(open.length === 2, `the Cart owner holds ${String(open.length)} OPEN Carts, not two`);
    yield* check(
      new Set(open.map(({ open_scope_key: key }) => key)).size === 2 &&
        open.every(({ open_scope_key: key }) => key !== null),
      'the two OPEN Carts do not have two different scope keys',
    );
    // The Market is part of the scope key (`36:<marketId>`); the intended context states only the seller and its verification.
    yield* check(
      open.some(({ open_scope_key: key }) => key?.includes(`|36:${a}|`) === true) &&
        open.some(({ open_scope_key: key }) => key?.includes(`|36:${b}|`) === true),
      'the stored Carts do not name the Markets they are held for',
    );
    return {
      calls: calls.map(({ text }) => text),
      observed: `a Guest with no Market chose by keyboard on the choice page, held a Cart for A (100) and another for B (150), found A's untouched, and an add with the choice lost was refused 409 MARKET_SELECTION_REQUIRED; D24 saw ${calls.map(({ text }) => text).join(' | ')}`,
      outcome: 'PASSED',
    } satisfies MarketChoiceRecord;
  });

/** Runs the journey and judges it: the page's facts against D24's calls and the owners' stored Carts. */
export const marketChoiceJourney = (bw: BrowserWorld) =>
  Effect.gen(function* marketChoice() {
    const { world } = bw;
    const { deployment, second } = yield* prepare(bw);
    const mark = bw.relay.calls().length;
    const ownerSince = bw.trail.calls.length;
    const facts = yield* runSpec(bw, deployment.port, {
      first: `${FIRST_CODE} (CZK)`,
      second: `${SECOND_CODE} (CZK)`,
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const calls = cartCallsSince(bw, mark);
    const a = world.marketId;
    const b = second.marketId;
    const sql = <Row extends object>(statement: string) =>
      world.accessCase.admin.unsafe<Row>(statement).pipe(Effect.orDie);
    const carts = yield* sql<{
      readonly lines: string;
      readonly market: string;
      readonly open_scope_key: string | null;
      readonly status: string;
    }>(
      `select c.status, c.open_scope_key, c.intended_context::text as market,
              (select count(*)::text from commerce_cart.cart_revisions r where r.cart_id = c.cart_id) as lines
         from commerce_cart.carts c where c.tenant_id = '${world.tenantA}' order by c.last_intent_change_at`,
    );
    const owners = bw.trail.calls.slice(ownerSince);
    const dump = {
      calls: calls.map(({ text }) => text),
      carts,
      facts: facts.steps,
      owners: owners.map(({ owner, path, status }) => `${owner} ${path} ${String(status)}`),
    };
    yield* fileSystem.makeDirectory(`${appDirectory}/.cache/cart-browser`, { recursive: true }).pipe(Effect.ignore);
    yield* fileSystem
      .writeFileString(`${appDirectory}/.cache/cart-browser/market-choice-run.json`, JSON.stringify(dump, undefined, 2))
      .pipe(Effect.ignore);
    return yield* judge({ a, b, bw, calls, carts, facts, owners });
  });
