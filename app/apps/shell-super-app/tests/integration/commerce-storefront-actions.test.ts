import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Deferred, Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  StorefrontRetailAddressBookAddResponseSchema,
  StorefrontRetailAddressBookUpdateResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/retail-address-book.ts';
import { nativePortList } from '../../../../scripts/integration/support/symmy-c14-product-runtime.mts';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  revokeRetailPermission,
  seedPortalAccount,
  seedRetailProfile,
} from '../support/commerce-storefront-customer.ts';
import { expectCatalogued } from '../support/commerce-storefront-problems.ts';
import {
  customerContext,
  diagnostics,
  edge,
  makeWorld,
  signIn,
  storefrontCorrelationId,
  withRouteDeadline,
} from '../support/commerce-storefront-world.ts';
import type { Answer, ShellInterceptor, Unit, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { startCommitLossRelay } from '../support/postgres-commit-loss-relay.ts';
import type { CommitLossRelay } from '../support/postgres-commit-loss-relay.ts';
import { startTcpFaultProxy } from '../support/tcp-fault-proxy.ts';
import type { TcpFaultProxy } from '../support/tcp-fault-proxy.ts';

/*
 * Customer changes on the composed Commerce Storefront API (#1423; #1427 rows ACT-01, ACT-04, ACT-05 and the change
 * codes of RD-08). Every effect is counted in the owner's own tables and in Core's invocation records. Faults are
 * injected between the real processes: a lost owner reply and elapsed deadlines at the Shell's module transport, a
 * lost `COMMIT` acknowledgement between Customer Context and PostgreSQL, and a lost authorization engine. A storefront
 * that got no answer repeats the same request with the same Idempotency-Key (ADR-0037): a recorded change answers as
 * the first send did, marked `Idempotent-Replayed`, and an unrecorded or open one is sent to the owner again.
 */

/** Routes whose deadline is a proof of its own; every other route of the suite gets a generous one. */
const AFTER_SEND_ROUTE = 'retail-address-book.set-default-delivery';
const BEFORE_SEND_ROUTE = 'retail-address-book.clear-default-delivery';
const PROVOKED_DEADLINE_MILLIS = 20_000;

const AddedSchema = Schema.fromJsonString(StorefrontRetailAddressBookAddResponseSchema);
const UpdatedSchema = Schema.fromJsonString(StorefrontRetailAddressBookUpdateResponseSchema);

const address = (line: string) => ({ addressLine1: line, city: 'Praha', countryCode: 'CZ', postalCode: '11000' });
const addition = (line: string, purposes: readonly string[] = ['BILLING', 'DELIVERY'], label = 'Doma') => ({
  label,
  postalAddress: address(line),
  purposes,
});

const expectStatus = Effect.fn(function* expectStatus(world: World, answer: Answer, status: number) {
  const log =
    answer.status === status
      ? ''
      : `${status} expected, got ${answer.status}: ${answer.text}\n${yield* diagnostics(world)}`;
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status });
});

/** The entity tag of a revision, as `ETag` answers it and `If-Match` states it. */
const entityTag = (revision: number) => `"${revision}"`;

/** One person with one bound Retail profile, signed in at the storefront. */
const seedShopper = Effect.fn(function* seedShopper(world: World, withoutRun: readonly string[] = []) {
  const scope = { legalEntityId: world.companyA, tenantId: world.tenantA };
  const account = yield* seedPortalAccount(world.accessCase, scope, world.accessCase.companies, withoutRun);
  const profile = yield* seedRetailProfile(world.accessCase, scope, account.principalId, account);
  const bearer = yield* world.accessToken(world.storefront);
  const cookie = yield* signIn(world, account.email);
  /** A change of the Retail profile the path names, as this person. */
  const changeOf =
    (profileId: string) =>
    (path: string, body: Schema.JsonObject | undefined, idempotencyKey: string, method = 'POST', ifMatch?: string) =>
      world.storefrontCall({
        bearer,
        body,
        cookie,
        idempotencyKey,
        ifMatch,
        method,
        path: `retail-profiles/${profileId}/${path}`,
      });
  return {
    change: changeOf(profile.profileId),
    /** The same change naming another profile than the person's own. */
    changeOf,
    principalId: account.principalId,
    profile,
    read: (path = '') => world.storefrontCall({ bearer, cookie, path: `retail-profiles/${profile.profileId}${path}` }),
    scope,
  };
});

type Shopper = Effect.Success<ReturnType<typeof seedShopper>>;

/** A change answered as the first send was, by the owner, with nothing run again. */
const expectReplayed = Effect.fn(function* expectReplayed(world: World, answer: Answer, first: Answer) {
  yield* expectStatus(world, answer, first.status);
  expect({ status: answer.status, text: answer.text }).toStrictEqual({ status: first.status, text: first.text });
  expect(answer.headers.get('idempotent-replayed')).toBe('true');
});

/** Everything a change of this customer can leave behind: owner rows, Core events and the invocations themselves. */
const effectsOf = (world: World, shopper: Shopper) =>
  world.accessCase.admin
    .unsafe<{
      readonly addresses: string;
      readonly defaults: string;
      readonly domain_events: number;
      readonly invocations: number;
      readonly outbox_messages: number;
    }>(
      `select
         (select coalesce(jsonb_agg(to_jsonb(a) order by a.saved_address_id), '[]')::text
            from commerce_customer_context.saved_addresses a
           where a.tenant_id = '${world.tenantA}' and a.customer_profile_id = '${shopper.profile.profileId}') as addresses,
         (select coalesce(jsonb_agg(to_jsonb(d) order by to_jsonb(d)::text), '[]')::text
            from commerce_customer_context.customer_address_defaults d
           where d.tenant_id = '${world.tenantA}') as defaults,
         (select count(*)::int from core.action_invocations where principal_id = '${shopper.principalId}') as invocations,
         (select count(*)::int from core.domain_events e join core.action_invocations i using (action_invocation_id)
           where i.principal_id = '${shopper.principalId}') as domain_events,
         (select count(*)::int from core.outbox_messages m
            join core.domain_events e using (domain_event_id)
            join core.action_invocations i on i.action_invocation_id = e.action_invocation_id
           where i.principal_id = '${shopper.principalId}') as outbox_messages`,
    )
    .pipe(
      Effect.map(([row]) => row),
      Effect.orDie,
    );

/**
 * Another content under the key is refused, and another customer who sends the same request under the same key, naming
 * this customer's profile, is refused and learns nothing; none of them adds anything.
 */
const hidesEveryOtherChange = Effect.fn(function* hidesEveryOtherChange(
  world: World,
  shopper: Shopper,
  body: Schema.JsonObject,
  key: string,
) {
  const before = yield* effectsOf(world, shopper);
  yield* expectCatalogued(world, yield* shopper.change('addresses', addition('Jiná 5'), key), {
    code: 'ACTION_IDEMPOTENCY_CONFLICT',
    status: 422,
  });
  const other = yield* seedShopper(world);
  const naming = yield* other.changeOf(shopper.profile.profileId)('addresses', body, key);
  expect([403, 404], naming.text).toContain(naming.status);
  expect(naming.headers.get('idempotent-replayed')).toBeNull();
  expect(naming.text).not.toContain('addressLine1');
  expect(yield* effectsOf(world, shopper)).toStrictEqual(before);
});

/** The Core records of one storefront idempotency key of this customer, with what its commit published. */
const invocationsOf = (world: World, shopper: Shopper, idempotencyKey: string) =>
  world.accessCase.admin
    .unsafe<{
      readonly action_invocation_id: string;
      readonly action_key: string;
      readonly correlation_id: string | null;
      readonly domain_events: number;
      readonly legal_entity_id: string;
      readonly status: string;
    }>(
      `select i.action_invocation_id::text, i.action_key, i.correlation_id, i.legal_entity_id::text, i.status,
              (select count(*)::int from core.domain_events e where e.action_invocation_id = i.action_invocation_id)
                as domain_events
       from core.action_invocations i
       where i.tenant_id = '${world.tenantA}' and i.principal_id = '${shopper.principalId}'
         and i.idempotency_key = '${idempotencyKey}'`,
    )
    .pipe(Effect.orDie);

/** Exactly one invocation of the key, committed once. */
const expectOneCommit = Effect.fn(function* expectOneCommit(world: World, shopper: Shopper, key: string) {
  const rows = yield* invocationsOf(world, shopper, key);
  expect(rows).toHaveLength(1);
  const [invocation] = rows;
  expect(invocation).toMatchObject({
    correlation_id: storefrontCorrelationId,
    domain_events: 1,
    legal_entity_id: world.companyA,
    status: 'succeeded',
  });
  return invocation?.action_invocation_id ?? '';
});

const addressCount = (world: World, shopper: Shopper) =>
  world.accessCase.admin
    .unsafe<{ readonly total: number }>(
      `select count(*)::int as total from commerce_customer_context.saved_addresses
       where tenant_id = '${world.tenantA}' and customer_profile_id = '${shopper.profile.profileId}'`,
    )
    .pipe(
      Effect.map(([row]) => row?.total ?? -1),
      Effect.orDie,
    );

/** The governed Read evidence Customer Context recorded for this customer's own questions. */
const lookupEvidenceOf = (world: World, shopper: Shopper) =>
  world.accessCase.admin
    .unsafe<{ readonly outcome: string; readonly serving_module_key: string }>(
      `select distinct outcome, serving_module_key from core.data_access_events
       where tenant_id = '${world.tenantA}' and principal_id = '${shopper.principalId}'
         and evidence_policy_key = 'commerce.customer-context.api.customer-change-commit.evidence.v1'`,
    )
    .pipe(Effect.orDie);

/** A failure inside the owner's business transaction: the address cannot be written while the effect runs. */
const withUnwritableAddresses = <Value, Failure, Requirements>(
  world: World,
  effect: Effect.Effect<Value, Failure, Requirements>,
) => {
  const sql = (statement: string) => world.accessCase.admin.unsafe(statement).pipe(Effect.asVoid, Effect.orDie);
  return sql(
    `create function commerce_customer_context.act05_refuse_write() returns trigger language plpgsql
     as $$ begin raise exception 'ACT-05 injected failure'; end $$`,
  ).pipe(
    Effect.andThen(
      sql(
        `create trigger act05_refuse_write before insert or update on commerce_customer_context.saved_addresses
         for each row execute function commerce_customer_context.act05_refuse_write()`,
      ),
    ),
    Effect.andThen(effect),
    Effect.ensuring(sql('drop function commerce_customer_context.act05_refuse_write() cascade')),
  );
};

/**
 * ACT-05: a change whose business transaction failed is recorded and uncommitted, so it is OPEN. Its repeat, the same
 * request with the same key and content, is sent to the owner again and commits once, under the same invocation.
 */
const repeatsOnlyAnOpenChange = Effect.fn(function* repeatsOnlyAnOpenChange(world: World, shopper: Shopper) {
  const key = 'act05-open';
  const body = addition('Otevřená 9');
  const failed = yield* withUnwritableAddresses(world, shopper.change('addresses', body, key));
  expect(failed.status, failed.text).toBeGreaterThanOrEqual(500);
  expect(yield* addressCount(world, shopper)).toBe(0);
  const rows = yield* invocationsOf(world, shopper, key);
  expect(rows).toHaveLength(1);
  const [recorded] = rows;
  const invocationId = recorded?.action_invocation_id ?? '';
  expect(recorded?.status).not.toBe('succeeded');
  expect(recorded?.domain_events).toBe(0);

  // Another content under the open key is refused and writes and dispatches nothing.
  const open = yield* effectsOf(world, shopper);
  yield* expectCatalogued(world, yield* shopper.change('addresses', addition('Jiná 9'), key), {
    code: 'ACTION_IDEMPOTENCY_CONFLICT',
    status: 422,
  });
  expect(yield* effectsOf(world, shopper)).toStrictEqual(open);

  // The open change is sent again: it is the first commit, so it is not answered as a replay.
  const resent = yield* shopper.change('addresses', body, key);
  yield* expectStatus(world, resent, 201);
  expect(resent.headers.get('idempotent-replayed')).toBeNull();
  expect(yield* expectOneCommit(world, shopper, key)).toBe(invocationId);
  expect(yield* addressCount(world, shopper)).toBe(1);
  // Now recorded, the same request answers the committed reply again.
  yield* expectReplayed(world, yield* shopper.change('addresses', body, key), resent);
  expect(yield* expectOneCommit(world, shopper, key)).toBe(invocationId);
  expect(yield* lookupEvidenceOf(world, shopper)).toContainEqual({
    outcome: 'allowed',
    serving_module_key: 'commerce.customer-context',
  });
});

/** What a change states besides its path and key: a body, the revision in `If-Match`, or both. */
interface Stated {
  readonly body?: Schema.JsonObject;
  readonly ifMatch?: string;
}

interface Step extends Stated {
  /** The same key with another canonical business input. */
  readonly changed: Stated;
  readonly key: string;
  readonly method?: string;
  readonly path: string;
  /** `201` for a create, `204` for a removal, `200` for a PATCH or PUT. */
  readonly status: 200 | 201 | 204;
}

const run = (shopper: Shopper, step: Step, stated: Stated = step) =>
  shopper.change(step.path, stated.body, step.key, step.method, stated.ifMatch);

/**
 * ACT-04 for one Action: the first request commits one effect; the same key and content answers the same reply, marked
 * `Idempotent-Replayed`, and adds nothing; the same key with other content is `422` and adds nothing.
 */
const commitsOnce = Effect.fn(function* commitsOnce(world: World, shopper: Shopper, step: Step) {
  const before = yield* effectsOf(world, shopper);
  const first = yield* run(shopper, step);
  yield* expectStatus(world, first, step.status);
  expect(first.headers.get('idempotent-replayed')).toBeNull();
  const committed = yield* effectsOf(world, shopper);
  expect(committed).not.toStrictEqual(before);
  expect(committed?.invocations).toBe((before?.invocations ?? 0) + 1);
  yield* expectOneCommit(world, shopper, step.key);

  yield* expectReplayed(world, yield* run(shopper, step), first);
  yield* expectCatalogued(world, yield* run(shopper, step, step.changed), {
    code: 'ACTION_IDEMPOTENCY_CONFLICT',
    status: 422,
  });
  expect(yield* effectsOf(world, shopper)).toStrictEqual(committed);
  yield* expectOneCommit(world, shopper, step.key);
  return first;
});

/** ACT-04: all seven saved address Actions, and every key still answering its original reply after later changes. */
const repeatsEveryAction = Effect.fn(function* repeatsEveryAction(world: World, shopper: Shopper) {
  const add: Step = {
    body: addition('Dlouhá 1'),
    changed: { body: addition('Dlouhá 1', ['BILLING', 'DELIVERY'], 'Jinam') },
    key: 'act04-add',
    path: 'addresses',
    status: 201,
  };
  const added = yield* commitsOnce(world, shopper, add);
  const { addressId, revision } = Schema.decodeUnknownSync(AddedSchema)(added.text).address;
  expect(added.headers.get('location')).toBe(
    `/commerce-storefront-api-api/storefront/v1/retail-profiles/${shopper.profile.profileId}/addresses/${addressId}`,
  );
  expect(added.headers.get('etag')).toBe(entityTag(revision));
  const selection = { addressId };
  const steps: readonly Step[] = [
    {
      body: { label: 'Práce' },
      changed: { body: { label: 'Chata' }, ifMatch: entityTag(1) },
      ifMatch: entityTag(1),
      key: 'act04-update',
      method: 'PATCH',
      path: `addresses/${addressId}`,
      status: 200,
    },
    {
      body: selection,
      changed: { body: selection, ifMatch: entityTag(5) },
      ifMatch: entityTag(0),
      key: 'act04-set-billing',
      method: 'PUT',
      path: 'default-addresses/billing',
      status: 200,
    },
    {
      body: selection,
      changed: { body: selection, ifMatch: entityTag(5) },
      ifMatch: entityTag(1),
      key: 'act04-set-delivery',
      method: 'PUT',
      path: 'default-addresses/delivery',
      status: 200,
    },
    {
      changed: { ifMatch: entityTag(3) },
      ifMatch: entityTag(2),
      key: 'act04-clear-billing',
      method: 'DELETE',
      path: 'default-addresses/billing',
      status: 204,
    },
    {
      changed: { ifMatch: entityTag(4) },
      ifMatch: entityTag(3),
      key: 'act04-clear-delivery',
      method: 'DELETE',
      path: 'default-addresses/delivery',
      status: 204,
    },
    {
      changed: { ifMatch: entityTag(3) },
      ifMatch: entityTag(2),
      key: 'act04-remove',
      method: 'DELETE',
      path: `addresses/${addressId}`,
      status: 204,
    },
  ];
  const replies: (readonly [Step, Answer])[] = [[add, added]];
  for (const step of steps) {
    replies.push([step, yield* commitsOnce(world, shopper, step)]);
  }

  // Long after later changes each key still answers what it committed then: nothing is resurrected or applied again.
  const settled = yield* effectsOf(world, shopper);
  for (const [step, reply] of replies) {
    const late = yield* run(shopper, step);
    expect({ status: late.status, text: late.text }, step.key).toStrictEqual({
      status: reply.status,
      text: reply.text,
    });
    expect(late.headers.get('idempotent-replayed'), step.key).toBe('true');
  }
  expect(yield* effectsOf(world, shopper)).toStrictEqual(settled);
  expect(settled).toMatchObject({ domain_events: 7, invocations: 7 });
});

/** Two requests of one intent at the same moment commit one effect. */
const repeatsAtOnce = Effect.fn(function* repeatsAtOnce(world: World, shopper: Shopper) {
  const step: Step = {
    body: addition('Souběžná 2'),
    changed: { body: addition('Souběžná 3') },
    key: 'act04-parallel',
    path: 'addresses',
    status: 201,
  };
  const before = yield* addressCount(world, shopper);
  const answers = yield* Effect.all([run(shopper, step), run(shopper, step)], { concurrency: 2 });
  const served = answers.filter(({ status }) => status === 201);
  expect(served.length, answers.map(({ text }) => text).join('\n')).toBeGreaterThan(0);
  expect(new Set(served.map(({ text }) => text)).size).toBe(1);
  for (const refused of answers.filter(({ status }) => status !== 201)) {
    // The loser may only be told that the outcome is not confirmed or already settled, never that nothing happened.
    expect(refused.text).toMatch(/ACTION_(?:COMMIT_UNCONFIRMED|ALREADY_COMMITTED|REVISION_CONFLICT)/u);
  }
  expect(yield* addressCount(world, shopper)).toBe(before + 1);
  yield* expectOneCommit(world, shopper, step.key);
  const after = yield* run(shopper, step);
  expect({ status: after.status, text: after.text }).toStrictEqual({ status: 201, text: served[0]?.text });
  expect(after.headers.get('idempotent-replayed')).toBe('true');
});

/**
 * ACT-01: the change is observed by a governed read, audited by Core as that customer's, and what the owner finds
 * invalid changes nothing.
 */
const validatesAndAudits = Effect.fn(function* validatesAndAudits(world: World, shopper: Shopper) {
  const key = 'act01-add';
  const added = yield* shopper.change('addresses', addition('Auditní 7', ['DELIVERY']), key);
  yield* expectStatus(world, added, 201);
  const { addressId } = Schema.decodeUnknownSync(AddedSchema)(added.text).address;
  const read = yield* shopper.read(`/addresses/${addressId}`);
  yield* expectStatus(world, read, 200);
  expect(read.text).toContain('Auditní 7');
  expect(read.headers.get('etag')).toBe(entityTag(1));

  const invocationId = yield* expectOneCommit(world, shopper, key);
  const audit = yield* world.accessCase.admin
    .unsafe<{
      readonly event_type: string;
      readonly evidence: string;
      readonly legal_entity_id: string;
      readonly outcome: string;
      readonly outcome_stage: string;
      readonly principal_id: string;
    }>(
      `select event_type, outcome, outcome_stage, principal_id::text, legal_entity_id::text,
              evidence_json::text as evidence
       from core.audit_events where action_invocation_id = '${invocationId}' order by occurred_at`,
    )
    .pipe(Effect.orDie);
  expect(audit.length).toBeGreaterThan(0);
  expect(audit.map(({ outcome }) => outcome)).toContain('succeeded');
  for (const event of audit) {
    expect(event).toMatchObject({ legal_entity_id: world.companyA, principal_id: shopper.principalId });
    expect(event.evidence).not.toContain('Auditní');
  }
  const events = yield* world.accessCase.admin
    .unsafe<{
      readonly event_type: string;
      readonly producer_module_key: string;
      readonly subject_resource_id: string;
    }>(
      `select event_type, producer_module_key, subject_resource_id from core.domain_events
       where action_invocation_id = '${invocationId}'`,
    )
    .pipe(Effect.orDie);
  expect(events).toStrictEqual([
    {
      event_type: expect.stringContaining('saved-address'),
      producer_module_key: 'commerce.customer-context',
      subject_resource_id: addressId,
    },
  ]);

  /** A change the owner refuses: nothing saved, nothing published. */
  const refusesUnchanged = Effect.fn(function* refusesUnchanged(
    expected: Parameters<typeof expectCatalogued>[2],
    call: Effect.Effect<Answer>,
  ) {
    const before = yield* effectsOf(world, shopper);
    yield* expectCatalogued(world, yield* call, expected);
    const after = yield* effectsOf(world, shopper);
    expect({ ...after, invocations: 0 }).toStrictEqual({ ...before, invocations: 0 });
  });

  // Semantically invalid to the owner although well formed: a delivery-only address as the billing default.
  yield* refusesUnchanged(
    { code: 'ACTION_INVALID_INPUT', status: 422 },
    shopper.change('default-addresses/billing', { addressId }, 'act01-purpose', 'PUT', entityTag(0)),
  );
  yield* refusesUnchanged(
    { code: 'SAVED_ADDRESS_RECONCILIATION_REQUIRED', status: 422 },
    shopper.change('addresses', addition('Auditní 7', ['DELIVERY'], 'Jiný popisek'), 'act01-equivalent'),
  );
  const unknown = '3f0a9f0e-6f57-4f55-9a3e-2d6a7f6f1b10';
  yield* refusesUnchanged(
    { code: 'ACTION_INVALID_INPUT', status: 422 },
    shopper.change('default-addresses/delivery', { addressId: unknown }, 'act01-unknown-default', 'PUT', entityTag(0)),
  );
  yield* refusesUnchanged(
    { code: 'CUSTOMER_DATA_NOT_FOUND', status: 404 },
    shopper.change(`addresses/${unknown}`, { label: 'Nikde' }, 'act01-unknown-address', 'PATCH', entityTag(1)),
  );
  // A revision in `If-Match` that is no longer current is a failed precondition: the owner changes nothing.
  yield* refusesUnchanged(
    { code: 'ACTION_REVISION_CONFLICT', status: 412 },
    shopper.change(`addresses/${addressId}`, { label: 'Staré' }, 'act01-stale', 'PATCH', entityTag(9)),
  );
  // Well formed for the edge but blank once the owner trims it: refused, and nothing is saved or published. The exact
  // answer is not stated: Customer Context's `customer-change-commit` read, asked before the Action, fails on this
  // content instead of refusing it (`read_handler_execution_failed`), so the edge answers ACTION_SERVICE_UNAVAILABLE
  // where the Action itself answers ACTION_INVALID_INPUT (owner defect, srest-05 report).
  const blankBefore = yield* effectsOf(world, shopper);
  const blank = yield* shopper.change('addresses', addition('Auditní 8', ['DELIVERY'], '   '), 'act01-blank-label');
  expect(blank.status, blank.text).toBeGreaterThanOrEqual(400);
  expect(blank.text).not.toContain('Auditní');
  expect({ ...(yield* effectsOf(world, shopper)), invocations: 0 }).toStrictEqual({ ...blankBefore, invocations: 0 });
  // Refused by the declared request contract before any owner Action: no invocation is recorded at all.
  const before = yield* effectsOf(world, shopper);
  yield* expectCatalogued(world, yield* shopper.change('addresses', addition('Neplatná', []), 'act01-empty'), {
    code: 'REQUEST_INVALID',
    status: 400,
  });
  yield* expectCatalogued(
    world,
    yield* shopper.change('addresses', { ...addition('Neplatná'), partyId: 'x' }, 'act01-excess'),
    { code: 'REQUEST_INVALID', status: 400 },
  );
  // A change of a versioned resource without `If-Match` is refused before any owner is asked.
  yield* expectCatalogued(
    world,
    yield* shopper.change(`addresses/${addressId}`, { label: 'Bez verze' }, 'act01-no-revision', 'PATCH'),
    { code: 'ACTION_REVISION_REQUIRED', status: 428 },
  );
  yield* expectCatalogued(
    world,
    yield* shopper.change(`addresses/${addressId}`, undefined, 'act01-no-revision-remove', 'DELETE'),
    { code: 'ACTION_REVISION_REQUIRED', status: 428 },
  );
  expect(yield* effectsOf(world, shopper)).toStrictEqual(before);
});

/**
 * ACT-05: the owner committed but its reply never reached the edge. The edge sends the change once, claims no outcome,
 * and the original invocation answers the storefront's repeat of the same request without a second effect.
 */
const survivesALostReply = Effect.fn(function* survivesALostReply(world: World, shopper: Shopper) {
  const key = 'act05-lost-reply';
  const body = addition('Ztracená 5');
  const before = yield* addressCount(world, shopper);
  const forwarded: number[] = [];
  yield* Effect.scoped(
    Effect.gen(function* loseTheReply() {
      yield* world.intercept((request, forward) =>
        request.pathname.endsWith('/actions/add-saved-address')
          ? forward.pipe(
              Effect.map((response) => {
                forwarded.push(response.status);
                return new Response(null, { status: 503 });
              }),
            )
          : forward,
      );
      yield* expectCatalogued(world, yield* shopper.change('addresses', body, key), {
        code: 'ACTION_COMMIT_UNCONFIRMED',
        status: 503,
      });
    }),
  );
  expect(forwarded).toStrictEqual([200]);
  expect(yield* addressCount(world, shopper)).toBe(before + 1);
  const invocationId = yield* expectOneCommit(world, shopper, key);

  // The repeat of the same request: the owner answers the commit under the original invocation, with no new mutation.
  const committed = yield* effectsOf(world, shopper);
  const replayed = yield* shopper.change('addresses', body, key);
  yield* expectStatus(world, replayed, 201);
  expect(replayed.headers.get('idempotent-replayed')).toBe('true');
  expect(Schema.decodeUnknownSync(AddedSchema)(replayed.text).outcome).toBe('ADDED');
  yield* hidesEveryOtherChange(world, shopper, body, key);
  expect(yield* effectsOf(world, shopper)).toStrictEqual(committed);
  expect((yield* shopper.read('/addresses')).text).toContain('Ztracená 5');
  expect(yield* addressCount(world, shopper)).toBe(before + 1);
  expect(yield* expectOneCommit(world, shopper, key)).toBe(invocationId);
});

/**
 * ACT-05: PostgreSQL committed and its acknowledgement never reached Customer Context, which therefore answers its own
 * `ActionCommitIndeterminate`. The edge passes on that invocation, its repeat is answered from the commit and nothing
 * runs twice.
 */
const survivesALostCommit = Effect.fn(function* survivesALostCommit(
  world: World,
  shopper: Shopper,
  relay: CommitLossRelay,
) {
  const key = 'act05-lost-commit';
  const marker = 'Uncertain-6-marker';
  const body = addition(marker);
  const before = yield* addressCount(world, shopper);
  const lostBefore = relay.lost();
  expect(relay.connections()).toBeGreaterThan(0);
  relay.arm(marker);
  const answer = yield* shopper.change('addresses', body, key);
  expect(relay.lost(), answer.text).toBe(lostBefore + 1);
  const rows = yield* invocationsOf(world, shopper, key);
  expect(rows).toHaveLength(1);
  const invocationId = rows[0]?.action_invocation_id ?? '';
  yield* expectCatalogued(world, answer, { code: 'ACTION_COMMIT_UNCONFIRMED', invocationId, status: 503 });
  // The database had committed: one address and one event under the original invocation.
  expect(yield* addressCount(world, shopper)).toBe(before + 1);
  expect(yield* expectOneCommit(world, shopper, key)).toBe(invocationId);

  const replayed = yield* shopper.change('addresses', body, key);
  yield* expectStatus(world, replayed, 201);
  expect(replayed.headers.get('idempotent-replayed')).toBe('true');
  expect(Schema.decodeUnknownSync(AddedSchema)(replayed.text).outcome).toBe('ADDED');
  yield* expectCatalogued(world, yield* shopper.change('addresses', addition('Nejistá 8'), key), {
    code: 'ACTION_IDEMPOTENCY_CONFLICT',
    status: 422,
  });
  expect(yield* addressCount(world, shopper)).toBe(before + 1);
  expect(yield* expectOneCommit(world, shopper, key)).toBe(invocationId);
});

/** Forwards the named owner call and withholds its reply until released. */
const holding =
  (suffix: string, forwarded: number[], released: Effect.Effect<boolean>): ShellInterceptor =>
  (request, forward) =>
    request.pathname.endsWith(suffix)
      ? forward.pipe(
          Effect.tap((response) => Effect.sync(() => forwarded.push(response.status))),
          Effect.tap(() => released),
        )
      : forward;

/**
 * ACT-05: a route deadline that elapses after the change was sent proves neither commit nor rollback; one that elapses
 * before it was sent says nothing was done.
 */
const survivesElapsedDeadlines = Effect.fn(function* survivesElapsedDeadlines(world: World, shopper: Shopper) {
  const added = yield* shopper.change('addresses', addition('Pomalá 9'), 'act05-slow-add');
  yield* expectStatus(world, added, 201);
  const { addressId } = Schema.decodeUnknownSync(AddedSchema)(added.text).address;
  const choose = shopper.change('default-addresses/delivery', { addressId }, 'act05-slow-after', 'PUT', entityTag(0));

  const forwarded: number[] = [];
  const afterSend = yield* Deferred.make<boolean>();
  const holdTheReply = holding('/actions/set-default-delivery-destination', forwarded, Deferred.await(afterSend));
  yield* Effect.scoped(
    Effect.gen(function* heldReply() {
      yield* world.intercept(holdTheReply);
      yield* expectCatalogued(world, yield* choose, { code: 'ACTION_COMMIT_UNCONFIRMED', status: 503 });
    }),
  );
  yield* Deferred.succeed(afterSend, true);
  expect(forwarded).toStrictEqual([200]);
  const invocationId = yield* expectOneCommit(world, shopper, 'act05-slow-after');
  const replayed = yield* choose;
  yield* expectStatus(world, replayed, 200);
  expect(replayed.headers.get('idempotent-replayed')).toBe('true');
  expect(yield* expectOneCommit(world, shopper, 'act05-slow-after')).toBe(invocationId);

  // Held before the edge holds a customer credential for the change: it was never sent.
  const beforeSend = yield* Deferred.make<boolean>();
  const effects = yield* effectsOf(world, shopper);
  const held: string[] = [];
  yield* Effect.scoped(
    Effect.gen(function* holdTheCustomerCredential() {
      yield* world.intercept((request, forward) =>
        /external.*gateway-context/u.test(request.pathname)
          ? Effect.sync(() => held.push(request.pathname)).pipe(
              Effect.andThen(Deferred.await(beforeSend)),
              Effect.as(new Response(null, { status: 503 })),
            )
          : forward,
      );
      const answer = yield* shopper.change(
        'default-addresses/delivery',
        undefined,
        'act05-slow-before',
        'DELETE',
        entityTag(1),
      );
      yield* expectCatalogued(world, answer, { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: false, status: 504 });
    }),
  );
  yield* Deferred.succeed(beforeSend, true);
  expect(held).toHaveLength(1);
  expect(yield* effectsOf(world, shopper)).toStrictEqual(effects);
});

/**
 * ACT-05: a committed invocation whose saved reply is no longer answered gives `ActionAlreadyCommitted` with its
 * invocation: refresh governed reads, do not repeat. Core withholds a saved reply after its seven-day recovery window,
 * which the fixture reaches by ageing that invocation's commit.
 *
 * A revoked atomic Permission withholds the reply inside the window too: Core asks the owner's permission rule again for
 * a replay (`decideReplay`, an overlay that opted in) and answers the same denial as a new intent, without a re-run.
 */
const answersCommittedIntentsLater = Effect.fn(function* answersCommittedLater(world: World) {
  const shopper = yield* seedShopper(world);
  const aged = 'act05-aged';
  yield* expectStatus(world, yield* shopper.change('addresses', addition('Dávná 3'), aged), 201);
  const agedId = yield* expectOneCommit(world, shopper, aged);
  yield* world.sql(
    `update core.action_invocations set completed_at = now() - interval '8 days'
     where action_invocation_id = '${agedId}'`,
  );
  const settled = yield* effectsOf(world, shopper);
  yield* expectCatalogued(world, yield* shopper.change('addresses', addition('Dávná 3'), aged), {
    code: 'ACTION_ALREADY_COMMITTED',
    invocationId: agedId,
    status: 409,
  });
  expect(yield* effectsOf(world, shopper)).toStrictEqual(settled);
  const read = yield* shopper.read('/addresses');
  yield* expectStatus(world, read, 200);
  expect(read.text).toContain('Dávná 3');

  const key = 'act05-revoked';
  const body = addition('Hotová 4');
  const first = yield* shopper.change('addresses', body, key);
  yield* expectStatus(world, first, 201);
  // Still permitted: the same request inside the window answers the saved reply.
  yield* expectReplayed(world, yield* shopper.change('addresses', body, key), first);
  yield* revokeRetailPermission(world.accessCase, {
    actorPrincipalId: shopper.principalId,
    bindingId: shopper.profile.bindingId,
    legalEntityId: world.companyA,
    permissionCode: 'retail.address_book.manage',
    tenantId: world.tenantA,
  });
  // Core re-asks the owner's Permission before it answers a saved reply: a replay of the committed change gets the
  // denial a new change gets, and nothing runs again (T3-6, #1423 "Odebrané oprávnění ji zastaví").
  yield* expectCatalogued(world, yield* shopper.change('addresses', body, key), {
    code: 'ACTION_PERMISSION_DENIED',
    status: 403,
  });
  yield* expectCatalogued(world, yield* shopper.change('addresses', addition('Nová 4'), 'act05-after-revoke'), {
    code: 'ACTION_PERMISSION_DENIED',
    status: 403,
  });
  expect(yield* addressCount(world, shopper)).toBe(2);
  // Without a session no change is attempted at all.
  const bearer = yield* world.accessToken(world.storefront);
  const before = yield* effectsOf(world, shopper);
  yield* expectCatalogued(
    world,
    yield* world.storefrontCall({
      bearer,
      body,
      idempotencyKey: 'act05-no-session',
      path: `retail-profiles/${shopper.profile.profileId}/addresses`,
    }),
    { code: 'ACTION_AUTHENTICATION_REQUIRED', status: 401 },
  );
  expect(yield* effectsOf(world, shopper)).toStrictEqual(before);
});

/** RD-08: Core's own gate tells a person who may propose adding an address, but not run it, to seek an approval. */
const asksForAnApproval = Effect.fn(function* asksForAnApproval(world: World) {
  const shopper = yield* seedShopper(world, ['commerce.customer-context.saved-address.add']);
  const before = yield* effectsOf(world, shopper);
  yield* expectCatalogued(world, yield* shopper.change('addresses', addition('Schvalovací 11'), 'rd08-approval'), {
    code: 'ACTION_APPROVAL_REQUIRED',
    status: 403,
  });
  expect({ ...(yield* effectsOf(world, shopper)), invocations: 0 }).toStrictEqual({ ...before, invocations: 0 });
});

/**
 * RD-08: no request makes an owner fail unexpectedly, so the owner's declared internal problem is put in the place of
 * its answer at the Shell's module transport. The edge answers the catalogued internal error and nothing the owner sent.
 */
const answersAnOwnersInternalProblem = Effect.fn(function* answersInternal(world: World, shopper: Shopper) {
  const detail = 'rd08 owner internal detail';
  const answer = yield* Effect.scoped(
    world
      .intercept((call, forward) =>
        call.pathname.endsWith('/actions/add-saved-address')
          ? Effect.succeed(
              Response.json(
                {
                  _tag: 'AddSavedAddressActionInternalProblem',
                  detail,
                  status: 500,
                  title: 'Action failed',
                  type: 'https://ontos.dev/problems/action-failed',
                },
                { headers: { 'content-type': 'application/problem+json' }, status: 500 },
              ),
            )
          : forward,
      )
      .pipe(Effect.andThen(shopper.change('addresses', addition('Vnitřní 12'), 'rd08-internal'))),
  );
  yield* expectCatalogued(world, answer, { code: 'INTERNAL_ERROR', status: 500 });
  expect(answer.text).not.toContain(detail);
});

/** RD-08: Customer Context cannot ask the authorization engine: nothing is changed and no data is answered. */
const refusesWithoutTheEngine = Effect.fn(function* refusesWithoutTheEngine(
  world: World,
  shopper: Shopper,
  engine: TcpFaultProxy,
) {
  const updated = yield* shopper.change('addresses', addition('Poslední 10'), 'act-engine-add');
  yield* expectStatus(world, updated, 201);
  const { addressId } = Schema.decodeUnknownSync(AddedSchema)(updated.text).address;
  const renamed = yield* shopper.change(
    `addresses/${addressId}`,
    { label: 'Přejmenovaná' },
    'act-engine-update',
    'PATCH',
    entityTag(1),
  );
  yield* expectStatus(world, renamed, 200);
  expect(Schema.decodeUnknownSync(UpdatedSchema)(renamed.text).address.revision).toBe(2);
  expect(renamed.headers.get('etag')).toBe(entityTag(2));
  const effects = yield* effectsOf(world, shopper);
  engine.setDown(true);
  const change = yield* shopper.change(
    `addresses/${addressId}`,
    { label: 'Bez oprávnění' },
    'act-engine-down',
    'PATCH',
    entityTag(2),
  );
  const read = yield* shopper.read(`/addresses/${addressId}`);
  engine.setDown(false);
  yield* expectCatalogued(world, change, { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 });
  yield* expectCatalogued(world, read, { code: 'CUSTOMER_DATA_UNAVAILABLE', status: 503 });
  expect(read.text).not.toContain('Poslední 10');
  expect({ ...(yield* effectsOf(world, shopper)), invocations: 0 }).toStrictEqual({ ...effects, invocations: 0 });
});

const portOf = (connectionString: string) => {
  const url = new URL(connectionString);
  return { host: url.hostname, port: Number(url.port) };
};

const withPort = (connectionString: string, port: number) => {
  const url = new URL(connectionString);
  url.port = String(port);
  return url.toString();
};

/**
 * The edge with two route deadlines short enough to provoke, and Customer Context reaching PostgreSQL and the
 * authorization engine through the suite's relays.
 */
const faultableEnvironment =
  (relays: { readonly engine: string; readonly relayPort: number }) =>
  (unit: Unit, environment: Readonly<Record<string, string>>) => {
    if (unit === edge) {
      const limits = environment['ONTOS_STOREFRONT_ROUTE_LIMITS'] ?? '';
      return {
        ...environment,
        ONTOS_STOREFRONT_ROUTE_LIMITS: withRouteDeadline(
          limits,
          [AFTER_SEND_ROUTE, BEFORE_SEND_ROUTE],
          PROVOKED_DEADLINE_MILLIS,
        ),
      };
    }
    if (unit !== customerContext) {
      return environment;
    }
    return {
      ...environment,
      DATABASE_URL: withPort(environment['DATABASE_URL'] ?? '', relays.relayPort),
      SPICEDB_ENDPOINT: relays.engine,
    };
  };

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'customer changes on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'commits one effect per intent, audits and validates it, and never claims an unconfirmed outcome',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* storefrontActions() {
              const database = portOf(accessCase.databases.runtime.connectionString);
              const [relayPort = 0, enginePort = 0] = yield* nativePortList(2);
              const relay = yield* startCommitLossRelay(relayPort, database);
              const [engineHost = '', targetPort = ''] = (yield* loadSpiceDbConfig()).endpoint.split(':');
              const engine = yield* startTcpFaultProxy(enginePort, { host: engineHost, port: Number(targetPort) });
              const unitEnvironment = faultableEnvironment({ engine: `${engineHost}:${enginePort}`, relayPort });
              const world = yield* makeWorld(
                accessCase,
                {
                  makeAuthDatabase,
                  makeAuthenticationServiceDouble,
                  makeCommerceExternalIdentityDeployment,
                  makeCompositionSnapshot,
                  makeGatewayIssuerLayer,
                  makeInstalledModuleCatalogLoader,
                  makeShellAuthenticationApiRuntime,
                },
                { routeDeadlineMillis: 90_000, unitEnvironment },
              );
              const first = yield* seedShopper(world);
              yield* repeatsEveryAction(world, first);
              yield* repeatsAtOnce(world, first);
              yield* validatesAndAudits(world, yield* seedShopper(world));
              const uncertain = yield* seedShopper(world);
              yield* survivesALostReply(world, uncertain);
              yield* repeatsOnlyAnOpenChange(world, yield* seedShopper(world));
              yield* survivesALostCommit(world, uncertain, relay);
              yield* survivesElapsedDeadlines(world, yield* seedShopper(world));
              yield* answersCommittedIntentsLater(world);
              yield* asksForAnApproval(world);
              yield* answersAnOwnersInternalProblem(world, yield* seedShopper(world));
              // Last: Customer Context's engine connection is cut.
              yield* refusesWithoutTheEngine(world, yield* seedShopper(world), engine);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
