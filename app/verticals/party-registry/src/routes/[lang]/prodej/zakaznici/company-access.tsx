import { executeCounterpartyCommerceAccessList } from '@app/commerce-customer-context/api/counterparty-commerce-access-list/client';
import { executeCreateCounterpartyAccessInvitation } from '@app/commerce-customer-context/api/create-counterparty-access-invitation-action/client';
import { executeCreateCounterpartyPurchasingProfile } from '@app/commerce-customer-context/api/create-counterparty-purchasing-profile-action/client';
import { executeRevokeCounterpartyCommerceAccess } from '@app/commerce-customer-context/api/revoke-counterparty-commerce-access-action/client';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { DateTime, Effect, Random, Schema } from 'effect';
import { useState } from 'react';
import type { CustomerListItem } from '../../../../api/customers-client.ts';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import type { CustomerContactRow } from './customers-model.ts';

type Company = CustomerListItem['counterpartyRef'];
type Grant = Effect.Success<ReturnType<typeof executeCounterpartyCommerceAccessList>>['grants'][number];
const profileRead = 'counterparty.profile.read';
const scope = { kind: 'counterparty' } as const;
const correlation = Effect.all([Random.nextInt, Random.nextInt], { concurrency: 1 }).pipe(
  Effect.map(([a, b]) => `party-registry:b2b:${a}:${b}`),
);
const reason = 'Správa firemního účtu B2B';
const invite = Effect.fn('CompanyAccess.invite')(function* invite(counterpartyRef: Company, deliveryReference: string) {
  const now = yield* DateTime.now;
  const id = yield* correlation;
  const profile = yield* executeCreateCounterpartyPurchasingProfile(
    {
      effectiveAt: DateTime.formatIso(now),
      subject: { counterpartyRef, kind: 'COUNTERPARTY' },
      trigger: 'AUTHORIZED_ONBOARDING',
    },
    id,
    { idempotencyKey: `${id}:profile` },
  );
  if (!('state' in profile) || profile.state !== 'ACTIVE') {
    return 'inactive' as const;
  }
  const result = yield* executeCreateCounterpartyAccessInvitation(
    {
      counterpartyRef,
      deliveryMethod: 'VERIFIED_CONTACT_POINT',
      deliveryReference,
      expiresAt: now.pipe(DateTime.add({ days: 7 }), DateTime.formatIso),
      intendedPermissions: [
        profileRead,
        'counterparty.purchase.prepare',
        'counterparty.purchase.submit',
        'counterparty.history.read_own',
        'counterparty.access.read',
      ],
      reason,
      scope,
    },
    id,
    { idempotencyKey: `${id}:invite` },
  );
  return result.outcome === 'CREATED' ? ('created' as const) : ('pending' as const);
});
const revoke = Effect.fn('CompanyAccess.revoke')(function* revoke(grants: readonly Grant[]) {
  const id = yield* correlation;
  // Shut the catalogue gate first. A later refusal must not keep a partially revoked buyer shopping.
  const ordered = grants.toSorted(
    (a, b) => Number(b.permission === profileRead) - Number(a.permission === profileRead),
  );
  const results = yield* Effect.forEach(
    ordered,
    ({ counterpartyRef, grantRef, permission, recipient }) =>
      executeRevokeCounterpartyCommerceAccess({ counterpartyRef, grantRef, permission, reason, recipient, scope }, id, {
        idempotencyKey: `${id}:${grantRef.resourceId}`,
      }),
    { concurrency: 1 },
  );
  return results.every(({ outcome }) => outcome === 'REVOKED' || outcome === 'ALREADY_REVOKED')
    ? ('revoked' as const)
    : ('failed' as const);
});

const manage = Effect.fn('CompanyAccess.manage')(function* manageAccess(
  counterpartyRef: Company,
  change?: ReturnType<typeof invite> | ReturnType<typeof revoke>,
) {
  const message = change === undefined ? '' : yield* change;
  const { grants } = yield* executeCounterpartyCommerceAccessList({ counterpartyRef, scope }, yield* correlation);
  const active = new Map<string, Grant[]>();
  for (const grant of grants) {
    if (grant.state === 'ACTIVE' && grant.scope.kind === 'counterparty') {
      const id = grant.recipient.principalId;
      active.set(id, [...(active.get(id) ?? []), grant]);
    }
  }
  // This panel manages buyers, not the trusted operator and shop administrators who provisioned the company.
  for (const [id, permissions] of active) {
    if (permissions.some(({ permission }) => permission === 'counterparty.access.manage')) {
      active.delete(id);
    }
  }
  return { active, message };
});
export const CompanyAccess = ({
  contacts,
  counterpartyRef,
  disabled,
}: {
  readonly contacts: readonly CustomerContactRow[];
  readonly counterpartyRef: Company;
  readonly disabled: boolean;
}) => {
  const { t } = useModernI18n();
  const key = 'party-registry.pages.customers.companyAccess';
  const [users, setUsers] = useState<Map<string, Grant[]> | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const run = (change?: ReturnType<typeof invite> | ReturnType<typeof revoke>) => {
    setBusy(true);
    setNotice('');
    browserRuntime.runFork(
      manage(counterpartyRef, change).pipe(
        Effect.match({
          onFailure: (error) => {
            setUsers(null);
            setNotice(
              change === undefined || Schema.is(Schema.Struct({ status: Schema.Literal(403) }))(error)
                ? 'unavailable'
                : 'failed',
            );
            setBusy(false);
          },
          onSuccess: ({ active, message }) => {
            setUsers(active);
            setNotice(message);
            setBusy(false);
          },
        }),
      ),
    );
  };
  const emails = contacts.flatMap(({ existing }) =>
    existing?.value.type === 'EMAIL'
      ? [
          {
            email: existing.value.displayValue,
            reference: `${existing.contactPointRef.resourceId}:${existing.revision}`,
          },
        ]
      : [],
  );
  const blocked = disabled || busy;
  return (
    <section className="flex flex-col gap-150">
      <h3 className="font-semibold">{t(`${key}.title`)}</h3>
      <Button disabled={blocked} onClick={() => run()} severity="secondary" type="button">
        {t(`${key}.load`)}
      </Button>
      {notice !== '' && (
        <StatusText status={['unavailable', 'failed', 'inactive'].includes(notice) ? 'error' : 'success'}>
          {t(`${key}.${notice}`)}
        </StatusText>
      )}
      {users !== null && (
        <>
          {users.size === 0 && <p>{t(`${key}.empty`)}</p>}
          {[...users].map(([id, grants]) => (
            <div className="flex flex-wrap items-center gap-150" key={id}>
              <span>{id}</span>
              <Button disabled={blocked} onClick={() => run(revoke(grants))} severity="secondary" type="button">
                {t(`${key}.revoke`)}
              </Button>
            </div>
          ))}
          {emails.length === 0 && <p>{t(`${key}.noEmail`)}</p>}
          {emails.map(({ email, reference }) => (
            <Button
              disabled={blocked}
              key={reference}
              onClick={() => run(invite(counterpartyRef, reference))}
              severity="primary"
              type="button"
            >
              {t(`${key}.invite`, { email })}
            </Button>
          ))}
        </>
      )}
    </section>
  );
};
