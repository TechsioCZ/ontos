// @rstest-environment happy-dom
import { acted, buttons, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { ApplyCommandPayloadSchema, ApplyCommandResultSchema } from '@app/work-tasks/contracts/apply-command';
import { RecordsApi, RecordsResponseSchema } from '@app/work-tasks/contracts/records';
import type { TaskState } from '@app/work-tasks/contracts/records';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { fireEvent } from '@testing-library/react';
import { Effect, Predicate, Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { afterEach, beforeEach, expect, it } from 'effect-rstest';

import {
  AresLookupApi,
  AresLookupNotFoundProblemSchema,
  AresLookupResponseSchema,
} from '../../shared/apis/ares-lookup.ts';
import { CustomerListApi, CustomerListInternalProblemSchema } from '../../shared/apis/customer-list.ts';
import { ViesLookupApi } from '../../shared/apis/vies-lookup.ts';
import { B2bRequestsPage } from '../../src/routes/[lang]/prodej/b2b-zadosti/page.tsx';
import { mountInRoute } from '../support/module-ui.ts';

const tenantId = '70000000-0000-4000-8000-000000000020';
const actor = { principalId: '72000000-0000-4000-8000-000000000021', tenantId };
const at = '2026-12-30T08:00:00.000Z';
/** Later than any test run, so a claim made then never counts as abandoned. */
const stillClaimedAt = '2999-01-01T00:00:00.000Z';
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

/** The Work Tasks owner's register: one revision for every task, as the real owner keeps it. */
const register = { revision: 1, states: new Map<string, TaskState>(), updatedAt: new Map<string, string>() };
/** What somebody else does between this page's read and its next write. */
const beforeNextCommand: (() => void)[] = [];
const commands: (typeof ApplyCommandPayloadSchema.Encoded)[] = [];
const aresLookups: string[] = [];
const viesLookups: string[] = [];
/** Every approval looks the customer up first, before it creates a customer, a profile or an invitation. */
const customerLookups: unknown[] = [];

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
        state: register.states.get(id),
        title: `Žádost o B2B účet: ${company}`,
        updatedAt: register.updatedAt.get(id) ?? at,
      })),
    principalNames: [],
    referenceDate: '2026-12-30',
    revision: register.revision,
  });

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
const WorkRecordsApi = RecordsApi.prefix('/work-tasks-api');
const AresApi = AresLookupApi.prefix('/party-registry-api');
const ViesApi = ViesLookupApi.prefix('/party-registry-api');
const CustomersApi = CustomerListApi.prefix('/party-registry-api');
const network = browserNetwork(
  shellGatewayIssuer({ 'party-registry': '/party-registry-api', 'work-tasks': '/work-tasks-api' }).application,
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
          register.revision += 1;
          const { command } = payload;
          if (Predicate.isTagged(command, 'ChangeTaskState')) {
            register.states.set(command.taskRef.resourceId, command.state);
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
  register.states = new Map(leadEntries.map(([id, { state }]) => [id, state]));
  register.updatedAt.clear();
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
      register.states.set('request-b', 'DONE');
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
      expect(results()[0]).toContain('Firmu se nepodařilo ověřit v ARES.');
      expect(results()[1]).toContain('DIČ se nepodařilo ověřit ve VIES.');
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
        register.states.set('request-c', 'CANCELLED');
        register.revision += 1;
      });
      yield* click(buttons('Schválit vybrané')[0]);
      yield* waitUntil(() => results().length === 1);
      yield* networkIdle;
      expect(aresLookups).toEqual(['45274649']);
      expect(results()[0]).toContain('Žádost už není čekající');
      expect(customerLookups).toEqual([]);
      expect(commands).toEqual([]);
      expect(register.states.get('request-c')).toBe('CANCELLED');
    }),
  );

  suite.effect(
    'an approval claims its request first, despite unrelated task changes, and gives it back on failure',
    () =>
      Effect.gen(function* failedApproval() {
        yield* openPage;
        beforeNextCommand.push(() => {
          register.revision += 1;
        });
        yield* click(rowButton('Delta', 'Schválit'));
        yield* waitUntil(() => results().length === 1);
        yield* networkIdle;
        expect(customerLookups).toHaveLength(1);
        expect(decidedStates()).toEqual([
          ['request-c', 'IN_PROGRESS'],
          ['request-c', 'WAITING'],
        ]);
        expect(rowButton('Delta', 'Schválit')?.disabled).toBe(false);
      }),
  );

  suite.effect('a request somebody else is approving cannot be decided until that approval is abandoned', () =>
    Effect.gen(function* claimedRequest() {
      yield* openPage;
      register.states.set('request-c', 'IN_PROGRESS');
      register.updatedAt.set('request-c', stillClaimedAt);
      yield* click(rowButton('Delta', 'Zamítnout'));
      yield* confirmReject('Neúplné údaje');
      yield* waitUntil(() => results().length === 1);
      yield* networkIdle;
      expect(results()[0]).toContain('Žádost právě zpracovává někdo jiný');
      expect(commands).toEqual([]);

      register.updatedAt.set('request-c', at);
      yield* click(rowButton('Delta', 'Schválit'));
      yield* waitUntil(() => customerLookups.length === 1);
      yield* networkIdle;
      expect(decidedStates().slice(0, 2)).toEqual([
        ['request-c', 'WAITING'],
        ['request-c', 'IN_PROGRESS'],
      ]);
    }),
  );
});
