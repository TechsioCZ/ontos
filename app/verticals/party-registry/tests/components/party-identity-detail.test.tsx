import { useEffect } from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'effect-rstest';
import type { ReactElement } from 'react';
import { DateTime, Deferred, Effect, Option, Schema } from 'effect';

import { PartyDetailResponseSchema } from '../../shared/apis/party-detail.ts';
import type { PartyRef } from '../../shared/resources/party.ts';
import type {
  PartyIdentityReadyInput,
  PartyIdentityReaders,
  PartyIdentityReadView,
  PartyIdentityView,
  PartyContactView,
  PartyIdentifierView,
} from '../../src/routes/[lang]/prodej/strany/[partyId]/party-identity-data.ts';
import { usePartyIdentityRead } from '../../src/routes/[lang]/prodej/strany/[partyId]/party-identity-read.ts';
import { PartyIdentityPageView } from '../../src/routes/[lang]/prodej/strany/[partyId]/party-identity-view.tsx';
import { partyIdentityI18nResources } from '../../src/routes/[lang]/prodej/strany/[partyId]/party-identity-i18n.ts';
import { routeMeta } from '../../src/routes/[lang]/prodej/strany/[partyId]/route.meta.ts';
import { unmountAll } from '@app/admin-ui/testing/module-ui';
import { mountInRoute } from '../support/module-ui.ts';
import { expectHumanReadable } from '../support/visible-text.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const partyId = '40000000-0000-4000-8000-000000000001';
const otherPartyId = '40000000-0000-4000-8000-000000000002';
const instant = '2026-10-15T10:00:00.000Z';
const partyRef = {
  moduleId: 'party.registry',
  resourceId: partyId,
  resourceType: 'party.registry.party',
  tenantId,
} as const;
const otherPartyRef = { ...partyRef, resourceId: otherPartyId } as const;
const context = {
  displayName: 'Staff',
  legalEntityId: '70000000-0000-4000-8000-000000000001',
  principalId: '80000000-0000-4000-8000-000000000001',
  tenantId,
} as const;
const readyInput: PartyIdentityReadyInput = { context, partyId, partyRef, status: 'ready' };
const otherInput: PartyIdentityReadyInput = {
  context,
  partyId: otherPartyId,
  partyRef: otherPartyRef,
  status: 'ready',
};

const identityView: PartyIdentityView = {
  aliasResolved: false,
  archived: false,
  createdAt: DateTime.makeUnsafe(instant),
  displayName: 'Eva Bílá',
  facts: [
    {
      factKind: 'FIRST_NAME',
      recordedAt: DateTime.makeUnsafe(instant),
      validFrom: DateTime.makeUnsafe(instant),
      value: 'Eva Bílá',
    },
  ],
  partyType: 'PERSON',
  revision: 7,
  updatedAt: DateTime.makeUnsafe(instant),
};
const identifier: PartyIdentifierView = {
  current: true,
  identifierType: 'ICO',
  recordedAt: DateTime.makeUnsafe(instant),
  state: 'ACTIVE',
  validFrom: DateTime.makeUnsafe(instant),
  validTo: Option.none(),
  value: '12345678',
};
const contact: PartyContactView = {
  contactType: 'EMAIL',
  displayValue: 'eva@example.cz',
  preferred: true,
  purposes: [],
};

const readyRead: PartyIdentityReadView = {
  contacts: { status: 'ready', value: [contact] },
  identifiers: { status: 'ready', value: [identifier] },
  identity: { status: 'ready', value: identityView },
  status: 'identity',
};

const identityResponse = (ref: PartyRef, displayName: string) =>
  Schema.decodeSync(PartyDetailResponseSchema)({
    currentFactAssertions: [],
    party: {
      archivedAt: null,
      createdAt: instant,
      displayName,
      partyRef: ref,
      partyType: 'PERSON',
      revision: ref.resourceId === partyId ? 7 : 8,
      updatedAt: instant,
    },
    resolution: {
      aliasChain: [],
      canonicalPartyRef: ref,
      kind: 'DIRECT',
      requestedPartyRef: ref,
    },
  });

const noop = (): void => {
  // The pure view tests assert rendering; the callbacks deliberately do nothing.
};

const ViewWithRead = ({
  input,
  onRead,
  readers,
}: {
  readonly input: PartyIdentityReadyInput;
  readonly onRead?: (view: PartyIdentityReadView) => void;
  readonly readers: PartyIdentityReaders;
}) => {
  const read = usePartyIdentityRead(input, readers);
  useEffect(() => {
    onRead?.(read.view);
  }, [onRead, read.view]);
  const handleReload = read.retry;
  return <PartyIdentityPageView input={input} onBack={noop} onReload={handleReload} read={read.view} />;
};

/** Mounts `element` on the Party identity route of a real router, under the module's real Czech copy. */
const mount = (element: ReactElement) =>
  mountInRoute(element, {
    path: 'prodej/strany/$partyId',
    resources: partyIdentityI18nResources,
    url: `/cs/prodej/strany/${partyId}`,
  });

afterEach(unmountAll);

it.live('renders the exact Party identity, identifiers and contacts without technical identifiers', () =>
  Effect.gen(function* rendersTheExactParty() {
    yield* mount(<PartyIdentityPageView input={readyInput} onBack={noop} onReload={noop} read={readyRead} />);

    expect(document.querySelectorAll('dl dd')).toHaveLength(6);
    expect(screen.getAllByRole('listitem')).toHaveLength(3);

    expectHumanReadable();
  }),
);

it.live('shows a contact refusal without hiding a ready identity or identifiers', () =>
  Effect.gen(function* showsAContactRefusal() {
    yield* mount(
      <PartyIdentityPageView
        input={readyInput}
        onBack={noop}
        onReload={noop}
        read={{ ...readyRead, contacts: { status: 'forbidden' } }}
      />,
    );

    expect(document.querySelector('[aria-live=polite]')).not.toBeNull();
    expect(document.querySelectorAll('dl dd')).toHaveLength(6);
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  }),
);

it.live('shows a Party permission denial without a record, revision or section actions', () =>
  Effect.gen(function* showsAPartyPermission() {
    yield* mount(
      <PartyIdentityPageView
        input={readyInput}
        onBack={noop}
        onReload={noop}
        read={{ identity: { status: 'forbidden' }, status: 'identity' }}
      />,
    );

    expect(document.querySelector('[aria-live=polite]')).not.toBeNull();
    expect(document.querySelector('dl')).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(2);
  }),
);

it.live('shows missing and unavailable identities honestly with retry only for unavailable', () =>
  Effect.gen(function* showsMissingAndUnavailable() {
    yield* mount(
      <PartyIdentityPageView
        input={readyInput}
        onBack={noop}
        onReload={noop}
        read={{ identity: { status: 'not-found' }, status: 'identity' }}
      />,
    );
    expect(document.querySelector('dl')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(2);
    unmountAll();

    yield* mount(
      <PartyIdentityPageView
        input={readyInput}
        onBack={noop}
        onReload={noop}
        read={{ identity: { status: 'unavailable' }, status: 'identity' }}
      />,
    );
    expect(document.querySelector('dl')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(3);
  }),
);

it.live('discards the previous identity immediately when the route id changes', () =>
  Effect.gen(function* discardPreviousIdentity() {
    const gate = Deferred.makeUnsafe<null>();
    const requested: PartyRef[] = [];
    const views: PartyIdentityReadView[] = [];
    const observe = (view: PartyIdentityReadView) => {
      views.push(view);
    };
    let mode: 'ready' | 'pending' = 'ready';
    const readers: PartyIdentityReaders = {
      contacts: () => Effect.succeed({ status: 'ready', value: { items: [] } }),
      identifiers: () => Effect.succeed({ status: 'ready', value: { items: [] } }),
      identity: (ref) => {
        requested.push(ref);
        return mode === 'ready'
          ? Effect.succeed({
              status: 'ready',
              value: identityResponse(ref, ref.resourceId === partyId ? 'Eva Bílá' : 'Petr Novák'),
            })
          : Deferred.await(gate).pipe(
              Effect.as({
                status: 'ready' as const,
                value: identityResponse(otherPartyRef, 'Petr Novák'),
              }),
            );
      },
    };
    const { rerender } = yield* mount(<ViewWithRead input={readyInput} onRead={observe} readers={readers} />);
    yield* Effect.promise(() => waitFor(() => expect(document.querySelectorAll('dl dd')).toHaveLength(6)));
    expect(requested).toEqual([partyRef]);
    expect(views.at(-1)).toMatchObject({ identity: { status: 'ready', value: { revision: 7 } } });

    mode = 'pending';
    yield* rerender(<ViewWithRead input={otherInput} onRead={observe} readers={readers} />);
    expect(document.querySelector('dl')).toBeNull();
    expect(document.querySelector('[aria-live=polite]')).toBeNull();

    act(() => {
      Deferred.doneUnsafe(gate, Effect.succeed(null));
    });
    yield* Effect.promise(() => waitFor(() => expect(document.querySelectorAll('dl dd')).toHaveLength(6)));
    expect(requested).toEqual([partyRef, otherPartyRef]);
    expect(views.at(-1)).toMatchObject({ identity: { status: 'ready', value: { revision: 8 } } });
  }),
);

it.live('does not keep ready details when a reload is refused', () =>
  Effect.gen(function* refuseReload() {
    const gate = Deferred.makeUnsafe<null>();
    let mode: 'ready' | 'refused' = 'ready';
    const readers: PartyIdentityReaders = {
      contacts: () => Effect.succeed({ status: 'ready', value: { items: [] } }),
      identifiers: () => Effect.succeed({ status: 'ready', value: { items: [] } }),
      identity: (ref) =>
        mode === 'ready'
          ? Effect.succeed({
              status: 'ready',
              value: identityResponse(ref, 'Eva Bílá'),
            })
          : Deferred.await(gate).pipe(Effect.as({ status: 'forbidden' as const })),
    };
    yield* mount(<ViewWithRead input={readyInput} readers={readers} />);
    yield* Effect.promise(() => waitFor(() => expect(document.querySelectorAll('dl dd')).toHaveLength(6)));

    mode = 'refused';
    const [reload] = screen.getAllByRole('button');
    if (reload === undefined) {
      throw new Error('Missing reload action');
    }
    fireEvent.click(reload);
    expect(document.querySelector('dl')).toBeNull();
    expect(document.querySelector('[aria-live=polite]')).toBeNull();

    act(() => {
      Deferred.doneUnsafe(gate, Effect.succeed(null));
    });
    yield* Effect.promise(() => waitFor(() => expect(document.querySelector('[aria-live=polite]')).not.toBeNull()));
    expect(document.querySelector('dl')).toBeNull();
  }),
);

it.live('never renders a customer or Counterparty route', () =>
  Effect.gen(function* neverRendersACustomer() {
    yield* mount(<PartyIdentityPageView input={readyInput} onBack={noop} onReload={noop} read={readyRead} />);

    expect(document.querySelector('a[href*="zakaznici"]')).toBeNull();
    expect(document.querySelector('a[href*=counterpartyId]')).toBeNull();

    expectHumanReadable();
  }),
);

it('declares the generated exact Party identity route contract', () => {
  expect(routeMeta.canonicalPath).toBe('/prodej/strany/:partyId');
  expect(routeMeta.localisedPaths).toEqual({
    cs: '/prodej/strany/:partyId',
    en: '/prodej/strany/:partyId',
  });
  expect(routeMeta.entrypoint.entrypointKey).toBe('party.registry.page.party-identity');
  expect(routeMeta.public).toBe(false);
});
