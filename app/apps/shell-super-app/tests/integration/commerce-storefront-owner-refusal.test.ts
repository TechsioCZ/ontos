import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontRetailAddressBookAddResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/retail-address-book.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { expectCatalogued } from '../support/commerce-storefront-problems.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  captureShellLog,
  entriesOf,
  expectOwnersCalled,
  followedCorrelationId,
  keepsSecretsOutOfLogs,
  logOf,
  logsOf,
  makeLedger,
  recordsOf,
  recordingWorld,
  remember,
  rememberEnvironment,
  rememberingEnvironment,
  rememberSession,
} from '../support/commerce-storefront-evidence.ts';
import type { Ledger } from '../support/commerce-storefront-evidence.ts';
import {
  assortment,
  catalog,
  customerContext,
  edge,
  makeWorld,
  registry,
  signIn,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { Unit } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The owner's own record of a call it refuses at principal authentication (#1426; #1427 row SEC-01, contract item 1 of
 * the deployment and Core contracts). Catalog and Assortment are started trusting another gateway issuer than the
 * Shell's, so every call the edge makes to them carries an assertion they do not accept: the real verifier of each real
 * owner refuses it, and nothing is substituted. Each owner must record the refusal under the request's correlation and
 * trace identifiers, naming itself, the entrypoint and the class of refusal, and never the credential. The answer to
 * the client is the declared problem of an unavailable owner, as for any other failure of that owner. A customer route
 * cannot be refused this way here: the Shell resolves the customer's identity through Customer Context first, so a
 * Customer Context that trusts another issuer refuses the Shell's own call before the edge reaches it. The Action
 * transport shares the helper and is proven by Core's unit test.
 */

const AddedSchema = Schema.fromJsonString(StorefrontRetailAddressBookAddResponseSchema);

const dependencies = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

const FOREIGN_ISSUER = 'https://foreign-gateway.example.test';
const READ_REFUSAL = 'A governed Read was refused at principal authentication';
const REFUSING = [catalog, assortment] as const;

/** Every process is remembered by its secrets; the two refusing owners also trust another issuer than the Shell's. */
const refusingIssuer = (ledger: Ledger) => (unit: Unit, environment: Readonly<Record<string, string>>) =>
  rememberEnvironment(
    ledger,
    REFUSING.some((refusing) => refusing === unit)
      ? { ...environment, ONTOS_GATEWAY_ISSUER: FOREIGN_ISSUER }
      : environment,
  );

/** A trace context whose trace id is the second field. */
const traceOf = (correlationId: string) => {
  const hex = correlationId
    .replaceAll(/[^0-9a-f]/gu, '')
    .padEnd(32, '0')
    .slice(0, 32);
  return { traceId: hex, traceparent: `00-${hex}-${hex.slice(0, 16)}-01` };
};

/** The ids a followed request is sent with. */
const trace = (correlationId: string) => ({ correlationId, traceparent: traceOf(correlationId).traceparent });

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'an owner that refuses a call at principal authentication',
  (suite) => {
    suite.effect(
      'records the refusal of a Read under the correlation id, names its owner and keeps the credential out',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* ownerRefusal() {
              const shellLog: string[] = [];
              yield* captureShellLog(shellLog);
              const ledger = makeLedger();
              const world = recordingWorld(
                yield* makeWorld(accessCase, dependencies, {
                  routeDeadlineMillis: 60_000,
                  unitEnvironment: refusingIssuer(ledger),
                }),
                ledger,
              );
              const bearer = yield* world.accessToken(world.storefront);
              const productId = yield* uuid;
              // A customer of a healthy owner is served beside the refusals, and what identifies the customer is
              // among the values no log may hold.
              const cookie = yield* signIn(world);
              rememberSession(ledger, cookie);
              for (const [name, value] of [
                ['customer e-mail', world.customer.email],
                ['retail profile id', world.customer.profileId],
                ['retail profile party id', world.customer.partyId],
              ] as const) {
                remember(ledger, name, value);
              }
              const served = yield* world.storefrontCall({
                bearer,
                cookie,
                path: `retail-profiles/${world.customer.profileId}`,
              });
              expect({ status: served.status, text: served.text }).toMatchObject({ status: 200 });
              const followed = [
                {
                  correlationId: yield* followedCorrelationId('refused-list'),
                  failedOwner: 'catalog',
                  ownerCapability: 'commerce.catalog.api.customer-product-page',
                  ownersCalled: ['storefront-registry', 'catalog'],
                  path: 'products?locale=en',
                  readKey: 'commerce.catalog.api.customer-product-page',
                  unit: catalog,
                },
                {
                  correlationId: yield* followedCorrelationId('refused-detail'),
                  failedOwner: 'assortment',
                  // Product detail declares multiple Assortment reads, so only the owner is unambiguous.
                  ownerCapability: null,
                  ownersCalled: ['storefront-registry', 'assortment'],
                  path: `products/${productId}?locale=en`,
                  readKey: 'commerce.assortment.api.storefront-product-visibility',
                  unit: assortment,
                },
              ] as const;
              for (const { correlationId, path } of followed) {
                const answer = yield* world.storefrontCall({
                  bearer,
                  correlationId,
                  path,
                  traceparent: traceOf(correlationId).traceparent,
                });
                // The answer to the client is the declared problem of an unavailable owner, as before.
                expect({ path, status: answer.status, text: answer.text }).toMatchObject({ status: 503 });
              }

              const logs = yield* logsOf(world, shellLog);
              const edgeLog = logOf(logs, edge);
              for (const { correlationId, failedOwner, ownerCapability, ownersCalled, readKey, unit } of followed) {
                // Contract item 1: the refusing owner's own record, found by correlation id.
                const [record, ...more] = entriesOf(logOf(logs, unit), correlationId, READ_REFUSAL);
                expect(more, unit).toStrictEqual([]);
                for (const part of [
                  `'${readKey}'`,
                  `'${readKey.split('.api.')[0]}'`,
                  `'${traceOf(correlationId).traceId}'`,
                  "refusal: 'unauthenticated'",
                ]) {
                  expect(record, `${unit}: ${part}`).toContain(part);
                }
                // The owner that was not asked wrote none, and the Registry, which accepted its call, served it.
                expect(entriesOf(logOf(logs, registry), correlationId, READ_REFUSAL), registry).toStrictEqual([]);
                // Contract item 2: the edge names the refusing owner and a capability only when unambiguous.
                const records = recordsOf(edgeLog, correlationId);
                expect(records, correlationId).toHaveLength(1);
                expect(records[0], correlationId).toMatchObject({ failedOwner });
                if (ownerCapability === null) {
                  expect(records[0], correlationId).not.toHaveProperty('ownerCapability');
                } else {
                  expect(records[0]?.['ownerCapability'], correlationId).toBe(ownerCapability);
                }
                expectOwnersCalled(records[0], ownersCalled);
              }

              keepsSecretsOutOfLogs(ledger, logs, [edge]);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
    suite.effect(
      'answers INTERNAL_ERROR for a defect inside an owner and records it without any value of the row',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* ownerDefect() {
              const shellLog: string[] = [];
              yield* captureShellLog(shellLog);
              const ledger = makeLedger();
              const world = recordingWorld(
                yield* makeWorld(accessCase, dependencies, {
                  routeDeadlineMillis: 60_000,
                  unitEnvironment: rememberingEnvironment(ledger),
                }),
                ledger,
              );
              const bearer = yield* world.accessToken(world.storefront);
              const cookie = yield* signIn(world);
              rememberSession(ledger, cookie);
              remember(ledger, 'customer e-mail', world.customer.email);
              remember(ledger, 'retail profile id', world.customer.profileId);
              remember(ledger, 'retail profile party id', world.customer.partyId);
              const marker = `Defekt-${(yield* uuid).slice(0, 8)}`;
              remember(ledger, 'label of the corrupt row', marker);
              const base = `retail-profiles/${world.customer.profileId}/addresses`;
              const added = yield* world.storefrontCall({
                bearer,
                body: {
                  label: marker,
                  postalAddress: { addressLine1: 'Dlouha 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' },
                  purposes: ['DELIVERY'],
                },
                cookie,
                idempotencyKey: `defect-${marker}`,
                path: base,
              });
              expect({ status: added.status, text: added.text }).toMatchObject({ status: 201 });
              // The owner's own row now holds a value its published result cannot carry: its real code, with its real
              // validation, fails. Nothing is substituted.
              const corrupt = '9'.repeat(500);
              remember(ledger, 'corrupt postal code', corrupt);
              yield* world.sql(
                `update commerce_customer_context.saved_addresses set postal_code = '${corrupt}'
                 where customer_profile_id = '${world.customer.profileId}'`,
              );
              const { address } = Schema.decodeUnknownSync(AddedSchema)(added.text);
              const read = yield* followedCorrelationId('owner-defect-read');
              const change = yield* followedCorrelationId('owner-defect-change');
              const readAnswer = yield* world.storefrontCall({ bearer, cookie, path: base, ...trace(read) });
              const changeAnswer = yield* world.storefrontCall({
                bearer,
                body: { label: 'Zmena' },
                cookie,
                idempotencyKey: `defect-change-${marker}`,
                ifMatch: '"1"',
                method: 'PATCH',
                path: `${base}/${address.addressId}`,
                ...trace(change),
              });
              // A Read the owner cannot validate degrades like any unreadable owner; a change it cannot validate is the
              // route's defect. Neither answer holds a value of the row.
              yield* expectCatalogued(world, readAnswer, {
                code: 'CUSTOMER_DATA_UNAVAILABLE',
                correlationId: read,
                status: 503,
              });
              yield* expectCatalogued(world, changeAnswer, {
                code: 'INTERNAL_ERROR',
                correlationId: change,
                status: 500,
              });
              for (const answer of [readAnswer, changeAnswer]) {
                expect(answer.text).not.toContain(marker);
                expect(answer.text).not.toContain(corrupt);
              }

              const logs = yield* logsOf(world, shellLog);
              const ownerLog = logOf(logs, customerContext);
              const edgeLog = logOf(logs, edge);
              const [readRecord, ...moreReads] = entriesOf(ownerLog, read, 'A governed Read did not succeed');
              expect(moreReads).toStrictEqual([]);
              for (const part of [
                "'read_result_invalid'",
                "'ReadResultValidationError'",
                "'commerce.customer-context.api.saved-address-list'",
              ]) {
                expect(readRecord, part).toContain(part);
              }
              const [changeRecord, ...moreChanges] = entriesOf(ownerLog, change, 'An Action request did not succeed');
              expect(moreChanges).toStrictEqual([]);
              for (const part of [
                "'action_result_invalid'",
                "'ActionResultValidationError'",
                `'${traceOf(change).traceId}'`,
                "'commerce.customer-context.update-saved-address'",
              ]) {
                expect(changeRecord, part).toContain(part);
              }
              const [edgeRead] = recordsOf(edgeLog, read);
              expect(edgeRead).toMatchObject({
                failedOwner: 'commerce-customer-context',
                outcomeClass: 'owner_unavailable',
                ownerCapability: 'commerce.customer-context.api.saved-address-list',
                status: '503',
              });
              const [edgeChange] = recordsOf(edgeLog, change);
              expect(edgeChange).toMatchObject({
                failedOwner: 'commerce-customer-context',
                outcomeClass: 'defect',
                outcomeCode: 'INTERNAL_ERROR',
                status: '500',
              });
              // The change also reads Customer Context's record of it, so the record names the owner, not a capability.
              expect(edgeChange).not.toHaveProperty('ownerCapability');
              keepsSecretsOutOfLogs(ledger, logs, [edge]);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
