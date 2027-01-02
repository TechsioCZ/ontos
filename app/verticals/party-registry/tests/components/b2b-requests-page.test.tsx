// @rstest-environment happy-dom
import { acted, buttons, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import {
  CreateCounterpartyPurchasingProfilePayloadSchema,
  CreateCounterpartyPurchasingProfileResultSchema,
} from '@app/commerce-customer-context/actions/create-counterparty-purchasing-profile';
import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { ApplyCommandPayloadSchema, ApplyCommandResultSchema } from '@app/work-tasks/contracts/apply-command';
import { RecordsApi, RecordsResponseSchema } from '@app/work-tasks/contracts/records';
import type { TaskSchema, TaskState } from '@app/work-tasks/contracts/records';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { fireEvent } from '@testing-library/react';
import { DateTime, Effect, Layer, Predicate, Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { afterEach, beforeEach, expect, it } from 'effect-rstest';

import { partyCommandSchemaErrorLive } from '../../api/party-command-problems.ts';
import { AddContactPointResultSchema } from '../../shared/actions/add-contact-point.ts';
import { CounterpartyCustomerOnboardResultSchema } from '../../shared/actions/counterparty-customer-onboard.ts';
import { CreatePartyResultSchema } from '../../shared/actions/create-party.ts';
import { PartyCommandSchemaErrorMiddleware, partyRegistryCommandsApi } from '../../shared/command-api.ts';
import {
  AresLookupApi,
  AresLookupNotFoundProblemSchema,
  AresLookupResponseSchema,
} from '../../shared/apis/ares-lookup.ts';
import {
  CustomerListApi,
  CustomerListInternalProblemSchema,
  CustomerListResponseSchema,
} from '../../shared/apis/customer-list.ts';
import { PartyContactPointsApi, PartyContactPointsResponseSchema } from '../../shared/apis/party-contact-points.ts';
import { ViesLookupApi } from '../../shared/apis/vies-lookup.ts';
import { B2bRequestsPage } from '../../src/routes/[lang]/prodej/b2b-zadosti/page.tsx';
import { mountInRoute } from '../support/module-ui.ts';

const tenantId = '70000000-0000-4000-8000-000000000020';
const actor = { principalId: '72000000-0000-4000-8000-000000000021', tenantId };
const at = '2026-12-30T08:00:00.000Z';
const colleague = { principalId: '72000000-0000-4000-8000-000000000022', tenantId };
const collectionRef = {
  moduleId: 'work.tasks',
  resourceId: 'tasks',
  resourceType: 'work.tasks.task-collection',
  tenantId,
};

interface Lead {
  readonly company: string;
  readonly dic?: string;
  readonly ico: string;
  readonly state: TaskState;
}
const leads = {
  'request-a': { company: 'Alfa', ico: '27082440', state: 'NEW' },
  'request-b': { company: 'Čepy Beta', dic: 'CZ25596641', ico: '25596641', state: 'NEW' },
  'request-c': { company: 'Delta', ico: '45274649', state: 'NEW' },
  'request-d': { company: 'Zeta', ico: '00006947', state: 'DONE' },
} as const satisfies Record<string, Lead>;

const leadEntries: readonly (readonly [string, Lead])[] = Object.entries(leads);

type StoredTask = Pick<typeof TaskSchema.Encoded, 'comments' | 'history'> & { readonly state: TaskState };
/** The Work Tasks owner's register: one revision for every task, as the real owner keeps it. */
const register = { revision: 1, tasks: new Map<string, StoredTask>() };
const stored = (id: string): StoredTask => register.tasks.get(id) ?? { state: 'NEW' };
/** Changes a task as the owner does: a new state is recorded with its actor and time in the same write. */
const store = (id: string, state: TaskState, who = actor) => {
  const { history = [], ...task } = stored(id);
  register.revision += 1;
  register.tasks.set(id, {
    ...task,
    history: [
      ...history,
      {
        action: 'updated',
        actorDisplayName: who === actor ? 'Petr Svoboda' : 'Jana Nováková',
        actorPrincipalRef: who,
        at: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(at) + register.revision * 1000)),
        changes: [{ after: state, before: task.state, field: 'state' }],
      },
    ],
    state,
  });
};
const unrelatedChange = () => {
  register.revision += 1;
};
const colleagueTakesOver = (id: string) => {
  store(id, 'WAITING', colleague);
  store(id, 'IN_PROGRESS', colleague);
};
/** What somebody else does between this page's read and its next write. */
const beforeNextCommand: (() => void)[] = [];
const commands: (typeof ApplyCommandPayloadSchema.Encoded)[] = [];
const aresLookups: string[] = [];
const viesLookups: string[] = [];
/** Every approval looks the customer up first, before it creates a customer, a profile or an invitation. */
const customerLookups: unknown[] = [];
/** What happens while an approval is onboarding its applicant, and whether the customer register answers. */
const nothing = (): void => {};
const onboarding = { during: nothing, reachable: false };
/** How many current customers carry the IČO of the request, and the writes that create one. */
const customers = { matching: 1 };
const companyWrites: string[] = [];
/** What the owner answers the approval instead of inviting the applicant. */
const noRefusal = 0;
const approval = { committed: nothing, refusal: noRefusal };
const approvals: unknown[] = [];
/** Every invitation the owner was asked for, by its idempotency key; it refuses a key it has closed. */
const invitationKeys: (string | undefined)[] = [];
const closedKeys = new Set<string>();
const invitationKey = 'b2b-request:request-c:approve:74000000-0000-4000-8000-000000000003:1';

const recordsFor = (resourceId: string | undefined) =>
  Schema.decodeUnknownSync(RecordsResponseSchema)({
    actorPrincipalRef: actor,
    assignablePrincipals: [],
    canWrite: true,
    collection: {
      properties: {
        dueDate: { locked: true, type: 'DATE' },
        ownerPrincipalRef: { locked: true, type: 'PRINCIPAL' },
        status: { groups: ['NOT_STARTED', 'IN_PROGRESS', 'DONE'], locked: true, type: 'STATUS' },
        title: { locked: true, type: 'TEXT' },
      },
      ref: collectionRef,
      title: 'Tasks',
    },
    indicators: { open: 0, openByAssignee: [], overdue: 0 },
    items: leadEntries
      .filter(([id]) => resourceId === undefined || id === resourceId)
      .map(([id, { company, dic, ico }]) => ({
        collectionRef,
        contextRefs: [],
        createdAt: at,
        description: `Firma: ${company}\nIČO: ${ico}\nDIČ: ${dic ?? 'neuvedeno'}\nE-mail: ${id}@example.cz`,
        priority: 'NORMAL',
        ref: { moduleId: 'work.tasks', resourceId: id, resourceType: 'work.tasks.task', tenantId },
        ...stored(id),
        title: `Žádost o B2B účet: ${company}`,
        updatedAt: at,
      })),
    principalNames: [],
    referenceDate: '2026-12-30',
    revision: register.revision,
  });

const commentOf = (comment: string) => ({
  authorPrincipalRef: actor,
  createdAt: at,
  id: `comment-${register.revision}`,
  text: comment,
});

const partyRef = (
  resourceType: 'counterparty' | 'counterparty-role-period' | 'party' | 'party-contact-point' | 'party-match-decision',
  resourceId: string,
) => ({
  moduleId: 'party.registry',
  resourceId,
  resourceType: `party.registry.${resourceType}`,
  tenantId,
});
const customerParty = partyRef('party', '74000000-0000-4000-8000-000000000001');
const customerCounterparty = partyRef('counterparty', '74000000-0000-4000-8000-000000000002');
/** The customer that already carries the IČO of request C, with the applicant's e-mail. */
const existingCustomer = Schema.decodeUnknownSync(CustomerListResponseSchema)({
  items: [
    {
      city: null,
      companyId: leads['request-c'].ico,
      counterpartyId: customerCounterparty.resourceId,
      counterpartyRef: customerCounterparty,
      createdAt: at,
      displayName: 'Delta',
      email: null,
      partyId: customerParty.resourceId,
      partyRef: customerParty,
      partyRevision: 1,
      phone: null,
      status: 'ACTIVE',
      vatId: null,
    },
  ],
});
const applicantContact = Schema.decodeUnknownSync(PartyContactPointsResponseSchema)({
  items: [
    {
      contactPointRef: partyRef('party-contact-point', '74000000-0000-4000-8000-000000000003'),
      current: true,
      end: null,
      partyRef: customerParty,
      privacyClassification: 'BUSINESS_SENSITIVE',
      provenance: {
        actorPrincipalId: actor.principalId,
        authoritative: false,
        evidenceReference: 'test',
        method: 'MANUAL_CONFIRMATION',
        source: 'USER_ASSERTION',
      },
      recordedAt: at,
      revision: 1,
      state: 'ACTIVE',
      storedPartyRef: customerParty,
      validFrom: at,
      validTo: null,
      value: {
        displayValue: 'request-c@example.cz',
        lookupValue: 'request-c@example.cz',
        preferred: true,
        type: 'EMAIL',
      },
    },
  ],
});

const ownerRef = (moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType: `${moduleId}.${resourceType}`,
  tenantId,
});
const partyCreated = Schema.decodeUnknownSync(CreatePartyResultSchema)({
  decisionRef: partyRef('party-match-decision', '74000000-0000-4000-8000-000000000004'),
  outcome: 'CREATED',
  partyRef: customerParty,
});
const customerOnboarded = Schema.decodeUnknownSync(CounterpartyCustomerOnboardResultSchema)({
  counterpartyCreated: true,
  counterpartyRef: customerCounterparty,
  legalEntityRef: ownerRef('core.identity', 'legal-entity', '74000000-0000-4000-8000-000000000005'),
  partyRef: customerParty,
  rolePeriodCreated: true,
  rolePeriodRef: partyRef('counterparty-role-period', '74000000-0000-4000-8000-000000000006'),
  roleType: 'CUSTOMER',
  validFrom: at,
  validTo: null,
});
const [applicantContactPoint] = applicantContact.items;
const contactAdded = Schema.decodeUnknownSync(Schema.toType(AddContactPointResultSchema))(applicantContactPoint);

const aresEvidence = (ico: string) =>
  Schema.decodeUnknownSync(AresLookupResponseSchema)({
    cacheAgeSeconds: 0,
    observedAt: at,
    provider: 'ares',
    providerChangedOn: '2026-09-01',
    providerRecordRef: `ares:ico:${ico}`,
    queryIco: ico,
    servedAt: at,
    status: 'FOUND',
    subject: {
      businessName: 'Firma',
      dic: null,
      dissolvedOn: null,
      establishedOn: '2020-01-02',
      ico,
      legalFormCode: '112',
      registeredAddress: null,
    },
  });

const WorkConflictSchema = makeProblemDetailsSchema('ApplyCommandActionConflictProblem', 409, {
  code: Schema.Literal('work_revision_conflict'),
});

/** The owner's command endpoint, served from its published payload and result contracts. */
const WorkActionApi = HttpApi.make('B2bRequestsWorkCommandTestApi')
  .add(
    HttpApiGroup.make('applyCommandAction').add(
      HttpApiEndpoint.post('execute', '/work-tasks/actions/apply-command', {
        error: WorkConflictSchema,
        payload: Schema.toEncoded(ApplyCommandPayloadSchema),
        success: ApplyCommandResultSchema,
      }),
    ),
  )
  .prefix('/work-tasks-api');
const ApprovalConflictSchema = makeProblemDetailsSchema('ApproveB2bRegistrationActionConflictProblem', 409, {
  code: Schema.Literals(['action_invocation_state_invalid', 'invitation_revision_conflict']),
});
const ApprovalForbiddenSchema = makeProblemDetailsSchema('ApproveB2bRegistrationActionForbiddenProblem', 403, {
  code: Schema.Literal('action_permission_denied'),
});
const ApprovalIneligibleSchema = makeProblemDetailsSchema('ApproveB2bRegistrationActionIneligibleProblem', 422, {
  code: Schema.Literal('invitation_invalid'),
});
const ApprovalInternalSchema = makeProblemDetailsSchema('ApproveB2bRegistrationActionInternalProblem', 500);
const CommerceActionsApi = HttpApi.make('B2bRequestsCommerceActionsTestApi')
  .add(
    HttpApiGroup.make('commerceActions').add(
      HttpApiEndpoint.post('profile', '/commerce-customer-context/actions/create-counterparty-purchasing-profile', {
        payload: Schema.toEncoded(CreateCounterpartyPurchasingProfilePayloadSchema),
        success: CreateCounterpartyPurchasingProfileResultSchema,
      }),
      HttpApiEndpoint.post('invitation', '/commerce-customer-context/actions/approve-b2b-registration', {
        error: [ApprovalConflictSchema, ApprovalForbiddenSchema, ApprovalIneligibleSchema, ApprovalInternalSchema],
        payload: Schema.Struct({
          counterpartyRef: Schema.Json,
          deliveryReference: Schema.String,
          requestReference: Schema.String,
        }),
        success: Schema.Json,
      }),
    ),
  )
  .prefix('/commerce-customer-context-api');
const { endpoints } = partyRegistryCommandsApi.groups.partyCommands;
const PartyWritesApi = HttpApi.make('B2bRequestsPartyWritesTestApi')
  .add(
    HttpApiGroup.make('partyCommands')
      .add(endpoints.createParty)
      .add(endpoints.counterpartyCustomerOnboard)
      .add(endpoints.addContactPoint)
      .middleware(PartyCommandSchemaErrorMiddleware),
  )
  .prefix('/party-registry-api');
const companyWrite = <Result,>(name: string, result: Result) =>
  Effect.sync(() => {
    companyWrites.push(name);
    return result;
  });
const ContactsApi = PartyContactPointsApi.prefix('/party-registry-api');
const WorkRecordsApi = RecordsApi.prefix('/work-tasks-api');
const AresApi = AresLookupApi.prefix('/party-registry-api');
const ViesApi = ViesLookupApi.prefix('/party-registry-api');
const CustomersApi = CustomerListApi.prefix('/party-registry-api');
const network = browserNetwork(
  shellGatewayIssuer({
    'commerce-customer-context': '/commerce-customer-context-api',
    'party-registry': '/party-registry-api',
    'work-tasks': '/work-tasks-api',
  }).application,
  serveApi(
    WorkActionApi,
    HttpApiBuilder.group(WorkActionApi, 'applyCommandAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.gen(function* applyCommand() {
          beforeNextCommand.shift()?.();
          if (payload.expectedRevision !== register.revision) {
            return yield* Effect.fail(
              WorkConflictSchema.make({
                code: 'work_revision_conflict',
                detail: 'Work changed',
                status: 409,
                title: 'Work changed',
                type: 'urn:test:work-changed',
              }),
            );
          }
          commands.push(payload);
          const { command } = payload;
          if (Predicate.isTagged(command, 'ChangeTaskState')) {
            store(command.taskRef.resourceId, command.state);
            const [task] = recordsFor(command.taskRef.resourceId).items;
            return task === undefined ? { revision: register.revision } : { revision: register.revision, task };
          }
          if (Predicate.isTagged(command, 'AddTaskComment')) {
            const id = command.taskRef.resourceId;
            const { comments = [] } = stored(id);
            register.revision += 1;
            register.tasks.set(id, { ...stored(id), comments: [...comments, commentOf(command.text)] });
          }
          return { revision: register.revision };
        }),
      ),
    ),
  ),
  serveApi(
    WorkRecordsApi,
    HttpApiBuilder.group(WorkRecordsApi, 'records', (group) =>
      group.handle('execute', ({ payload }) => Effect.sync(() => recordsFor(payload.resourceId))),
    ),
  ),
  serveApi(
    AresApi,
    HttpApiBuilder.group(AresApi, 'aresLookup', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.suspend(() => {
          aresLookups.push(payload.ico);
          return payload.ico === leads['request-a'].ico
            ? Effect.fail(
                AresLookupNotFoundProblemSchema.make({
                  detail: 'Not found',
                  status: 404,
                  title: 'Not found',
                  type: 'urn:test:ares-not-found',
                }),
              )
            : Effect.succeed(aresEvidence(payload.ico));
        }),
      ),
    ),
  ),
  serveApi(
    CustomersApi,
    HttpApiBuilder.group(CustomersApi, 'customerList', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.suspend(() => {
          customerLookups.push(payload);
          onboarding.during();
          if (onboarding.reachable) {
            return Effect.succeed({
              items: [...existingCustomer.items, ...existingCustomer.items].slice(0, customers.matching),
            });
          }
          return Effect.fail(
            CustomerListInternalProblemSchema.make({
              detail: 'Unavailable',
              status: 500,
              title: 'Unavailable',
              type: 'urn:test:customers-unavailable',
            }),
          );
        }),
      ),
    ),
  ),
  serveApi(
    PartyWritesApi,
    HttpApiBuilder.group(PartyWritesApi, 'partyCommands', (group) =>
      group
        .handle('createParty', () => companyWrite('party', partyCreated))
        .handle('counterpartyCustomerOnboard', () => companyWrite('customer', customerOnboarded))
        .handle('addContactPoint', () => companyWrite('contact', contactAdded)),
    ).pipe(Layer.provide(partyCommandSchemaErrorLive)),
  ),
  serveApi(
    ContactsApi,
    HttpApiBuilder.group(ContactsApi, 'partyContactPoints', (group) =>
      group.handle('execute', () => Effect.succeed(applicantContact)),
    ),
  ),
  serveApi(
    CommerceActionsApi,
    HttpApiBuilder.group(CommerceActionsApi, 'commerceActions', (group) =>
      group
        .handle('profile', () =>
          Effect.succeed({
            outcome: 'PROFILE_ALREADY_EXISTS_ACTIVE' as const,
            profileRef: {
              moduleId: 'commerce.customer-context' as const,
              resourceId: 'profile-c',
              resourceType: 'commerce.customer-context.counterparty-purchasing-profile' as const,
              tenantId,
            },
            revision: 1,
            state: 'ACTIVE' as const,
          }),
        )
        .handle('invitation', ({ payload, request }) =>
          Effect.gen(function* approve() {
            const idempotencyKey = request.headers['idempotency-key'];
            invitationKeys.push(idempotencyKey);
            const common = { detail: 'Refused', title: 'Refused', type: 'urn:test:approval-refused' };
            if (idempotencyKey !== undefined && closedKeys.has(idempotencyKey)) {
              return yield* Effect.fail(
                ApprovalConflictSchema.make({ ...common, code: 'action_invocation_state_invalid', status: 409 }),
              );
            }
            if (approval.refusal === 403) {
              return yield* Effect.fail(
                ApprovalForbiddenSchema.make({ ...common, code: 'action_permission_denied', status: 403 }),
              );
            }
            if (approval.refusal === 422) {
              return yield* Effect.fail(
                ApprovalIneligibleSchema.make({ ...common, code: 'invitation_invalid', status: 422 }),
              );
            }
            if (approval.refusal === 409) {
              return yield* Effect.fail(
                ApprovalConflictSchema.make({ ...common, code: 'invitation_revision_conflict', status: 409 }),
              );
            }
            if (approval.refusal === 500) {
              return yield* Effect.fail(ApprovalInternalSchema.make({ ...common, status: 500 }));
            }
            approvals.push(payload);
            approval.committed();
            return {
              invitation: {
                catalogVersion: '1',
                claimProofVersion: 'commerce-invitation-proof.v1',
                counterpartyRef: payload.counterpartyRef,
                createdAt: at,
                deliveryMethod: 'VERIFIED_CONTACT_POINT',
                deliveryReference: payload.deliveryReference,
                expiresAt: '2027-01-06T08:00:00.000Z',
                grantProgress: [],
                intendedPermissions: ['counterparty.profile.read'],
                invitationRef: {
                  moduleId: 'commerce.customer-context',
                  resourceId: 'invitation-c',
                  resourceType: 'commerce.customer-context.counterparty-access-invitation',
                  tenantId,
                },
                invitedBy: actor,
                reason: 'Schválení B2B registrace',
                revision: 1,
                scope: { kind: 'counterparty' },
                state: 'PENDING',
              },
              outcome: 'CREATED',
            };
          }),
        ),
    ),
  ),
  serveApi(
    ViesApi,
    HttpApiBuilder.group(ViesApi, 'viesLookup', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          viesLookups.push(payload.dic);
          return { checkedAt: at, dic: payload.dic, status: 'INVALID' as const };
        }),
      ),
    ),
  ),
);

const rowOf = (company: string): HTMLElement => {
  const row = [...document.querySelectorAll<HTMLElement>('tbody tr')].find((each) =>
    each.textContent?.includes(company),
  );
  if (row === undefined) {
    throw new Error(`missing row ${company}`);
  }
  return row;
};
const checkboxOf = (company: string) => {
  const checkbox = rowOf(company).querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (checkbox === null) {
    throw new Error(`missing checkbox ${company}`);
  }
  return checkbox;
};
const click = (element: Element | undefined) =>
  acted(() => {
    if (element === undefined) {
      throw new Error('missing element to click');
    }
    fireEvent.click(element);
  });
const rowButton = (company: string, name: string) => buttons(name).find((button) => rowOf(company).contains(button));
const dialog = () => document.querySelector('[role="dialog"][data-state="open"]');
const results = () =>
  [...document.querySelectorAll('ul[aria-label="Výsledek zpracování žádostí"] li')].map((item) => item.textContent);
const decidedStates = () =>
  commands.flatMap(({ command }) =>
    Predicate.isTagged(command, 'ChangeTaskState') ? [[command.taskRef.resourceId, command.state]] : [],
  );
const companies = () =>
  [...document.querySelectorAll('tbody tr')].map(
    (row) => leadEntries.find(([, { company }]) => row.textContent?.includes(company))?.[1].company,
  );

const openPage = Effect.gen(function* openPage() {
  yield* pinTestDocument;
  yield* mountInRoute(<B2bRequestsPage />, { path: 'prodej/b2b-zadosti', url: '/cs/prodej/b2b-zadosti' });
  yield* waitUntil(() => text().includes('Delta'));
});
const search = (value: string) =>
  acted(() => {
    const field = document.querySelector('#b2b-requests-search');
    if (field === null) {
      throw new Error('missing search');
    }
    fireEvent.change(field, { target: { value } });
  });
const confirmReject = (reason: string) =>
  Effect.gen(function* confirm() {
    yield* waitUntil(() => document.querySelector('#b2b-reject-reason') !== null);
    expect(buttons('Potvrdit zamítnutí')[0]?.disabled).toBe(true);
    yield* acted(() => {
      const field = document.querySelector('#b2b-reject-reason');
      if (field !== null) {
        fireEvent.change(field, { target: { value: reason } });
      }
    });
    yield* click(buttons('Potvrdit zamítnutí')[0]);
  });

beforeEach(() => {
  register.revision = 1;
  register.tasks = new Map(leadEntries.map(([id, { state }]) => [id, { state }]));
  onboarding.during = nothing;
  onboarding.reachable = false;
  customers.matching = 1;
  companyWrites.length = 0;
  approval.refusal = noRefusal;
  approval.committed = nothing;
  approvals.length = 0;
  invitationKeys.length = 0;
  closedKeys.clear();
  beforeNextCommand.length = 0;
  customerLookups.length = 0;
  commands.length = 0;
  aresLookups.length = 0;
  viesLookups.length = 0;
});
afterEach(unmountAll);

it.layer(network, { excludeTestServices: true })('B2B requests page', (suite) => {
  suite.effect('sorts both ways, opens the detail from the row and only selects from the checkbox', () =>
    Effect.gen(function* table() {
      yield* openPage;
      yield* click(buttons('Firma')[0]);
      expect(companies()).toEqual(['Alfa', 'Čepy Beta', 'Delta', 'Zeta']);
      yield* click(buttons('Firma')[0]);
      expect(companies()).toEqual(['Zeta', 'Delta', 'Čepy Beta', 'Alfa']);

      yield* click(checkboxOf('Alfa'));
      expect(text()).toContain('Vybráno: 1');
      expect(dialog()).toBeNull();
      expect(checkboxOf('Zeta').disabled).toBe(true);

      yield* click(rowOf('Čepy Beta').querySelectorAll('td')[1]);
      yield* waitUntil(() => dialog()?.textContent?.includes('CZ25596641') === true);
      expect(text()).toContain('Vybráno: 1');
      expect(commands).toEqual([]);
    }),
  );

  suite.effect('a row action decides only its row and leaves the selection alone', () =>
    Effect.gen(function* rowAction() {
      yield* openPage;
      yield* click(checkboxOf('Alfa'));
      yield* click(checkboxOf('Čepy Beta'));
      yield* click(rowButton('Delta', 'Zamítnout'));
      yield* confirmReject('Neúplné údaje');
      yield* waitUntil(() => rowOf('Delta').textContent?.includes('Zamítnuto'));
      yield* networkIdle;
      expect(decidedStates()).toEqual([['request-c', 'CANCELLED']]);
      expect(commands[0]?.command).toMatchObject({ text: 'B2B účet zamítnut: Neúplné údaje' });
      expect(results()).toHaveLength(1);
      expect(results()[0]).toContain('Delta');
      expect(text()).toContain('Vybráno: 2');
      expect(checkboxOf('Alfa').checked).toBe(true);
    }),
  );

  suite.effect('a row approval checks only its own company whatever is selected', () =>
    Effect.gen(function* rowApproval() {
      yield* openPage;
      yield* click(checkboxOf('Alfa'));
      yield* click(rowButton('Čepy Beta', 'Schválit'));
      yield* waitUntil(() => results().length === 1);
      yield* networkIdle;
      expect(aresLookups).toEqual(['25596641']);
      expect(results()[0]).toContain('Čepy Beta');
      expect(dialog()).toBeNull();
      expect(text()).toContain('Vybráno: 1');
    }),
  );

  suite.effect('a bulk rejection decides only selected requests that are still pending', () =>
    Effect.gen(function* bulkReject() {
      yield* openPage;
      yield* click(checkboxOf('Alfa'));
      yield* click(checkboxOf('Čepy Beta'));
      // Somebody else approved Beta after this page loaded.
      store('request-b', 'DONE', colleague);
      yield* click(buttons('Zamítnout vybrané')[0]);
      yield* confirmReject('Duplicitní žádost');
      yield* waitUntil(() => rowOf('Čepy Beta').textContent?.includes('Schváleno'));
      yield* networkIdle;
      expect(decidedStates()).toEqual([['request-a', 'CANCELLED']]);
      expect(results()).toHaveLength(2);
      expect(results()[0]).toContain('Alfa (IČO 27082440): B2B žádost byla zamítnuta.');
      expect(results()[1]).toContain('Čepy Beta (IČO 25596641): Žádost už není čekající');
      expect(rowOf('Delta').textContent).toContain('Čeká na vyřízení');
      expect(text()).not.toContain('Vybráno:');
    }),
  );

  suite.effect('a bulk approval checks every selected company in ARES and VIES and reports each refusal', () =>
    Effect.gen(function* bulkApprove() {
      yield* openPage;
      yield* click(checkboxOf('Alfa'));
      yield* click(checkboxOf('Čepy Beta'));
      yield* click(buttons('Schválit vybrané')[0]);
      yield* waitUntil(() => results().length === 2);
      yield* networkIdle;
      expect(aresLookups).toEqual(['27082440', '25596641']);
      expect(viesLookups).toEqual(['CZ25596641']);
      expect(results()[0]).toContain('Firmu s tímto IČO v ARES nelze najít.');
      expect(results()[1]).toContain('DIČ není podle VIES platné.');
      expect(commands).toEqual([]);
      expect(text()).toContain('Vybráno: 2');
    }),
  );

  suite.effect('a selection dropped by a search does not come back when the search is cleared', () =>
    Effect.gen(function* searchSelection() {
      yield* openPage;
      yield* click(checkboxOf('Alfa'));
      expect(text()).toContain('Vybráno: 1');
      yield* search('Čepy Beta');
      yield* waitUntil(() => !text().includes('Alfa'));
      expect(text()).not.toContain('Vybráno:');
      yield* search('');
      yield* waitUntil(() => text().includes('Alfa'));
      expect(checkboxOf('Alfa').checked).toBe(false);
      expect(text()).not.toContain('Vybráno:');

      yield* click(checkboxOf('Delta'));
      yield* click(buttons('Zamítnout vybrané')[0]);
      yield* confirmReject('Duplicitní žádost');
      yield* waitUntil(() => results().length === 1);
      yield* networkIdle;
      expect(decidedStates()).toEqual([['request-c', 'CANCELLED']]);
    }),
  );

  suite.effect('an approval creates nothing when somebody else decides the request after it was read', () =>
    Effect.gen(function* concurrentDecision() {
      yield* openPage;
      yield* click(checkboxOf('Delta'));
      beforeNextCommand.push(() => {
        store('request-c', 'CANCELLED', colleague);
      });
      yield* click(buttons('Schválit vybrané')[0]);
      yield* waitUntil(() => results().length === 1);
      yield* networkIdle;
      expect(aresLookups).toEqual(['45274649']);
      expect(results()[0]).toContain('Žádost už není čekající');
      expect(customerLookups).toEqual([]);
      expect(commands).toEqual([]);
      expect(stored('request-c').state).toBe('CANCELLED');
    }),
  );

  suite.effect(
    'an approval claims its request first, despite unrelated task changes, and gives it back on failure',
    () =>
      Effect.gen(function* failedApproval() {
        yield* openPage;
        beforeNextCommand.push(unrelatedChange);
        yield* click(rowButton('Delta', 'Schválit'));
        yield* waitUntil(() => results().length === 1);
        yield* networkIdle;
        expect(customerLookups).toHaveLength(1);
        expect(results()[0]).toContain('Firmu se nepodařilo založit ani napojit');
        expect(decidedStates()).toEqual([
          ['request-c', 'IN_PROGRESS'],
          ['request-c', 'WAITING'],
        ]);
        expect(rowButton('Delta', 'Schválit')?.disabled).toBe(false);
      }),
  );

  suite.effect('a request a colleague holds can be neither approved nor rejected, only taken over', () =>
    Effect.gen(function* heldByColleague() {
      yield* openPage;
      // The colleague claims it after this page loaded, so the page still offers both decisions.
      colleagueTakesOver('request-c');
      yield* click(rowButton('Delta', 'Zamítnout'));
      yield* confirmReject('Neúplné údaje');
      yield* waitUntil(() => rowOf('Delta').textContent?.includes('Zpracovává Jana Nováková'));
      yield* networkIdle;
      expect(results()[0]).toContain('Žádost zpracovává někdo jiný');
      expect(rowButton('Delta', 'Schválit')).toBeUndefined();
      expect(rowButton('Delta', 'Zamítnout')).toBeUndefined();
      expect(checkboxOf('Delta').disabled).toBe(true);
      expect(commands).toEqual([]);

      yield* click(rowButton('Delta', 'Převzít'));
      yield* waitUntil(() => rowOf('Delta').textContent?.includes('Zpracováváte vy'));
      yield* networkIdle;
      expect(decidedStates()).toEqual([
        ['request-c', 'WAITING'],
        ['request-c', 'IN_PROGRESS'],
      ]);
      yield* click(rowButton('Delta', 'Zamítnout'));
      yield* confirmReject('Neúplné údaje');
      yield* waitUntil(() => rowOf('Delta').textContent?.includes('Zamítnuto'));
      expect(stored('request-c').state).toBe('CANCELLED');
    }),
  );

  suite.effect(
    'an approval a colleague claims first is refused, and so is taking over a claim the page did not show',
    () =>
      Effect.gen(function* staleClaims() {
        yield* openPage;
        beforeNextCommand.push(() => colleagueTakesOver('request-c'));
        yield* click(rowButton('Delta', 'Schválit'));
        yield* waitUntil(() => rowButton('Delta', 'Převzít') !== undefined);
        yield* networkIdle;
        expect(results()[0]).toContain('Žádost zpracovává někdo jiný');

        colleagueTakesOver('request-c');
        yield* click(rowButton('Delta', 'Převzít'));
        yield* waitUntil(() => results().length === 1);
        yield* networkIdle;
        expect(results()[0]).toContain('Žádost zpracovává někdo jiný');
        expect(commands).toEqual([]);
        expect(customerLookups).toEqual([]);
      }),
  );

  for (const reachable of [true, false]) {
    suite.effect(
      `an approval taken over during onboarding stops and leaves the request alone (${reachable ? 'success' : 'failure'})`,
      () =>
        Effect.gen(function* takenOver() {
          yield* openPage;
          onboarding.reachable = reachable;
          onboarding.during = () => colleagueTakesOver('request-c');
          yield* click(rowButton('Delta', 'Schválit'));
          yield* waitUntil(() => results().length === 1);
          yield* networkIdle;
          expect(decidedStates()).toEqual([['request-c', 'IN_PROGRESS']]);
          expect(commands).toHaveLength(1);
          expect(invitationKeys).toEqual([]);
          expect(stored('request-c').state).toBe('IN_PROGRESS');
          expect(stored('request-c').history?.at(-1)?.actorPrincipalRef).toEqual(colleague);
          expect(results()[0]).toContain(
            reachable ? 'Žádost mezitím převzal nebo vyřídil někdo jiný' : 'Delta (IČO 45274649)',
          );
        }),
    );
  }

  suite.effect('unrelated task changes during onboarding do not break the final writes', () =>
    Effect.gen(function* unrelatedChanges() {
      yield* openPage;
      onboarding.reachable = true;
      onboarding.during = () => {
        unrelatedChange();
        beforeNextCommand.push(unrelatedChange);
      };
      yield* click(rowButton('Delta', 'Schválit'));
      yield* waitUntil(() => rowOf('Delta').textContent?.includes('Schváleno'));
      yield* networkIdle;
      expect(decidedStates()).toEqual([
        ['request-c', 'IN_PROGRESS'],
        ['request-c', 'DONE'],
      ]);
      expect(stored('request-c').comments).toHaveLength(2);
      expect(invitationKeys).toEqual([invitationKey]);
    }),
  );

  suite.effect('after a reload the holder continues an unfinished approval without inviting the applicant again', () =>
    Effect.gen(function* continued() {
      store('request-c', 'IN_PROGRESS');
      const invited = commentOf('B2B účet schválen. Ověřeno ARES; přístup byl pozván na request-c@example.cz.');
      register.tasks.set('request-c', { ...stored('request-c'), comments: [invited] });
      yield* openPage;
      expect(rowOf('Delta').textContent).toContain('Zpracováváte vy');
      yield* click(rowButton('Delta', 'Schválit'));
      yield* waitUntil(() => rowOf('Delta').textContent?.includes('Schváleno'));
      yield* networkIdle;
      expect(stored('request-c').comments).toEqual([invited]);
      expect(customerLookups).toEqual([]);
      expect(invitationKeys).toEqual([]);
    }),
  );

  suite.effect('after a reload the holder can give the request back', () =>
    Effect.gen(function* released() {
      store('request-c', 'IN_PROGRESS');
      yield* openPage;
      yield* click(rowButton('Delta', 'Uvolnit'));
      yield* waitUntil(() => results().length === 1);
      yield* networkIdle;
      expect(decidedStates()).toEqual([['request-c', 'WAITING']]);
      expect(rowButton('Delta', 'Uvolnit')).toBeUndefined();
      expect(rowButton('Delta', 'Schválit')?.disabled).toBe(false);
    }),
  );

  suite.effect('an invitation key closed by an earlier refusal does not block the approval', () =>
    Effect.gen(function* closedKey() {
      yield* openPage;
      onboarding.reachable = true;
      closedKeys.add(invitationKey);
      yield* click(rowButton('Delta', 'Schválit'));
      yield* waitUntil(() => rowOf('Delta').textContent?.includes('Schváleno'));
      expect(invitationKeys).toHaveLength(2);
      expect(invitationKeys[0]).toBe(invitationKey);
    }),
  );

  for (const { matching, name, writes } of [
    { matching: 1, name: 'an existing company, without touching the company', writes: [] },
    { matching: 0, name: 'a company the approval creates first', writes: ['party', 'customer', 'contact'] },
  ]) {
    suite.effect(`an approval invites the applicant of ${name}`, () =>
      Effect.gen(function* approvedCompany() {
        yield* openPage;
        onboarding.reachable = true;
        customers.matching = matching;
        yield* click(rowButton('Delta', 'Schválit'));
        yield* waitUntil(() => rowOf('Delta').textContent?.includes('Schváleno'));
        yield* networkIdle;
        expect(companyWrites).toEqual(writes);
        // the operator names no permission and no right of their own: the approval is the whole request
        expect(approvals).toEqual([
          {
            counterpartyRef: customerCounterparty,
            deliveryReference: '74000000-0000-4000-8000-000000000003:1',
            requestReference: 'request-c',
          },
        ]);
        expect(stored('request-c').state).toBe('DONE');
        expect(results()[0]).toContain('Zákazník získá přístup, až pozvánku z e-mailu přijme.');
      }),
    );
  }

  for (const [refusal, message] of [
    [403, 'Nemáte oprávnění schvalovat B2B registrace.'],
    [422, 'protože není platným kontaktem této firmy'],
    [409, 'už u této firmy čeká jiná pozvánka'],
  ] as const) {
    suite.effect(`a refused approval (${refusal}) says why and leaves the request pending`, () =>
      Effect.gen(function* refused() {
        yield* openPage;
        onboarding.reachable = true;
        approval.refusal = refusal;
        yield* click(rowButton('Delta', 'Schválit'));
        yield* waitUntil(() => results().length === 1);
        yield* networkIdle;
        expect(results()[0]).toContain(message);
        expect(stored('request-c').state).toBe('WAITING');
        expect(stored('request-c').comments?.at(-1)?.text).toContain('Pozvánka nebyla vystavena.');
        expect(rowButton('Delta', 'Schválit')?.disabled).toBe(false);
        expect(rowButton('Delta', 'Zamítnout')?.disabled).toBe(false);
      }),
    );
  }

  for (const { message, name, prepare } of [
    {
      message: 'Nevíme, jestli se pozvánka k firemnímu přístupu vystavila.',
      name: 'the answer of the approval is lost',
      prepare: () => {
        approval.refusal = 500;
      },
    },
    {
      message: 'Pozvánka je vystavená, ale žádost se nepodařilo uložit',
      name: 'the invitation is issued but the request cannot be saved',
      prepare: () => {
        // one more conflict than a write is repeated
        approval.committed = () => {
          beforeNextCommand.push(unrelatedChange, unrelatedChange, unrelatedChange, unrelatedChange);
        };
      },
    },
  ]) {
    suite.effect(`when ${name}, the request can only be completed`, () =>
      Effect.gen(function* onlyCompleted() {
        yield* openPage;
        onboarding.reachable = true;
        prepare();
        yield* click(rowButton('Delta', 'Schválit'));
        yield* waitUntil(() => results().length === 1);
        yield* networkIdle;
        expect(results()[0]).toContain(message);
        expect(stored('request-c').state).toBe('WAITING');
        expect(rowButton('Delta', 'Zamítnout')).toBeUndefined();

        // a later refusal does not prove that the first attempt issued nothing
        approval.committed = nothing;
        approval.refusal = 422;
        yield* click(rowButton('Delta', 'Schválit'));
        yield* waitUntil(() => results()[0]?.includes('protože není platným kontaktem') === true);
        yield* networkIdle;
        expect(rowButton('Delta', 'Zamítnout')).toBeUndefined();

        approval.refusal = noRefusal;
        yield* click(rowButton('Delta', 'Schválit'));
        yield* waitUntil(() => rowOf('Delta').textContent?.includes('Schváleno'));
        yield* networkIdle;
        expect(new Set(invitationKeys)).toEqual(new Set([invitationKey]));
        expect(stored('request-c').state).toBe('DONE');
      }),
    );
  }

  suite.effect('a page loaded before the approval started cannot reject the request', () =>
    Effect.gen(function* staleReject() {
      yield* openPage;
      const started = commentOf(
        'Schválení zahájeno, vystavuje se pozvánka k firemnímu přístupu. Žádost lze už jen dokončit schválením.',
      );
      register.tasks.set('request-c', { ...stored('request-c'), comments: [started] });
      yield* click(rowButton('Delta', 'Zamítnout'));
      yield* confirmReject('Neúplné údaje');
      yield* waitUntil(() => results().length === 1);
      yield* networkIdle;
      expect(results()[0]).toContain('Žádost nelze zamítnout');
      expect(commands).toEqual([]);
      expect(stored('request-c').state).toBe('NEW');
    }),
  );

  suite.effect('a company with two customer records is never linked by guess', () =>
    Effect.gen(function* ambiguousCompany() {
      yield* openPage;
      onboarding.reachable = true;
      customers.matching = 2;
      yield* click(rowButton('Delta', 'Schválit'));
      yield* waitUntil(() => results().length === 1);
      yield* networkIdle;
      expect(results()[0]).toContain('Firmě odpovídá víc záznamů');
      expect(companyWrites).toEqual([]);
      expect(approvals).toEqual([]);
      expect(stored('request-c').state).toBe('WAITING');
    }),
  );
});
