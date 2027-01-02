import { executeCustomerImpersonationSessions } from '@app/commerce-customer-context/api/customer-impersonation-sessions/client';
import type { CustomerImpersonationSessionsResponse } from '@app/commerce-customer-context/api/customer-impersonation-sessions';
import { DetailList, SidePanel, formatDateTime } from '@app/admin-ui';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { DateTime, Effect, Random, Schema } from 'effect';
import { useEffect, useState } from 'react';

import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';

const key = 'party-registry.pages.customers.impersonationHistory';
type Session = CustomerImpersonationSessionsResponse['sessions'][number];
type HistoryState =
  | { readonly kind: 'forbidden' | 'loading' | 'unavailable' }
  | { readonly kind: 'ready'; readonly sessions: readonly Session[] };

const isRefused = Schema.is(Schema.Struct({ status: Schema.Literal(403) }));
const at = (moment: DateTime.Utc) => moment.pipe(DateTime.formatIso, formatDateTime);

const SessionEntry = ({ session }: { readonly session: Session }) => {
  const { t } = useModernI18n();
  return (
    <li className="flex flex-col gap-100 border-b pb-200">
      <div className="flex flex-wrap items-center gap-100">
        <strong>{t(`${key}.who`, { customer: session.customerName, staff: session.staffName })}</strong>
        <Badge severity={session.state === 'ACTIVE' ? 'warning' : 'neutral'} size="sm">
          {t(`${key}.states.${session.state}`)}
        </Badge>
        {session.testOrders && (
          <Badge appearance="outline" severity="neutral" size="sm">
            {t(`${key}.testOrders`)}
          </Badge>
        )}
      </div>
      <DetailList
        items={[
          { label: t(`${key}.reason`), value: session.reason },
          { label: t(`${key}.startedAt`), value: at(session.startedAt) },
          ...(session.endedAt === undefined ? [] : [{ label: t(`${key}.endedAt`), value: at(session.endedAt) }]),
          {
            label: t(`${key}.writes`),
            value:
              session.writes.length === 0 ? (
                t(`${key}.noWrites`)
              ) : (
                <ul className="flex flex-col gap-50">
                  {session.writes.map(({ occurredAt, operation }) => (
                    <li key={`${DateTime.formatIso(occurredAt)}:${operation}`}>
                      {at(occurredAt)} ·{' '}
                      {t(`${key}.operations.${operation.replaceAll('.', '_')}`, { defaultValue: operation })}
                    </li>
                  ))}
                </ul>
              ),
          },
        ]}
      />
    </li>
  );
};

/** Mounted with the open panel, so every opening reads the current sessions. */
const Sessions = () => {
  const { t } = useModernI18n();
  const [state, setState] = useState<HistoryState>({ kind: 'loading' });
  useEffect(() => {
    const fiber = browserRuntime.runFork(
      Random.nextInt.pipe(
        Effect.flatMap((id) => executeCustomerImpersonationSessions({}, `party-registry:impersonation-history:${id}`)),
        Effect.match({
          onFailure: (error): HistoryState => ({ kind: isRefused(error) ? 'forbidden' : 'unavailable' }),
          onSuccess: ({ sessions }): HistoryState => ({ kind: 'ready', sessions }),
        }),
        Effect.map(setState),
      ),
    );
    return () => {
      fiber.interruptUnsafe();
    };
  }, []);
  if (state.kind !== 'ready') {
    return (
      <StatusText status={state.kind === 'unavailable' ? 'error' : 'default'}>{t(`${key}.${state.kind}`)}</StatusText>
    );
  }
  return state.sessions.length === 0 ? (
    <p>{t(`${key}.empty`)}</p>
  ) : (
    <ul className="flex flex-col gap-200">
      {state.sessions.map((session) => (
        <SessionEntry key={session.impersonationId} session={session} />
      ))}
    </ul>
  );
};

/** The tenant owner's audit of staff acting as customers: who, as whom, why, when and what was changed. */
export const CustomerImpersonationHistory = () => {
  const { t } = useModernI18n();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button appearance="outline" onClick={() => setOpen(true)} severity="secondary" size="sm">
        {t(`${key}.open`)}
      </Button>
      {open && (
        <SidePanel
          description={t(`${key}.description`)}
          onOpenChange={setOpen}
          open
          resizeLabel={t(`${key}.resize`)}
          size="lg"
          title={t(`${key}.title`)}
        >
          <div className="py-200">
            <Sessions />
          </div>
        </SidePanel>
      )}
    </>
  );
};
