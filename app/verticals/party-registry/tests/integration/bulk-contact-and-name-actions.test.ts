import { NodeCrypto } from '@effect/platform-node';
import { BULK_OWNER_ACTION_ITEM_LIMIT } from '@app/shared-contracts/bulk-owner-action';
import { PgClient } from '@effect/sql-pg';
import { DefaultServices, make } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Option, Predicate } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import type { AddContactPointsBulkPayloadSchema } from '../../shared/actions/add-contact-points-bulk.ts';
import type { UpdatePartiesBulkPayloadSchema } from '../../shared/actions/update-parties-bulk.ts';
import { OrganizationBusinessSourceStatement } from '../../shared/apis/organization-record-facts.ts';
import type { PartyRef } from '../../shared/resources/party.ts';
import { addContactPointAction } from '../../src/actions/add-contact-point.action.ts';
import { addContactPointsBulkAction } from '../../src/actions/add-contact-points-bulk.action.ts';
import { createPartiesBulkAction } from '../../src/actions/create-parties-bulk.action.ts';
import { updatePartiesBulkAction } from '../../src/actions/update-parties-bulk.action.ts';
import { partyRelations } from '../../src/db/schema.ts';
import { resolveOrganizationSourceName } from '../../src/services/organization-source-name-ownership.service.ts';
import { bulkSource, makeSourceActionRuntime, PRIVACY_QUESTION } from '../support/source-action-runtime.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const instant = '2020-01-01T00:00:00.000Z';
const transport = (idempotencyKey: string) => ({ correlationId: `bulk-${idempotencyKey}`, idempotencyKey });
type ContactsPayload = typeof AddContactPointsBulkPayloadSchema.Encoded;
type ContactItem = ContactsPayload['items'][number];
type NamesPayload = typeof UpdatePartiesBulkPayloadSchema.Encoded;

const assertion = (recordId: string, occurrenceId: string) => ({
  kind: 'CLIENT_SOURCE_ASSERTION' as const,
  observedSubject: 'ORGANIZATION' as const,
  occurrenceId,
  recordId,
  source: bulkSource,
  sourceObservedAt: instant,
  statement: OrganizationBusinessSourceStatement,
  subjectKey: recordId,
});
const contact = (partyRef: PartyRef, recordId: string): ContactItem => ({
  itemKey: `effect-${recordId}`,
  payload: {
    contactPoint: { preferred: false, type: 'EMAIL', value: `${recordId}@example.test` },
    partyRef,
    privacyClassification: 'BUSINESS_SENSITIVE',
    provenance: { authoritative: false, method: 'PROVIDER_OBSERVATION', source: 'EXTERNAL_EVIDENCE' },
    sourceReference: { occurrenceId: `${recordId}-a`, recordId, source: bulkSource },
    validFrom: instant,
  },
});

const makeSuite = Effect.gen(function* makeSuite() {
  const fixture = yield* makeSourceActionRuntime();
  const { admin, events, principal, runtime, services, tenantId } = fixture;
  const created = yield* runtime
    .runAction({
      payload: {
        items: [0, 1].map((index) => ({
          itemKey: `create-${index}`,
          payload: {
            candidate: {
              businessName: `Company ${index}`,
              evidenceRefs: [],
              officialIdentifiers: [],
              partyType: 'ORGANIZATION' as const,
              provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: bulkSource.routeRef },
              subjectEvidence: [assertion(`company-${index}`, `company-${index}-a`)],
              validFrom: instant,
            },
          },
        })),
      },
      principal,
      registration: createPartiesBulkAction,
      savedReply: 'answer',
      transport: transport('create'),
    })
    .pipe(Effect.provideContext(services));
  const parties = created.items.map((item) => {
    assert.isOk(item.outcome === 'COMPLETED' && item.result.outcome === 'CREATED');
    return item.result.partyRef;
  });
  const [first, second] = parties;
  assert.isOk(first !== undefined && second !== undefined);
  /** What an Action asks Privacy, and how much of it while the tenant's other writers wait for this one. */
  const questions = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    Effect.gen(function* measured() {
      events.length = 0;
      const value = yield* effect;
      const turn = events.findIndex((event) => /from "core"\."tenants"[\s\S]*for no key update/iu.test(event));
      expect(turn).toBeGreaterThan(-1);
      const asked = (from: number) => events.slice(from).filter((event) => event === PRIVACY_QUESTION).length;
      return { all: asked(0), inTenantTurn: asked(turn), value };
    });
  const written = Effect.gen(function* written() {
    const [row] = yield* admin<{
      readonly contacts: number;
      readonly events: number;
      readonly invocations: number;
      readonly names: readonly string[];
      readonly receipts: number;
    }>`select
      (select count(*)::int from party.party_contact_points where tenant_id = ${tenantId}::uuid) as contacts,
      (select count(*)::int from core.domain_events where tenant_id = ${tenantId}::uuid) as events,
      (select count(*)::int from core.action_invocations where tenant_id = ${tenantId}::uuid) as invocations,
      (select array_agg(business_name order by business_name) from party.parties where tenant_id = ${tenantId}::uuid) as names,
      (select count(*)::int from party.party_source_effect_receipts where tenant_id = ${tenantId}::uuid) as receipts`;
    assert.isOk(row);
    return row;
  });
  /** What the audit trail says of the call sent under one key. */
  const auditOf = (key: string) =>
    admin<{
      readonly actor: string;
      readonly changed: readonly string[];
      readonly dated: boolean;
      readonly records: Readonly<Record<string, readonly string[]>>;
    }>`select a.principal_id::text as actor, a.occurred_at is not null as dated, a.evidence_json->'records' as records,
        (select array_agg(e.subject_resource_id) from core.domain_events e
          where e.tenant_id = a.tenant_id and e.action_invocation_id = a.action_invocation_id) as changed
      from core.audit_events a join core.action_invocations i
        on i.tenant_id = a.tenant_id and i.action_invocation_id = a.action_invocation_id
      where a.tenant_id = ${tenantId}::uuid and a.event_type = 'action.executed' and i.idempotency_key = ${key}`;
  return {
    ...fixture,
    auditOf,
    addBulk: (payload: ContactsPayload, key: string) =>
      runtime
        .runAction({
          payload,
          principal,
          registration: addContactPointsBulkAction,
          savedReply: 'answer',
          transport: transport(key),
        })
        .pipe(Effect.provideContext(services)),
    addOne: ({ itemKey, payload }: ContactItem) =>
      runtime
        .runAction({ payload, principal, registration: addContactPointAction, transport: transport(itemKey) })
        .pipe(Effect.provideContext(services)),
    parties: [first, second] as const,
    questions,
    rename: (payload: NamesPayload, key: string) =>
      runtime
        .runAction({
          payload,
          principal,
          registration: updatePartiesBulkAction,
          savedReply: 'answer',
          transport: transport(key),
        })
        .pipe(Effect.provideContext(services)),
    written,
  };
});

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  'Bulk contact and name Actions',
  (suite) => {
    suite.effect('contacts of several companies take one tenant turn and ask Privacy before it', () =>
      Effect.gen(function* contactsInOneTurn() {
        const { addBulk, addOne, auditOf, parties, principal, questions, written } = yield* makeSuite;
        const [company, other] = parties;
        const before = yield* written;
        const single = yield* questions(addOne(contact(company, 'single')));
        // Each contact alone asks both questions while every other writer of the tenant waits.
        expect({ all: single.all, inTenantTurn: single.inTenantTurn }).toEqual({ all: 2, inTenantTurn: 2 });
        const afterOne = yield* written;

        // A full call, so that its audit record with the most names still fits what Core takes.
        const items = Array.from({ length: BULK_OWNER_ACTION_ITEM_LIMIT }, (_, index) =>
          contact(index % 2 === 0 ? company : other, `bulk-${index}`),
        );
        const bulk = yield* questions(addBulk({ items }, 'contacts'));
        expect({ all: bulk.all, inTenantTurn: bulk.inTenantTurn }).toEqual({ all: 2 * items.length, inTenantTurn: 0 });
        expect(bulk.value.items).toMatchObject(
          items.map(({ itemKey, payload }) => ({
            itemKey,
            outcome: 'COMPLETED',
            result: { partyRef: payload.partyRef, sourceChanged: true },
          })),
        );
        // The same rows, events and receipts per contact as alone, and one invocation for all of them.
        const afterBulk = yield* written;
        expect(afterBulk).toMatchObject({
          contacts: afterOne.contacts + items.length,
          events: afterOne.events + items.length * (afterOne.events - before.events),
          invocations: afterOne.invocations + 1,
          receipts: afterOne.receipts + items.length,
        });

        // The one audit record of the call names every company and contact, who changed them and when.
        const contactRefs = bulk.value.items.flatMap((item) =>
          item.outcome === 'COMPLETED' ? [item.result.contactPointRef.resourceId] : [],
        );
        const [audit, ...others] = yield* auditOf('contacts');
        expect(others).toEqual([]);
        expect(audit).toMatchObject({ actor: principal.principalId, dated: true });
        expect(audit?.records).toEqual({
          'party.registry.party': [...new Set(items.map(({ payload }) => payload.partyRef.resourceId))],
          'party.registry.party-contact-point': contactRefs,
        });
        // And each changed contact has an event of its own that leads to this call.
        expect(audit?.changed.toSorted()).toEqual(contactRefs.toSorted());

        // The reply was lost: the same request answers what was committed and writes nothing.
        expect(yield* addBulk({ items }, 'contacts')).toEqual(bulk.value);
        expect(yield* written).toEqual(afterBulk);
        // Under another key the owner still knows every contact of a record.
        const again = yield* addBulk({ items }, 'contacts-again');
        expect(again.items.every(({ outcome }) => outcome === 'COMPLETED')).toBe(true);
        expect(yield* written).toMatchObject({ contacts: afterBulk.contacts, events: afterBulk.events });
      }),
    );

    suite.effect('a contact Privacy denies is refused alone and writes nothing', () =>
      Effect.gen(function* deniedContact() {
        const { addBulk, parties, scriptPrivacy, written } = yield* makeSuite;
        const before = yield* written;
        scriptPrivacy((recordId) => (recordId === 'denied' ? 'DENIED' : 'ORGANIZATION_BUSINESS_ALLOWED'));
        const reply = yield* addBulk(
          { items: [contact(parties[0], 'kept'), contact(parties[0], 'denied'), contact(parties[1], 'kept-too')] },
          'denied',
        );
        expect(reply.items).toMatchObject([
          { outcome: 'COMPLETED' },
          {
            outcome: 'REFUSED',
            refusal: { _tag: 'PartyEvidenceInsufficient', reason: 'client_source_privacy_denied' },
          },
          { outcome: 'COMPLETED' },
        ]);
        expect(yield* written).toMatchObject({ contacts: before.contacts + 2, receipts: before.receipts + 2 });
      }),
    );

    suite.effect('a name is written only on the revision it was read at, and each name ends alone', () =>
      Effect.gen(function* names() {
        const { admin, auditOf, parties, questions, rename, tenantId, written } = yield* makeSuite;
        // What the worker reads of each company right before it sends the names.
        const database = yield* make({ relations: partyRelations }).pipe(
          Effect.provideService(PgClient.PgClient, admin),
          Effect.provideContext(yield* Layer.build(DefaultServices)),
        );
        const nameOf = Effect.fnUntraced(function* nameOf(index: 0 | 1, businessName: string, behind: number) {
          const { resourceId } = parties[index];
          const current = Option.getOrThrow(
            yield* database.transaction((transaction) =>
              resolveOrganizationSourceName(
                transaction,
                tenantId,
                resourceId,
                { recordId: `company-${index}`, source: bulkSource },
                false,
              ),
            ),
          );
          return {
            itemKey: `name-${index}`,
            payload: {
              businessName,
              expectedRevision: current.partyRevision + behind,
              expectedSourceNameAssertion: current.selector,
              partyRef: parties[index],
              provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
              provenanceSource: bulkSource.routeRef,
              subjectEvidence: [assertion(`company-${index}`, `company-${index}-name`)],
              validFrom: '2020-01-02T00:00:00.000Z',
            },
          };
        });
        const items = [yield* nameOf(0, 'Company 0 renamed', 0), yield* nameOf(1, 'Company 1 renamed', 1)];
        const renamed = yield* questions(rename({ items }, 'names'));
        expect({ all: renamed.all, inTenantTurn: renamed.inTenantTurn }).toEqual({ all: 2, inTenantTurn: 0 });
        expect(renamed.value.items.map(({ outcome }) => outcome)).toEqual(['COMPLETED', 'REFUSED']);
        expect(
          renamed.value.items
            .flatMap((item) => (item.outcome === 'REFUSED' ? [item.refusal] : []))
            .map((refusal) => Predicate.isTagged(refusal, 'PartyLifecycleConflict')),
        ).toEqual([true]);
        // The refused name touched nothing, so only the renamed company is named.
        expect(yield* auditOf('names')).toMatchObject([
          {
            changed: [parties[0].resourceId],
            records: { 'party.registry.party': [parties[0].resourceId] },
          },
        ]);
        const after = yield* written;
        expect(after.names).toEqual(['Company 0 renamed', 'Company 1']);
        expect(yield* rename({ items }, 'names')).toEqual(renamed.value);
        expect(yield* written).toEqual(after);
      }),
    );
  },
);
