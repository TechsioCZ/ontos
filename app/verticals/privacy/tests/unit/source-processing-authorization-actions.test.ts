import { assert, describe, expect, it } from 'effect-rstest';
import { Effect, Exit, Option, Schema } from 'effect';

import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import {
  admitSourceProcessingSubjectsAction,
  handleAdmitSourceProcessingSubjects,
} from '../../src/actions/admit-source-processing-subjects.action.ts';
import {
  endSourceProcessingAuthorizationAction,
  handleEndSourceProcessingAuthorization,
} from '../../src/actions/end-source-processing-authorization.action.ts';
import {
  AdmitSourceProcessingSubjectsPayloadSchema,
  sourceProcessingIdentityKey,
} from '../../shared/domain/privacy-source-processing-authorization.ts';
import { sourceChildBindingCommitment } from '../../src/services/source-child-binding-commitment.ts';
import type { SourceProcessingAuthorization } from '../../shared/domain/privacy-source-processing-authorization.ts';
import type { PrivacySubjectRecord } from '../../shared/domain/privacy-subject.ts';
import type { SourceProcessingAdmissionRow } from '../../src/persistence/source-processing-authorization-repository.ts';
import { PrivacyActionRejected } from '../../src/actions/privacy-action-rejected.ts';
import { makeStandingSourceFixture } from '../support/standing-source-fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const ids = {
  legalEntityId: '30000000-0000-4000-8000-000000000002',
  principalId: '30000000-0000-4000-8000-000000000003',
  tenantId: '30000000-0000-4000-8000-000000000001',
};
const base = makeStandingSourceFixture({ ...ids, recipientRefs: ['integration.symmy', 'party.registry'] });
const fixture = {
  ...base,
  authorization: {
    ...base.authorization,
    grants: [
      ...base.authorization.grants,
      {
        allowTargetless: true,
        consumerModuleId: 'integration.symmy' as const,
        operation: 'CUSTOMER_SOURCE_INTAKE',
        targetKinds: [],
      },
    ],
  },
};
const preparation = { invocationId: ids.tenantId, preparationId: ids.legalEntityId };
const scope = {
  authMethod: 'api_key' as const,
  correlationId: 'source-processing-action-test',
  legalEntityId: ids.legalEntityId,
  principalId: ids.principalId,
  tenantId: ids.tenantId,
};
const customer = (recordId: string) => ({ ...fixture.route, recordId });

type AdmitContext = Parameters<typeof handleAdmitSourceProcessingSubjects>[1];
type AdmitServices = AdmitContext['services'];
type EndContext = Parameters<typeof handleEndSourceProcessingAuthorization>[1];

/** In-memory owner ledgers: one subject row per subject and one admission row per source record. */
const ledgers = (authorization: SourceProcessingAuthorization) => {
  const subjects = new Map<string, PrivacySubjectRecord>();
  const admissions = new Map<string, SourceProcessingAdmissionRow>();
  const candidates = new Map<string, SourceProcessingAdmissionRow>();
  let issued = 0;
  type Admission = Parameters<AdmitServices['authorizations']['admit']>[0];
  const admitSource = (
    admittedAt: string,
    subjectId: string,
    { role, source }: Admission['items'][number]['sources'][0],
  ) => {
    const key = sourceProcessingIdentityKey(source);
    const ledger = role === 'CHILD' ? candidates : admissions;
    const row = {
      firstAdmittedAt: ledger.get(key)?.firstAdmittedAt ?? admittedAt,
      lastAdmittedAt: admittedAt,
      role,
      subjectId,
    };
    ledger.set(key, row);
    return row;
  };
  const admitItem = (admittedAt: string, { sources, subjectId }: Admission['items'][number]) => {
    const [subject] = sources.map((source) => admitSource(admittedAt, subjectId, source));
    assert.isDefined(subject);
    return subject;
  };
  const services: AdmitServices = {
    authorizations: {
      activeForRoute: () => Effect.succeed(authorization.lifecycle === 'ACTIVE' ? [authorization] : []),
      admissions: (sources) =>
        Effect.succeed(
          new Map(
            sources.flatMap((source) => {
              const key = sourceProcessingIdentityKey(source);
              const row = admissions.get(key);
              return row === undefined ? [] : [[key, row] as const];
            }),
          ),
        ),
      admit: (input) => Effect.sync(() => input.items.map((admitted) => admitItem(input.admittedAt, admitted))),
      createSourceSubjects: (records) =>
        Effect.sync(() => {
          for (const record of records) {
            subjects.set(record.subjectRef.resourceId, record);
          }
        }),
      sourceSubjectIds: (sources) =>
        Effect.succeed(
          new Map(
            sources.flatMap((source) => {
              const key = sourceProcessingIdentityKey(source);
              const known = [...subjects.values()].find(
                ({ subject }) =>
                  subject.kind === 'SOURCE_ASSERTED' && sourceProcessingIdentityKey(subject.source) === key,
              );
              return known === undefined ? [] : [[key, known.subjectRef.resourceId] as const];
            }),
          ),
        ),
    },
    nextSubjectId: Effect.sync(() => {
      issued += 1;
      return `30000000-0000-4000-8000-${String(issued).padStart(12, '0')}`;
    }),
    profileSource: () => Effect.succeed(Option.none()),
  };
  return { admissions, candidates, services, subjects };
};

const collectorFields = (
  descriptor: Pick<
    typeof admitSourceProcessingSubjectsAction.descriptor,
    'accessEvidencePolicy' | 'auditEvidenceSchema' | 'domainEvents'
  >,
) => {
  const collector = createActionCollector(
    descriptor.domainEvents,
    'privacy.core',
    descriptor.accessEvidencePolicy,
    descriptor.auditEvidenceSchema,
  );
  return {
    addDomainEvent: collector.addDomainEvent,
    addOutboxMessage: collector.addOutboxMessage,
    compositionRevision: 'test-composition',
    recordAuditEvidence: collector.recordAuditEvidence,
    recordDataAccess: collector.recordDataAccess,
  };
};

const admitContext = (
  services: AdmitServices,
  actionInvocationId: string,
  principalId = ids.principalId,
): AdmitContext => ({
  ...collectorFields(admitSourceProcessingSubjectsAction.descriptor),
  actionInvocationId,
  scope: { ...scope, principalId },
  services,
});

type AdmitPayload = Parameters<typeof handleAdmitSourceProcessingSubjects>[0];
type AdmitItem = AdmitPayload['items'][number];
/** The admission of one item, with its own answer. */
const admitOne = (
  { preparation: prepared, ...item }: AdmitItem & Pick<AdmitPayload, 'preparation'>,
  context: AdmitContext,
) =>
  handleAdmitSourceProcessingSubjects(
    prepared === undefined ? { items: [item] } : { items: [item], preparation: prepared },
    context,
  ).pipe(
    Effect.map(({ authorizationRef, items }) => {
      const [answer] = items;
      assert.isDefined(answer);
      return { ...answer, authorizationRef };
    }),
  );

describe('source processing subject admission', () => {
  it.effect('gives each customer its own subject and keeps a replay on the same subject', () =>
    Effect.gen(function* admit() {
      const { admissions, candidates, services, subjects } = ledgers(fixture.authorization);
      const run = (payload: Parameters<typeof admitOne>[0], invocation: string) =>
        admitOne(payload, admitContext(services, invocation));
      const contact = customer('contact:one');
      const one = yield* run(
        { childSources: [contact], preparation, source: customer('client:one') },
        '30000000-0000-4000-8000-0000000000a1',
      );
      const two = yield* run(
        { childSources: [], source: customer('client:two') },
        '30000000-0000-4000-8000-0000000000a2',
      );
      const replay = yield* run(
        { childSources: [contact], preparation, source: customer('client:one') },
        '30000000-0000-4000-8000-0000000000a3',
      );
      expect(one.bindingCommitments).toHaveLength(1);
      expect(two.bindingCommitments).toEqual([]);
      expect(replay.bindingCommitments).not.toEqual(one.bindingCommitments);
      expect(one.subjectRef.resourceId).not.toBe(two.subjectRef.resourceId);
      expect(replay.subjectRef).toEqual(one.subjectRef);
      expect(one.authorizationRef).toEqual(fixture.authorization.authorizationRef);
      expect(subjects.size).toBe(2);
      expect(admissions.has(sourceProcessingIdentityKey(contact))).toBe(false);
      expect(candidates.get(sourceProcessingIdentityKey(contact))).toMatchObject({
        role: 'CHILD',
        subjectId: one.subjectRef.resourceId,
      });
      expect([...subjects.values()].every((record) => record.subject.kind === 'SOURCE_ASSERTED')).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('a renewed grant keeps the same root subject, and a membership requires its owner-bound profile', () =>
    Effect.gen(function* renew() {
      const authorization: SourceProcessingAuthorization = {
        ...fixture.authorization,
        grants: fixture.authorization.grants.map((grant) =>
          grant.consumerModuleId === 'integration.symmy'
            ? { ...grant, targetKinds: ['RETAIL_CUSTOMER_PROFILE'] }
            : grant,
        ),
        source: {
          ...fixture.authorization.source,
          recordTypes: [...fixture.authorization.source.recordTypes, 'CUSTOMER_GROUP_MEMBERSHIP'],
        },
      };
      const { admissions, candidates, services, subjects } = ledgers(authorization);
      const root = customer('customer:one');
      const ctx = admitContext(services, '30000000-0000-4000-8000-0000000000a1');
      const first = yield* admitOne({ childSources: [], source: root }, ctx);
      const renewed = {
        ...services,
        authorizations: {
          ...services.authorizations,
          activeForRoute: () =>
            Effect.succeed([
              {
                ...authorization,
                authorizationRef: {
                  ...authorization.authorizationRef,
                  resourceId: '30000000-0000-4000-8000-0000000000c0',
                },
              },
            ]),
        },
      };
      // The new authorization has no admissions, but the root subject still exists.
      admissions.clear();
      const readmitted = yield* admitOne(
        { childSources: [], source: root },
        admitContext(renewed, '30000000-0000-4000-8000-0000000000a2'),
      );
      expect(readmitted.subjectRef).toEqual(first.subjectRef);
      expect(readmitted.authorizationRef).not.toEqual(first.authorizationRef);
      const member = {
        childSources: [],
        membershipProfile: {
          kind: 'RETAIL_CUSTOMER_PROFILE' as const,
          resourceId: '30000000-0000-4000-8000-0000000000a4',
        },
        preparation,
        source: { ...root, recordId: 'member:one', recordType: 'CUSTOMER_GROUP_MEMBERSHIP' },
      };
      expect(Exit.isFailure(yield* Effect.exit(admitOne(member, ctx)))).toBe(true);
      const admitted = yield* admitOne(
        member,
        admitContext(
          { ...renewed, profileSource: () => Effect.succeed(Option.some(root)) },
          '30000000-0000-4000-8000-0000000000a3',
        ),
      );
      expect(admitted.subjectRef).toEqual(first.subjectRef);
      expect(admissions.has(sourceProcessingIdentityKey(member.source))).toBe(false);
      expect(candidates.get(sourceProcessingIdentityKey(member.source))?.role).toBe('CHILD');
      expect(subjects.size).toBe(1);
      const ownerLinked = admitContext(
        { ...renewed, profileSource: () => Effect.succeed(Option.some(root)) },
        '30000000-0000-4000-8000-0000000000a5',
      );
      expect((yield* admitOne({ ...member, membershipCustomer: root }, ownerLinked)).subjectRef).toEqual(
        first.subjectRef,
      );
      const other = customer('customer:someone-else');
      yield* admitOne(
        { childSources: [], source: other },
        admitContext(renewed, '30000000-0000-4000-8000-0000000000a6'),
      );
      const before = new Map(admissions);
      const candidatesBefore = new Map(candidates);
      const membershipRoute = { ...authorization, source: { ...authorization.source, routeRef: 'memberships' } };
      for (const [index, grants] of [
        [],
        [authorization, authorization],
        [{ ...authorization, lifecycle: 'ENDED' as const }],
        [{ ...authorization, legalEntityId: ids.tenantId }],
        [{ ...authorization, authorizationRef: { ...authorization.authorizationRef, tenantId: ids.legalEntityId } }],
        [{ ...authorization, principals: [] }],
        [{ ...authorization, grants: [] }],
      ].entries()) {
        const refused = yield* admitOne(
          { ...member, membershipCustomer: root, source: { ...member.source, routeRef: 'memberships' } },
          admitContext(
            {
              ...renewed,
              authorizations: {
                ...renewed.authorizations,
                activeForRoute: ({ routeRef }) =>
                  Effect.succeed(routeRef === root.routeRef ? grants : [membershipRoute]),
              },
              profileSource: () => Effect.succeed(Option.some(root)),
            },
            `30000000-0000-4000-8000-0000000000c${String(index)}`,
          ),
        ).pipe(Effect.flip);
        expect(refused).toBeInstanceOf(PrivacyActionRejected);
      }
      for (const [index, membershipCustomer] of [
        other,
        customer('customer:never-admitted'),
        { ...root, namespace: 'foreign-customers' },
      ].entries()) {
        // A fresh context per attempt: a refusal must come from the customer check, never from a reused collector.
        const refused = yield* admitOne(
          { ...member, membershipCustomer },
          admitContext(
            { ...renewed, profileSource: () => Effect.succeed(Option.some(root)) },
            `30000000-0000-4000-8000-0000000000b${String(index + 5)}`,
          ),
        ).pipe(Effect.flip);
        expect(refused).toBeInstanceOf(PrivacyActionRejected);
      }
      expect(admissions).toEqual(before);
      expect(candidates).toEqual(candidatesBefore);
      expect(subjects.size).toBe(2);
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('refuses an ended authorization, an unlisted principal and a foreign route', () =>
    Effect.gen(function* refuse() {
      const ended = ledgers(fixture.ended);
      const active = ledgers(fixture.authorization);
      const outcomes = [
        yield* Effect.exit(
          admitOne(
            { childSources: [], source: customer('client:one') },
            admitContext(ended.services, '30000000-0000-4000-8000-0000000000b1'),
          ),
        ),
        yield* Effect.exit(
          admitOne(
            { childSources: [], source: customer('client:one') },
            admitContext(
              active.services,
              '30000000-0000-4000-8000-0000000000b2',
              '30000000-0000-4000-8000-000000000099',
            ),
          ),
        ),
        yield* Effect.exit(
          admitOne(
            { childSources: [], source: { ...customer('client:one'), recordType: 'supplier' } },
            admitContext(active.services, '30000000-0000-4000-8000-0000000000b3'),
          ),
        ),
      ];
      expect(outcomes.every(Exit.isFailure)).toBe(true);
      expect(active.subjects.size + ended.subjects.size).toBe(0);
    }),
  );
});

const contextOf = (services: AdmitServices, index: number) =>
  admitContext(services, `30000000-0000-4000-8000-0000000000d${String(index)}`);

const item = (recordId: string, ...children: readonly string[]) => ({
  childSources: children.map(customer),
  source: customer(recordId),
});

describe('admission of the subjects of one unit', () => {
  it.effect('admits every customer as its own subject and answers in request order, on a repeat too', () =>
    Effect.gen(function* set() {
      const { admissions, services, subjects } = ledgers(fixture.authorization);
      let locks = 0;
      const counted: AdmitServices = {
        ...services,
        authorizations: {
          ...services.authorizations,
          activeForRoute: (route, lock) => {
            locks += lock === 'admission' ? 1 : 0;
            return services.authorizations.activeForRoute(route, lock);
          },
        },
      };
      const known = customer('client:known');
      const first = yield* admitOne({ childSources: [], source: known }, contextOf(counted, 0));
      const sources = [customer('client:one'), known, customer('client:two')];
      const payload = { items: sources.map((source) => ({ childSources: [], source })) };
      locks = 0;
      const admitted = yield* handleAdmitSourceProcessingSubjects(payload, contextOf(counted, 1));
      expect(locks).toBe(1);
      expect(admitted.items.map(({ source }) => source)).toEqual(sources);
      expect(admitted.items[1]?.subjectRef).toEqual(first.subjectRef);
      expect(new Set(admitted.items.map(({ subjectRef }) => subjectRef.resourceId)).size).toBe(3);
      expect(admissions.size).toBe(3);
      expect(subjects.size).toBe(3);
      const repeated = yield* handleAdmitSourceProcessingSubjects(payload, contextOf(counted, 2));
      expect(repeated.items.map(({ subjectRef }) => subjectRef)).toEqual(
        admitted.items.map(({ subjectRef }) => subjectRef),
      );
      expect(subjects.size).toBe(3);
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('binds the commitments of each customer to its own children and subject', () =>
    Effect.gen(function* children() {
      const { services } = ledgers(fixture.authorization);
      const context = contextOf(services, 0);
      const items = ['one', 'two'].map((name) => ({
        childSources: [customer(`contact:${name}:a`), customer(`contact:${name}:b`)],
        source: customer(`client:${name}`),
      }));
      const { authorizationRef, items: answers } = yield* handleAdmitSourceProcessingSubjects(
        { items, preparation },
        context,
      );
      expect(answers.map(({ bindingCommitments }) => bindingCommitments)).toEqual(
        answers.map(({ childSources, subjectRef }) =>
          childSources.map((child) =>
            sourceChildBindingCommitment(
              authorizationRef.resourceId,
              context.actionInvocationId,
              sourceProcessingIdentityKey(child),
              subjectRef.resourceId,
            ),
          ),
        ),
      );
      expect(new Set(answers.flatMap(({ bindingCommitments }) => bindingCommitments)).size).toBe(4);
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('writes nothing when one item of the set is not covered or not prepared', () =>
    Effect.gen(function* refusedSet() {
      const { admissions, candidates, services, subjects } = ledgers(fixture.authorization);
      const good = { childSources: [], source: customer('client:one') };
      const withContact = { childSources: [customer('contact:one')], source: customer('client:two') };
      for (const [index, payload] of [
        { items: [good, { childSources: [], source: { ...customer('client:two'), recordType: 'supplier' } }] },
        // A child without a preparation, and a preparation for an item that has nothing to prepare.
        { items: [good, withContact] },
        { items: [good, withContact], preparation },
      ].entries()) {
        const refused = yield* handleAdmitSourceProcessingSubjects(payload, contextOf(services, index)).pipe(
          Effect.flip,
        );
        expect(refused).toBeInstanceOf(PrivacyActionRejected);
      }
      expect(admissions.size + candidates.size + subjects.size).toBe(0);
    }),
  );
  it('takes the records of one route once each, and never a group or an unowned membership', () => {
    const accepts = Schema.is(AdmitSourceProcessingSubjectsPayloadSchema);
    expect(accepts({ items: [item('client:one'), item('client:two')] })).toBe(true);
    for (const items of [
      [],
      [item('client:one'), item('client:one')],
      [item('client:one', 'contact:one'), item('client:two', 'contact:one')],
      [item('client:one', 'client:two'), item('client:two')],
      [item('client:one'), { childSources: [], source: { ...customer('client:two'), routeRef: 'route:other' } }],
      [{ childSources: [], source: { ...customer('group:one'), recordType: 'CUSTOMER_GROUP' } }],
      [{ childSources: [], source: { ...customer('member:one'), recordType: 'CUSTOMER_GROUP_MEMBERSHIP' } }],
    ]) {
      expect(accepts({ items })).toBe(false);
    }
  });
});

describe('ending a source processing authorization', () => {
  it.effect('records the end once and refuses a stale or repeated end', () =>
    Effect.gen(function* end() {
      let stored: SourceProcessingAuthorization = fixture.authorization;
      const services: EndContext['services'] = {
        end: (next) =>
          Effect.sync(() => {
            stored = next;
            return next;
          }),
        get: () => Effect.sync(() => Option.some(stored)),
      };
      const run = (expectedRevision: number) =>
        handleEndSourceProcessingAuthorization(
          {
            authorizationId: fixture.authorization.authorizationRef.resourceId,
            expectedRevision,
            reason: 'Symmy integration removed',
          },
          {
            ...collectorFields(endSourceProcessingAuthorizationAction.descriptor),
            actionInvocationId: '30000000-0000-4000-8000-0000000000c1',
            scope,
            services,
          },
        );
      const ended = yield* run(1);
      expect(ended).toMatchObject({ endReason: 'Symmy integration removed', lifecycle: 'ENDED', revision: 2 });
      expect(ended.endedAt).not.toBeNull();
      expect(Exit.isFailure(yield* Effect.exit(run(1)))).toBe(true);
      expect(Exit.isFailure(yield* Effect.exit(run(2)))).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
});
