// @rstest-environment happy-dom
// The customer detail: the same complete body in the side panel and on its own page, the exact Counterparty of the
// selected company with a current CUSTOMER role, refused, foreign and stale states that never show a record they should
// not, one Save that sends the edited draft once, and the customer's name handed to the Shell frame for the tab. The
// page runs on its real i18n, router and generated clients; the Shell's gateway issuer and Party Registry's reads and
// commands answer in process through their HttpApi contracts.
import { customerHistoryRows } from '../../src/routes/[lang]/prodej/zakaznici/customers-model.ts';
import { useDocumentTitle } from '@app/admin-ui';
import { acted, settle, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import { moduleChangeEvent } from '@app/shared-contracts/page-data';
import {
  browserNetwork,
  networkIdle,
  networkQuietExcept,
  networkSteady,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApi, HttpApiGroup } from '@modern-js/bff-effect/effect-client';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'effect-rstest';
import { DateTime, Deferred, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { useEffect } from 'react';
import type { ReactElement, ReactNode } from 'react';

import { partyCommandSchemaErrorLive } from '../../api/party-command-problems.ts';
import { CustomerListApi, CustomerListItemSchema } from '../../shared/apis/customer-list.ts';
import type { CustomerListRequest } from '../../shared/apis/customer-list.ts';
import {
  CounterpartyReadApi,
  CounterpartyReadForbiddenProblemSchema,
  CounterpartyReadInternalProblemSchema,
  CounterpartyReadNotFoundProblemSchema,
  CounterpartyReadResponseSchema,
} from '../../shared/apis/counterparty-read.ts';
import type { CounterpartyReadRequest } from '../../shared/apis/counterparty-read.ts';
import { PartyContactPointsApi } from '../../shared/apis/party-contact-points.ts';
import { PartyDetailApi } from '../../shared/apis/party-detail.ts';
import type { PartyDetailRequest } from '../../shared/apis/party-detail.ts';
import { PartyOfficialIdentifierHistoryApi } from '../../shared/apis/party-official-identifier-history.ts';
import { partyRegistryCommandsApi } from '../../shared/command-api.ts';
import type { UpdatePartyPayloadSchema } from '../../shared/command-api.ts';
import { PartySchema } from '../../shared/domain/identity-contracts.ts';
import { partyRegistryI18nResources } from '../../src/i18n/resources.ts';
import { CustomerDetailDialog } from '../../src/routes/[lang]/prodej/zakaznici/customer-detail-dialog.tsx';
import {
  CustomerDetailPage,
  CustomerDetailPageNotice,
  CustomerDetailPageRecordView,
  CustomerDetailPageRouteParams,
} from '../../src/routes/[lang]/prodej/zakaznici/[id]/page.tsx';
import { routeMeta } from '../../src/routes/[lang]/prodej/zakaznici/[id]/route.meta.ts';
import {
  customerDetailPageData,
  customerDetailPageInput,
  customerDetailPageStatus,
  loadCustomerDetailPageRecord,
} from '../../src/routes/[lang]/prodej/zakaznici/customer-detail-page-data.ts';
import type { CustomerDetailPageRecord } from '../../src/routes/[lang]/prodej/zakaznici/customer-detail-page-data.ts';
import { mountInRoute } from '../support/module-ui.ts';
import { expectHumanReadable } from '../support/visible-text.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const partyId = '20000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const otherLegalEntityId = '30000000-0000-4000-8000-000000000009';
const counterpartyId = '40000000-0000-4000-8000-000000000001';
const rolePeriodId = '50000000-0000-4000-8000-000000000001';
const principalId = '70000000-0000-4000-8000-000000000001';
const instant = '2026-10-15T10:00:00.000Z';

const partyRef = {
  moduleId: 'party.registry' as const,
  resourceId: partyId,
  resourceType: 'party.registry.party' as const,
  tenantId,
};
const counterpartyRef = {
  moduleId: 'party.registry' as const,
  resourceId: counterpartyId,
  resourceType: 'party.registry.counterparty' as const,
  tenantId,
};
const legalEntityRef = {
  moduleId: 'core.identity' as const,
  resourceId: legalEntityId,
  resourceType: 'core.identity.legal-entity' as const,
  tenantId,
};
const provenance = {
  evidenceReference: 'contract:2026-42',
  method: 'SIGNED_CONTRACT',
  reason: 'Signed commercial agreement establishes the context.',
  source: 'contracts.core',
};
const customerRole = {
  endProvenance: null,
  provenance,
  recordedAt: instant,
  rolePeriodRef: {
    moduleId: 'party.registry' as const,
    resourceId: rolePeriodId,
    resourceType: 'party.registry.counterparty-role-period' as const,
    tenantId,
  },
  roleType: 'CUSTOMER' as const,
  state: 'ACTIVE' as const,
  validFrom: instant,
  validTo: null,
};
const context = { displayName: 'Staff', legalEntityId, principalId, tenantId };
const routeParams = Schema.decodeSync(CustomerDetailPageRouteParams)({ id: counterpartyId });
const pageInput = Option.getOrThrow(customerDetailPageInput(context, { id: counterpartyId }));
const customer = Schema.decodeSync(CustomerListItemSchema)({
  city: null,
  companyId: null,
  counterpartyId,
  counterpartyRef,
  createdAt: instant,
  displayName: 'Eva Bílá',
  email: null,
  partyId,
  partyRef,
  partyRevision: 1,
  phone: null,
  status: 'ACTIVE',
  vatId: null,
});

const party = Schema.decodeSync(PartySchema)({
  archivedAt: null,
  businessName: null,
  createdAt: instant,
  displayName: 'Eva Bílá',
  firstName: 'Eva Bílá',
  lastName: null,
  partyRef,
  partyType: 'PERSON',
  revision: 1,
  updatedAt: instant,
});
const counterparty = Schema.decodeSync(CounterpartyReadResponseSchema)({
  counterpartyRef,
  createdAt: instant,
  currentRoles: [customerRole],
  legalEntityRef,
  party: {
    archived: false,
    canonicalPartyRef: partyRef,
    displayName: 'Eva Bílá',
    partyType: 'PERSON',
    storedPartyRef: partyRef,
  },
});
const identity = {
  currentFactAssertions: [],
  party,
  resolution: { aliasChain: [], canonicalPartyRef: partyRef, kind: 'DIRECT' as const, requestedPartyRef: partyRef },
};
const record: CustomerDetailPageRecord = {
  contacts: { status: 'ready', value: { items: [] } },
  counterparty,
  identifiers: { status: 'ready', value: { items: [] } },
  identity: { status: 'ready', value: identity },
  now: DateTime.makeUnsafe(instant),
};
const endedIdentifier = {
  identifierType: 'ICO' as const,
  namespace: 'CZ:ICO',
  normalizedValue: '01000004',
  officialIdentifierRef: {
    moduleId: 'party.registry' as const,
    resourceId: '60000000-0000-4000-8000-000000000001',
    resourceType: 'party.registry.party-official-identifier' as const,
    tenantId,
  },
  partyRef,
  recordedAt: instant,
  state: 'ENDED' as const,
  validFrom: instant,
  validTo: instant,
  verification: 'UNVERIFIED' as const,
};

const updated = { ...party, displayName: Option.some('Eva Černá'), revision: 2 };

/** What Party Registry answers the next counterparty read with; each test scripts it. */
let counterpartyAnswer: Effect.Effect<
  typeof counterparty,
  | typeof CounterpartyReadForbiddenProblemSchema.Type
  | typeof CounterpartyReadInternalProblemSchema.Type
  | typeof CounterpartyReadNotFoundProblemSchema.Type
> = Effect.succeed(counterparty);
/** Every read and command Party Registry received, by endpoint. */
const counterpartyReads: CounterpartyReadRequest[] = [];
const partyReads: PartyDetailRequest[] = [];
const customerListReads: CustomerListRequest[] = [];
const updates: (typeof UpdatePartyPayloadSchema.Encoded)[] = [];
/** Completes when Party Registry answered an update, or received a counterparty read. */
let updateAnswered = Deferred.makeUnsafe<true>();
let counterpartyReadArrived = Deferred.makeUnsafe<true>();

const OwnerCommand = HttpApi.make('PartyRegistryCommandsApi')
  .add(HttpApiGroup.make('partyCommands').add(partyRegistryCommandsApi.groups.partyCommands.endpoints.updateParty))
  .prefix('/party-registry-api');
const OwnerCounterparty = CounterpartyReadApi.prefix('/party-registry-api');
const OwnerIdentity = PartyDetailApi.prefix('/party-registry-api');
const OwnerContacts = PartyContactPointsApi.prefix('/party-registry-api');
const OwnerIdentifiers = PartyOfficialIdentifierHistoryApi.prefix('/party-registry-api');
const OwnerCustomers = CustomerListApi.prefix('/party-registry-api');
const network = browserNetwork(
  shellGatewayIssuer({ 'party-registry': '/party-registry-api' }).application,
  serveApi(
    OwnerCommand,
    HttpApiBuilder.group(OwnerCommand, 'partyCommands', (group) =>
      group.handle('updateParty', ({ payload }) =>
        Effect.sync(() => {
          updates.push(payload);
          return updated;
        }).pipe(Effect.tap(() => Deferred.succeed(updateAnswered, true))),
      ),
    ).pipe(Layer.provide(partyCommandSchemaErrorLive)),
  ),
  serveApi(
    OwnerCounterparty,
    HttpApiBuilder.group(OwnerCounterparty, 'counterpartyRead', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.suspend(() => {
          counterpartyReads.push(payload);
          return Deferred.succeed(counterpartyReadArrived, true).pipe(Effect.andThen(counterpartyAnswer));
        }),
      ),
    ),
  ),
  serveApi(
    OwnerIdentity,
    HttpApiBuilder.group(OwnerIdentity, 'partyDetail', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          partyReads.push(payload);
          return identity;
        }),
      ),
    ),
  ),
  serveApi(
    OwnerContacts,
    HttpApiBuilder.group(OwnerContacts, 'partyContactPoints', (group) =>
      group.handle('execute', () => Effect.succeed({ items: [] })),
    ),
  ),
  serveApi(
    OwnerIdentifiers,
    HttpApiBuilder.group(OwnerIdentifiers, 'partyOfficialIdentifierHistory', (group) =>
      group.handle('execute', () => Effect.succeed({ items: [] })),
    ),
  ),
  serveApi(
    OwnerCustomers,
    HttpApiBuilder.group(OwnerCustomers, 'customerList', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          customerListReads.push(payload);
          return { items: [] };
        }),
      ),
    ),
  ),
);

/** Mounts `element` on the customer's route under the module's real i18n and router. */
const mount = (element: ReactElement) =>
  Effect.gen(function* mountCustomer() {
    yield* pinTestDocument;
    return yield* mountInRoute(element, {
      path: 'prodej/zakaznici/$id',
      resources: partyRegistryI18nResources,
      url: `/cs/prodej/zakaznici/${counterpartyId}`,
    });
  });

const noop = (): void => {
  // Rendering tests assert the body; the callbacks deliberately do nothing.
};

const related = () => {
  const link = document.querySelector<HTMLAnchorElement>(`a[href*="counterpartyId=${counterpartyId}#tenant"]`);
  if (link === null) {
    throw new Error('Missing customer document link');
  }
  return link;
};
const recordName = () => document.querySelector<HTMLInputElement>('#customer-rename');
const expectDetailBody = () => {
  expect(recordName()?.value).toBe(customer.displayName);
  expect(related().pathname).toBe('/cs/najmy');
  expect(document.querySelector('h3 + p + h3')).toBeNull();
  expectHumanReadable();
};

const saveBar = () => {
  const bar = document.querySelector<HTMLElement>('[data-save-state]');
  if (bar === null) {
    throw new Error('Missing save bar');
  }
  return bar;
};
const saveButton = () => within(saveBar()).getByRole<HTMLButtonElement>('button');
const fieldById = <T extends HTMLElement>(id: string) => {
  const element = document.querySelector<T>(`[id="${id}"]`);
  if (element === null) {
    throw new Error(`missing field ${id}`);
  }
  return element;
};
const archiveButton = () => {
  const action = document.querySelector<HTMLButtonElement>('p + button');
  if (action === null) {
    throw new Error('Missing lifecycle action');
  }
  return action;
};
const saveButtons = () => document.querySelectorAll('[data-save-state] > button');

/** Preloads the record and opens the full page on it. */
const openPage = Effect.gen(function* open() {
  yield* customerDetailPageData.preload(pageInput);
  const mounted = yield* mount(<CustomerDetailPage context={context} routeParams={routeParams} />);
  yield* waitUntil(() => recordName() !== null);
  return mounted;
});

beforeEach(() => {
  customerDetailPageData.invalidate();
  counterpartyAnswer = Effect.succeed(counterparty);
  counterpartyReads.length = 0;
  partyReads.length = 0;
  customerListReads.length = 0;
  updates.length = 0;
  updateAnswered = Deferred.makeUnsafe<true>();
  counterpartyReadArrived = Deferred.makeUnsafe<true>();
});

afterEach(unmountAll);

/** True when `second` comes after `first` in document order. */
const follows = (first: Element, second: Element): boolean => {
  const order = [...document.querySelectorAll('*')];
  return order.indexOf(first) < order.indexOf(second);
};

/** What the Shell frame reads to name the tab: the record title a page gives (shell-frame.tsx). */
const FrameRecordTitle = ({
  children,
  onTitle,
}: {
  readonly children: ReactNode;
  readonly onTitle: (title: string | undefined) => void;
}) => {
  const title = useDocumentTitle();
  useEffect(() => onTitle(title ?? undefined), [title, onTitle]);
  return children;
};

it.layer(network, { excludeTestServices: true })('customer detail page', (suite) => {
  suite.effect('renders the same complete detail body in the side panel and on the page', () =>
    Effect.gen(function* sameBody() {
      yield* mount(
        <CustomerDetailDialog
          customer={customer}
          onOpenChange={noop}
          onRenamed={noop}
          onRetry={noop}
          snapshot={record}
        />,
      );
      expectDetailBody();
      unmountAll();

      yield* mount(<CustomerDetailPageRecordView onChanged={noop} onRetry={noop} record={record} stale={false} />);
      expectDetailBody();
    }),
  );

  suite.effect('keeps the side panel save bar the last control of its footer', () =>
    Effect.gen(function* panelFooter() {
      yield* mount(
        <CustomerDetailDialog
          customer={customer}
          onOpenChange={noop}
          onRenamed={noop}
          onRetry={noop}
          snapshot={record}
        />,
      );
      yield* networkIdle;
      expect(saveButtons()).toHaveLength(1);
      const bar = saveButton().closest('[data-save-state]');
      expect(bar?.parentElement?.lastElementChild).toBe(bar);
    }),
  );

  suite.effect('lists an ended identifier in the same dated history section on the page and in the panel', () =>
    Effect.gen(function* endedIdentifierHistory() {
      expect(customerHistoryRows([], [endedIdentifier])).toMatchObject([
        {
          id: endedIdentifier.officialIdentifierRef.resourceId,
          label: endedIdentifier.normalizedValue,
          state: 'ENDED',
        },
      ]);
      const endedRecord: CustomerDetailPageRecord = {
        ...record,
        identifiers: { status: 'ready', value: { items: [endedIdentifier] } },
      };
      yield* mount(
        <CustomerDetailDialog
          customer={customer}
          onOpenChange={noop}
          onRenamed={noop}
          onRetry={noop}
          snapshot={endedRecord}
        />,
      );
      expect(document.querySelector('h3 + p + h3')).not.toBeNull();
      unmountAll();

      yield* mount(<CustomerDetailPageRecordView onChanged={noop} onRetry={noop} record={endedRecord} stale={false} />);
      expect(document.querySelector('h3 + p + h3')).not.toBeNull();
    }),
  );

  suite.effect('asks for the authenticated scope instead of offering a read that cannot start', () =>
    Effect.gen(function* withoutScope() {
      yield* mount(<CustomerDetailPage routeParams={routeParams} />);
      yield* networkIdle;
      expect(recordName()).toBeNull();
      expect(screen.getAllByRole('button')).toHaveLength(1);
      // Without a scope the page has no read input at all: nothing reached Party Registry.
      expect(counterpartyReads).toEqual([]);
    }),
  );

  suite.effect('loads a customer outside the first 500 rows by the exact Counterparty id', () =>
    Effect.gen(function* exactCounterparty() {
      yield* pinTestDocument;
      const loaded = yield* loadCustomerDetailPageRecord(pageInput);
      // The load has settled, so every request it made has been answered.
      expect(customerListReads).toEqual([]);
      expect(counterpartyReads).toEqual([{ counterpartyRef }]);
      expect(loaded.counterparty.counterpartyRef).toEqual(counterpartyRef);
      expect(loaded.counterparty.legalEntityRef).toEqual(legalEntityRef);
      expect(loaded.identity).toEqual(record.identity);
    }),
  );

  suite.effect('refuses a foreign-company Counterparty and a Party id instead of reusing any record', () =>
    Effect.gen(function* foreignRecord() {
      yield* pinTestDocument;
      counterpartyAnswer = Effect.succeed({
        ...counterparty,
        legalEntityRef: { ...legalEntityRef, resourceId: otherLegalEntityId },
      });
      const foreign = yield* Effect.flip(loadCustomerDetailPageRecord(pageInput));
      expect(Predicate.isTagged(foreign, 'CustomerDetailPageFailure')).toBe(true);
      expect(foreign).toHaveProperty('reason', 'not-found');

      const notFound = yield* Schema.decodeEffect(CounterpartyReadNotFoundProblemSchema)({
        _tag: 'CounterpartyReadNotFoundProblem',
        detail: 'Missing',
        status: 404,
        title: 'Not found',
        type: 'urn:test:not-found',
      });
      counterpartyAnswer = Effect.fail(notFound);
      const partyInput = Option.getOrThrow(customerDetailPageInput(context, { id: partyId }));
      const partyIdResult = yield* Effect.flip(loadCustomerDetailPageRecord(partyInput));
      expect(partyIdResult).toHaveProperty('reason', 'not-found');
      // Both loads have settled: neither read the Party behind a refused Counterparty.
      expect(partyReads).toEqual([]);
    }),
  );

  suite.effect('refuses a record whose Counterparty role is no longer a current CUSTOMER role', () =>
    Effect.gen(function* endedRole() {
      yield* pinTestDocument;
      const encoded = yield* Schema.encodeEffect(CounterpartyReadResponseSchema)(counterparty);
      counterpartyAnswer = Effect.succeed(
        yield* Schema.decodeEffect(CounterpartyReadResponseSchema)({
          ...encoded,
          currentRoles: [{ ...customerRole, state: 'ENDED' as const, validTo: instant }],
        }),
      );
      const ended = yield* Effect.flip(loadCustomerDetailPageRecord(pageInput));
      expect(Predicate.isTagged(ended, 'CustomerDetailPageFailure')).toBe(true);
      expect(ended).toHaveProperty('reason', 'not-found');
    }),
  );

  suite.effect('a forbidden refresh removes every rendered field and action', () =>
    Effect.gen(function* forbiddenRefresh() {
      yield* openPage;
      expect(archiveButton().disabled).toBe(false);
      counterpartyAnswer = Effect.fail(
        yield* Schema.decodeEffect(CounterpartyReadForbiddenProblemSchema)({
          _tag: 'CounterpartyReadForbiddenProblem',
          detail: 'Denied',
          status: 403,
          title: 'Forbidden',
          type: 'urn:test:denied',
        }),
      );
      yield* customerDetailPageData.refresh(pageInput);
      yield* waitUntil(() => recordName() === null);
      expect(customerDetailPageStatus(Option.some(pageInput), customerDetailPageData.snapshot(pageInput))).toBe(
        'forbidden',
      );
      expect(recordName()).toBeNull();
      expect(document.querySelector('[data-save-state]')).toBeNull();
      expect(document.querySelector(`a[href*="${counterpartyId}"]`)).toBeNull();
    }),
  );

  suite.effect('a scope switch never shows the previous scope record before effects run', () =>
    Effect.gen(function* scopeSwitch() {
      const { rerender } = yield* openPage;
      counterpartyAnswer = Effect.never;
      yield* rerender(
        <CustomerDetailPage context={{ ...context, legalEntityId: otherLegalEntityId }} routeParams={routeParams} />,
      );
      expect(recordName()).toBeNull();
      expect(document.querySelector(`a[href*="${counterpartyId}"]`)).toBeNull();
    }),
  );

  suite.effect('keeps the same-scope record read-only and offers a reload after a transient failure', () =>
    Effect.gen(function* staleSameScope() {
      yield* openPage;
      counterpartyAnswer = Effect.fail(
        yield* Schema.decodeEffect(CounterpartyReadInternalProblemSchema)({
          _tag: 'CounterpartyReadInternalProblem',
          detail: 'Read failed',
          status: 500,
          title: 'Internal',
          type: 'urn:test:internal',
        }),
      );
      yield* customerDetailPageData.refresh(pageInput);
      yield* waitUntil(() => archiveButton().disabled);
      expect(customerDetailPageStatus(Option.some(pageInput), customerDetailPageData.snapshot(pageInput))).toBe(
        'unavailable',
      );
      expect(recordName()?.value).toBe(customer.displayName);
      expect(related().pathname).toBe('/cs/najmy');
      // A failed reload is the one case the user must act on: actions wait for a current record.
      expect(archiveButton().disabled).toBe(true);
    }),
  );

  suite.effect('the full page renders one Save button that sends the edited draft once', () =>
    Effect.gen(function* pageSave() {
      yield* openPage;
      expect(saveButtons()).toHaveLength(1);
      expect(saveButton().disabled).toBe(true);
      // The save bar sits directly under the editable fields, above the related records.
      expect(follows(fieldById('customer-rename'), saveButton())).toBe(true);
      expect(follows(saveButton(), related())).toBe(true);
      yield* acted(() => {
        fireEvent.change(fieldById<HTMLInputElement>('customer-evidence'), { target: { value: 'document:42' } });
        fireEvent.change(fieldById<HTMLInputElement>('customer-reason'), { target: { value: 'Reviewed document' } });
        fireEvent.change(fieldById<HTMLInputElement>('customer-rename'), { target: { value: 'Eva Černá' } });
      });
      expect(saveButtons()).toHaveLength(1);
      expect(saveButton().disabled).toBe(false);
      // Earlier cases leave Counterparty reads their handler never answers open on the shared network.
      const held = yield* networkSteady;
      expect(updates).toEqual([]);
      // Closing the tab with the unsaved draft asks the browser's own question.
      const unload = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(unload);
      expect(unload.defaultPrevented).toBe(true);
      yield* acted(() => {
        fireEvent.click(saveButton());
      });
      // Party Registry answered the one update; the page has taken the answer in before anything else could go out.
      yield* Deferred.await(updateAnswered);
      yield* networkQuietExcept(held);
      expect(updates).toHaveLength(1);
    }),
  );

  suite.effect('a background reload of the same record changes nothing on the full page', () =>
    Effect.gen(function* backgroundReload() {
      yield* openPage;
      yield* acted(() => {
        fireEvent.change(fieldById<HTMLInputElement>('customer-evidence'), { target: { value: 'document:42' } });
        fireEvent.change(fieldById<HTMLInputElement>('customer-reason'), { target: { value: 'Reviewed document' } });
      });
      expect(archiveButton().disabled).toBe(false);
      // A live change: the strict store reloads the same record and reads as pending until it answers.
      counterpartyAnswer = Effect.never;
      counterpartyReadArrived = Deferred.makeUnsafe<true>();
      yield* acted(() => {
        window.dispatchEvent(new Event(moduleChangeEvent));
      });
      yield* waitUntil(() => customerDetailPageData.snapshot(pageInput).state === 'pending');
      yield* Deferred.await(counterpartyReadArrived);
      yield* settle;
      expect(recordName()?.value).toBe(customer.displayName);
      expect(archiveButton().disabled).toBe(false);
      expect(fieldById<HTMLInputElement>('customer-reason').value).toBe('Reviewed document');
      expect(saveButtons()).toHaveLength(1);
    }),
  );

  suite.effect('the full page names the browser tab after the customer through the Shell frame', () =>
    Effect.gen(function* tabTitle() {
      yield* customerDetailPageData.preload(pageInput);
      let title: string | undefined;
      yield* mount(
        <FrameRecordTitle
          onTitle={(next) => {
            title = next;
          }}
        >
          <CustomerDetailPage context={context} routeParams={routeParams} />
        </FrameRecordTitle>,
      );
      yield* waitUntil(() => recordName() !== null);
      yield* waitUntil(() => title === customer.displayName);
    }),
  );

  it('declares the customer page at its clean localized counterparty route', () => {
    expect(routeMeta.canonicalPath).toBe('/prodej/zakaznici/:id');
    expect(routeMeta.localisedPaths).toEqual({ cs: '/prodej/zakaznici/:id', en: '/prodej/zakaznici/:id' });
    expect(routeMeta.entrypoint.entrypointKey).toBe('party.registry.page.customer-detail');
    expect(routeMeta.public).toBe(false);
  });

  suite.effect('shows each page-level permission and availability state without inventing a record', () =>
    Effect.gen(function* notices() {
      for (const status of ['forbidden', 'loading', 'not-found', 'unavailable'] as const) {
        yield* mount(<CustomerDetailPageNotice onBack={noop} onRetry={noop} status={status} />);
        expect(recordName()).toBeNull();
        expect(screen.getAllByRole('button')).toHaveLength(status === 'unavailable' ? 2 : 1);
        unmountAll();
      }
    }),
  );

  suite.effect('renders the page read-only when the Party identity section is refused', () =>
    Effect.gen(function* refusedIdentity() {
      yield* mount(
        <CustomerDetailPageRecordView
          onChanged={noop}
          onRetry={noop}
          record={{ ...record, identity: { status: 'forbidden' } }}
          stale={false}
        />,
      );
      expect(recordName()).toBeNull();
      expect(saveButton().disabled).toBe(true);
      expect(document.querySelector('#customer-reason')).toBeNull();
    }),
  );
});
