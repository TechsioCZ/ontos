import type { OperationalScope } from '@app/core-runtime';
import {
  defineDatabaseIdentityEnrollment,
  defineTenantModuleEntrypoint,
  loadCheckedActiveApplicationComposition,
  OntosOperationContractSchema,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
} from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import {
  makeModuleContractFixture,
  makeOwnerApplicationCompositionFixture,
} from '@app/core-runtime/testing/module-contract';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { getReadHandler, getReadServiceFactory } from '@app/core-runtime/testing/reads';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { privacyOwnerDescriptors } from '@app/privacy/testing/owner-descriptors';
import { Context, Effect, Layer, Match, Predicate, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';

import { withModuleOperationExecution } from '../../../../packages/core-runtime/src/modules/module-operation-execution.ts';
import { CustomerGroupDefinitionSourceRequestSchema } from '../../shared/apis/customer-group-definition-source.ts';
import type { CustomerGroupDefinitionFurtherResultSchema } from '../../shared/apis/customer-group-definition-source.ts';
import { CustomerProfileSourceRequestSchema } from '../../shared/apis/customer-profile-source.ts';
import type { CustomerProfileSourceFurtherResultSchema } from '../../shared/apis/customer-profile-source.ts';
import { customerGroupDefinitionSourceRead } from '../../src/api/customer-group-definition-source.read.ts';
import { customerProfileSourceRead } from '../../src/api/customer-profile-source.read.ts';
import { CommerceSourceProcessingEligibility } from '../../src/integrations/source-processing-eligibility.ts';
import { CommerceSourceProcessingRejected } from '../../src/integrations/source-processing-rejected.ts';
import { CommerceSourceProfileOwnerProof } from '../../src/integrations/source-profile-owner-proof.ts';
import { ProfilePersistenceDependencyFailure } from '../../src/persistence/profile-persistence.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

const UNIT = 128;
const COMPOSITION_REVISION = 'a'.repeat(64);
const tenantId = 'ab000000-0000-4000-8000-000000000001';
const legalEntityId = 'ab000000-0000-4000-8000-000000000002';
const at = '2026-01-01T00:00:00.000Z';
const id = (index: number) => `ab100000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const scope: OperationalScope = {
  authContextRef: 'api-key:record-sets',
  authMethod: 'api_key',
  correlationId: 'record-sets',
  legalEntityId,
  principalId: 'ab000000-0000-4000-8000-000000000003',
  tenantId,
};
const route = { id: 'source-route', revision: 'r1' };
const authority = { issuer: 'erp', mappingRevision: 'v1', namespace: 'customers', route };
/** Every record of a unit names what the owner holds for it. */
const recordsOf = (kinds: readonly string[], length = UNIT) =>
  Array.from({ length }, (_, index) => `${kinds[index % kinds.length]}-${index}`);
const indexOf = (recordId: string) => Number(recordId.split('-').at(-1));
const currentOf = (recordIds: readonly string[]) => {
  const [recordId, ...furtherRecordIds] = recordIds;
  return furtherRecordIds.length === 0
    ? { ...authority, mode: 'CURRENT', recordId }
    : { ...authority, furtherRecordIds, mode: 'CURRENT', recordId };
};

type StoredGroup = typeof CustomerGroupDefinitionFurtherResultSchema.Encoded;
type StoredCustomer = typeof CustomerProfileSourceFurtherResultSchema.Encoded;
type Stored = StoredGroup | StoredCustomer;
const currentRequestFields = CustomerProfileSourceRequestSchema.members[0].fields;
const askedSchema = Schema.Struct({
  value: Schema.Struct({
    furtherRecordIds: currentRequestFields.furtherRecordIds,
    recordId: currentRequestFields.recordId,
  }),
});
/** The owner routine's answer for the records it is asked for, and every statement the owner was sent. */
const ownerDatabase = (answer: (recordId: string) => Stored, answersFurther = true) => {
  const statements: string[] = [];
  const connection = testSqlConnection((query, params) =>
    Effect.gen(function* connectionProgram() {
      if (query.includes('current_user::text as role')) {
        return [
          { legal_entity_id: legalEntityId, operation_at: new Date(at), role: 'ontos_runtime', tenant_id: tenantId },
        ];
      }
      if (/^(?:BEGIN|COMMIT|ROLLBACK)/u.test(query)) {
        return [];
      }
      statements.push(query);
      const asked = params.find(Schema.is(askedSchema));
      const { furtherRecordIds, recordId } = (yield* Schema.decodeUnknownEffect(askedSchema)(asked).pipe(Effect.orDie))
        .value;
      const own = answer(recordId);
      if (Predicate.isTagged(own, 'DENIED')) {
        return [{ outcome: 'SOURCE_AUTHORITY_DENIED', result: null }];
      }
      if (Predicate.isTagged(own, 'UNAVAILABLE')) {
        return [{ outcome: 'UNAVAILABLE', result: null }];
      }
      const result =
        furtherRecordIds === undefined || !answersFurther
          ? own
          : { ...own, furtherResults: furtherRecordIds.map(answer) };
      return [{ outcome: query.includes('group_definition') ? 'FOUND' : 'AVAILABLE', result }];
    }),
  );
  const database = Effect.scoped(
    Effect.flatMap(
      Layer.build(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
      (context) => Effect.provideContext(testCoreDatabase, context),
    ),
  );
  return { database, statements };
};

const storedGroup = (recordId: string): StoredGroup => {
  if (!recordId.startsWith('bound')) {
    return { _tag: recordId.startsWith('foreign') ? 'DENIED' : 'ABSENT' };
  }
  const revision = {
    changeKind: 'CREATED' as const,
    description: 'Wholesale buyers',
    membershipCriteria: 'The source assigns each buyer',
    name: 'Wholesale buyers',
    purpose: 'Classification',
    reason: 'Created',
    recordedAt: at,
    revision: 1,
  };
  return {
    _tag: 'CURRENT',
    group: {
      businessCode: 'WHOLESALE_BUYERS',
      currentDefinition: revision,
      currentState: 'ACTIVE',
      definitionHistory: [revision],
      groupRef: {
        moduleId: 'commerce.customer-context',
        resourceId: id(indexOf(recordId)),
        resourceType: 'commerce.customer-context.customer-group',
        tenantId,
      },
      lifecycleHistory: [{ activeFrom: at, archivedAt: null, reason: 'Created', recordedAt: at }],
      meaningKey: 'symmy.wholesale-buyers',
      revision: 1,
    },
    source: {
      ...authority,
      definitionEvidence: { kind: 'SOURCE_RECORD', reference: recordId, revision: '1' },
      effectId: `effect-${recordId}`,
      order: 1,
      recordId,
      revision: '1',
      sourceCode: recordId,
    },
  };
};
const readGroups = Effect.fn('RecordSetsTest.readGroups')(function* readGroups(
  recordIds: readonly string[],
  owner: ReturnType<typeof ownerDatabase> = ownerDatabase(storedGroup),
) {
  const input = yield* Schema.decodeUnknownEffect(CustomerGroupDefinitionSourceRequestSchema)(currentOf(recordIds));
  const database = yield* owner.database;
  return yield* database.transaction((transaction) =>
    Effect.gen(function* read() {
      const scoped = yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));
      const services = yield* getReadServiceFactory(customerGroupDefinitionSourceRead)(
        scoped,
        scope,
        COMPOSITION_REVISION,
      );
      return yield* getReadHandler(customerGroupDefinitionSourceRead)(input, {
        readKey: customerGroupDefinitionSourceRead.descriptor.readKey,
        scope,
        services,
      });
    }),
  );
});

describe('the customer groups a source bound its records to', () => {
  it.effect('reads 128 records with the one statement of a single record, each answered in the request order', () =>
    Effect.gen(function* unit() {
      const recordIds = recordsOf(['bound', 'missing', 'foreign', 'bound']);
      const owner = ownerDatabase(storedGroup);
      const { evidence, result } = yield* readGroups(recordIds, owner);
      expect(owner.statements).toHaveLength(1);
      expect(result).toEqual({ ...storedGroup('bound-0'), furtherResults: recordIds.slice(1).map(storedGroup) });
      expect(evidence).toEqual({ resultCount: UNIT / 2 });

      const single = ownerDatabase(storedGroup);
      expect(yield* readGroups(['bound-0'], single)).toEqual({
        evidence: { resultCount: 1 },
        result: storedGroup('bound-0'),
      });
      expect(single.statements).toEqual(owner.statements);
    }),
  );

  it.effect('refuses the read for a record of its own another route stored, and an answer for fewer records', () =>
    Effect.gen(function* refused() {
      expect(yield* readGroups(['foreign-0', 'bound-1']).pipe(Effect.flip)).toBeInstanceOf(ReadPermissionDenied);
      const short = readGroups(['bound-0', 'bound-1'], ownerDatabase(storedGroup, false));
      expect(yield* short.pipe(Effect.flip)).toBeInstanceOf(ReadHandlerUnavailable);
      expect(Schema.is(CustomerGroupDefinitionSourceRequestSchema)(currentOf(recordsOf(['bound'], UNIT)))).toBe(true);
      expect(Schema.is(CustomerGroupDefinitionSourceRequestSchema)(currentOf(recordsOf(['bound'], UNIT + 1)))).toBe(
        false,
      );
    }),
  );
});

const partyRef = (index: number) => ({
  moduleId: 'party.registry' as const,
  resourceId: id(index),
  resourceType: 'party.registry.party' as const,
  tenantId,
});
const storedCustomer = (recordId: string): StoredCustomer => {
  if (recordId.startsWith('missing')) {
    return { _tag: 'ABSENT' };
  }
  if (recordId.startsWith('company')) {
    return { _tag: 'UNAVAILABLE' };
  }
  const index = indexOf(recordId);
  return {
    _tag: 'CURRENT',
    item: {
      partyRef: partyRef(index),
      partySourceReference: {
        occurrenceId: `person-${recordId}`,
        recordId,
        source: { issuer: 'erp', namespace: 'people', recordType: 'CUSTOMER', routeRef: route.id },
      },
      profile: {
        profileRef: {
          kind: 'RETAIL',
          moduleId: 'commerce.customer-context',
          resourceId: id(index),
          resourceType: 'commerce.customer-context.retail-customer-profile',
          tenantId,
        },
        revision: 1,
        state: 'ACTIVE',
        subject: {
          kind: 'RETAIL',
          partyRef: partyRef(index),
          sellingLegalEntityRef: {
            moduleId: 'core.identity',
            resourceId: legalEntityId,
            resourceType: 'core.identity.legal-entity',
            tenantId,
          },
        },
      },
      source: {
        ...authority,
        effectId: `effect-${recordId}`,
        occurrenceId: `customer-${recordId}`,
        order: 1,
        recordId,
        recordType: 'CUSTOMER',
        revision: '1',
      },
    },
  };
};
/** What one record of a unit is answered: Privacy refuses `refused`, and Party is unreachable for `outage`. */
const answeredCustomer = (recordId: string): StoredCustomer => {
  if (recordId.startsWith('refused')) {
    return { _tag: 'REFUSED' };
  }
  if (recordId.startsWith('outage')) {
    return { _tag: 'UNAVAILABLE' };
  }
  return Match.value(storedCustomer(recordId)).pipe(
    Match.tag('CURRENT', ({ item }) => ({
      _tag: 'CURRENT' as const,
      item: { ...item, icoAuthority: 'PERSONAL' as const },
    })),
    Match.orElse((stored) => stored),
  );
};
const peers = () => {
  let open = 0;
  let widest = 0;
  const counted = <Value, Failure>(answer: Effect.Effect<Value, Failure>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        open += 1;
        widest = Math.max(widest, open);
      }),
      () => Effect.yieldNow.pipe(Effect.andThen(answer)),
      () =>
        Effect.sync(() => {
          open -= 1;
        }),
    );
  const context = Context.mergeAll(
    Context.make(CommerceSourceProcessingEligibility, {
      check: (_scope, input) =>
        counted(
          input.source?.recordId.startsWith('refused') === true
            ? Effect.fail(new CommerceSourceProcessingRejected({ code: 'DENIED', reason: 'Denied' }))
            : Effect.succeed({
                authorityIncarnation: 'record-sets',
                authorityRevision: '1',
                evaluatedAt: at,
                evidence: {
                  authoritativeReferences: [],
                  currentnessConditions: [],
                  evaluatedScope: {
                    controllerRef: legalEntityId,
                    dataCategoryRefs: ['customer-profile'],
                    operation: input.operation,
                    processingScopeRef: { scopeId: 'record-sets', scopeType: 'privacy.processing-scope' },
                    purposeRef: 'customer-profile-source',
                    purposeVersionId: '1',
                    recipientRefs: [],
                    subjectRef: {
                      moduleId: 'privacy.core',
                      resourceId: id(1),
                      resourceType: 'privacy.core.privacy-subject',
                      tenantId,
                    },
                  },
                  outcome: 'ALLOWED',
                  policyRevisions: [],
                  reasonCodes: ['record-sets'],
                  trustedDecisionTime: at,
                },
                outcome: 'ALLOWED',
              } as const),
        ),
      checkSet: () => Effect.die('Standing customers are checked one by one'),
    }),
    Context.make(CommerceSourceProfileOwnerProof, {
      admissionSet: () => Effect.die('Standing customers are admitted one by one'),
      counterparty: () => Effect.die('No customer of this test is a Counterparty'),
      retail: (_scope, ref, _source, reference) =>
        counted(
          reference.recordId.startsWith('outage')
            ? Effect.fail(new ProfilePersistenceDependencyFailure({ reason: 'Party is unreachable' }))
            : Effect.succeed({
                currentAdmission: {
                  outcome: 'SOURCE_PERSON_CURRENT',
                  partyRef: ref,
                  partyRevision: 1,
                  sourceActionInvocationId: id(2),
                  sourceDecisionRef: {
                    moduleId: 'party.registry',
                    resourceId: id(3),
                    resourceType: 'party.registry.party-match-decision',
                    tenantId,
                  },
                  sourceReference: reference,
                },
                outcome: 'CURRENT_PARTY_RESOLVED',
                partyResourceId: ref.resourceId,
                partyResourceRevision: '1',
              } as const),
        ),
    }),
  );
  return { context, widest: () => widest };
};
// Only the public Party Reads take part; Commerce's own requirements come from its real registration.
const party = makeModuleContractFixture({ appId: 'party-registry', moduleId: 'party.registry' });
const partyRead = (name: string, operationKey: string) =>
  Schema.decodeUnknownSync(OntosOperationContractSchema)({
    apiKey: `party.registry.${name}`,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: `party.registry.api.${name}`,
      moduleKey: 'party.registry',
      role: 'api',
    }),
    operationKey,
    schemaVersion: '1',
  });
const composition = makeOwnerApplicationCompositionFixture({
  additionalOwners: [
    { appId: 'privacy', descriptors: privacyOwnerDescriptors },
    {
      appId: party.deployment.appId,
      descriptors: {
        actions: [],
        moduleId: party.manifest.module.id,
        operationContracts: [partyRead('source-person-admission', 'sourcePersonAdmission.execute')],
        outboxSubscriptions: [],
        shellContributions: party.manifest.publicSurface.shellContributions,
      },
    },
  ],
  appId: 'commerce-customer-context',
  ownerRegistration: commerceCustomerContextRegistration,
});
const readCustomers = Effect.fn('RecordSetsTest.readCustomers')(function* readCustomers(
  recordIds: readonly string[],
  owner: ReturnType<typeof ownerDatabase> = ownerDatabase(storedCustomer),
  owners: ReturnType<typeof peers> = peers(),
) {
  const input = yield* Schema.decodeUnknownEffect(CustomerProfileSourceRequestSchema)({
    ...currentOf(recordIds),
    recordType: 'CUSTOMER',
  });
  const { applicationComposition } = yield* composition;
  const { catalog, snapshot } = yield* loadCheckedActiveApplicationComposition(applicationComposition);
  const database = yield* owner.database;
  return yield* database
    .transaction((transaction) =>
      Effect.gen(function* read() {
        const scoped = yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));
        const services = yield* getReadServiceFactory(customerProfileSourceRead)(scoped, scope, COMPOSITION_REVISION);
        return yield* withModuleOperationExecution(
          {
            loadCatalog: Effect.succeed(catalog),
            ownerRegistration: commerceCustomerContextRegistration,
            phase: 'execution',
            registration: customerProfileSourceRead,
            revision: snapshot.composition.revision,
            scope,
          },
          getReadHandler(customerProfileSourceRead)(input, {
            readKey: customerProfileSourceRead.descriptor.readKey,
            scope,
            services,
          }),
        );
      }),
    )
    .pipe(Effect.provideContext(owners.context));
});

describe('the customers a source bound its records to', () => {
  it.effect('reads 128 records with the one statement of a single record, each answered in the request order', () =>
    Effect.gen(function* unit() {
      const recordIds = recordsOf([
        'current',
        'missing',
        'refused',
        'company',
        'outage',
        'current',
        'current',
        'missing',
      ]);
      const owner = ownerDatabase(storedCustomer);
      const owners = peers();
      const { evidence, result } = yield* readCustomers(recordIds, owner, owners);
      expect(owner.statements).toHaveLength(1);
      expect(result).toEqual({
        ...answeredCustomer('current-0'),
        furtherResults: recordIds.slice(1).map(answeredCustomer),
      });
      expect(evidence).toMatchObject({ resultCount: (UNIT * 3) / 8 });
      expect(owners.widest()).toBe(4);

      const single = ownerDatabase(storedCustomer);
      expect(yield* readCustomers(['current-0'], single)).toEqual({
        evidence: {
          resultCount: 1,
          resultFingerprintHash: '568b9d3e12c9986cc3eee2693d2931e41d202075901cea0d36966455d90be977',
          resultFingerprintSchema: 'commerce.customer-context.customer-profile-source.ordered-ids.v1',
        },
        result: answeredCustomer('current-0'),
      });
      expect(single.statements).toEqual(owner.statements);
    }),
  );

  it.effect('fails the read for its own unproved record and for an answer for fewer records', () =>
    Effect.gen(function* refused() {
      for (const read of [
        readCustomers(['company-0', 'current-1']),
        readCustomers(['outage-0', 'current-1']),
        readCustomers(['current-0', 'current-1'], ownerDatabase(storedCustomer, false)),
      ]) {
        expect(yield* read.pipe(Effect.flip)).toBeInstanceOf(ReadHandlerUnavailable);
      }
      // A refusal of its own record is an answer, not a problem, and the others are still answered.
      const { result } = yield* readCustomers(['refused-0', 'current-1']);
      expect(result).toEqual({ ...answeredCustomer('refused-0'), furtherResults: [answeredCustomer('current-1')] });
    }),
  );
});
