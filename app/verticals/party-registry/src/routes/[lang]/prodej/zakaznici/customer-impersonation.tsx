import { executeCustomerPortalAccounts } from '@app/commerce-customer-context/api/customer-portal-accounts/client';
import { executeStartCustomerImpersonation } from '@app/commerce-customer-context/api/start-customer-impersonation-action/client';
import {
  ImpersonatedCustomerPrincipalIdSchema,
  StaffImpersonationHandoffDigestSchema,
  StaffImpersonationReasonSchema,
} from '@app/commerce-customer-context/domain/customer-impersonation';
import {
  CustomerCounterpartyIdSchema,
  CustomerPartyIdSchema,
} from '@app/commerce-customer-context/api/customer-portal-accounts';
import { dialogCloseLabel } from '@app/admin-ui';
import {
  CheckboxField,
  ChoiceField,
  FormBuilder,
  FormReact,
  FormRoot,
  TextAreaField,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Dialog } from '@techsio/ui-kit/molecules/dialog';
import { Effect, Option, Random, Schema } from 'effect';
import { useState } from 'react';

import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { newHandoffCode, shopEntryUrl } from './customer-impersonation-code.ts';

const key = 'party-registry.pages.customers.impersonation';
type PortalAccounts = Effect.Success<ReturnType<typeof executeCustomerPortalAccounts>>;
type Account = PortalAccounts['accounts'][number];
type StorefrontAppId = NonNullable<PortalAccounts['storefrontAppId']>;

const correlation = Effect.all([Random.nextInt, Random.nextInt], { concurrency: 1 }).pipe(
  Effect.map(([first, second]) => `party-registry:impersonation:${first}:${second}`),
);

const startForm = FormReact.make(
  FormBuilder.empty
    .addField('account', Schema.String)
    .addField('reason', Schema.String)
    .addField('testOrders', Schema.Boolean),
  {
    fields: { account: ChoiceField, reason: TextAreaField, testOrders: CheckboxField },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);

const start = Effect.fn('CustomerImpersonation.start')(function* start(
  draft: typeof startForm.schema.Encoded,
  storefrontAppId: StorefrontAppId,
) {
  const { code, handoffDigest } = yield* newHandoffCode();
  const id = yield* correlation;
  const started = yield* executeStartCustomerImpersonation(
    {
      customerPrincipalId: ImpersonatedCustomerPrincipalIdSchema.make(draft.account),
      handoffDigest: StaffImpersonationHandoffDigestSchema.make(handoffDigest),
      reason: draft.reason.trim(),
      storefrontAppId,
      testOrders: draft.testOrders,
    },
    id,
    { idempotencyKey: id },
  );
  return 'shopOrigin' in started ? shopEntryUrl(started.shopOrigin, code) : yield* Effect.fail('not-run' as const);
});

const isRefused = Schema.is(Schema.Struct({ status: Schema.Literal(403) }));
const isReason = Schema.is(StaffImpersonationReasonSchema);
const refusalCode = Schema.decodeUnknownOption(
  Schema.Struct({
    code: Schema.Literals([
      'customer_impersonation_account_ineligible',
      'customer_impersonation_disabled',
      'customer_impersonation_shop_unavailable',
      'customer_impersonation_staff_session_required',
    ]),
  }),
);
const failureKey = (error: Effect.Error<ReturnType<typeof start>>) =>
  isRefused(error)
    ? 'forbidden'
    : Option.match(refusalCode(error), { onNone: () => 'failed', onSome: ({ code }) => code });

/** The start: for whom, why, and whether orders are only a test. Its button opens the shop in a tab of its own. */
const StartDialog = ({
  accounts,
  onClose,
  storefrontAppId,
}: {
  readonly accounts: readonly Account[];
  readonly onClose: () => void;
  readonly storefrontAppId: StorefrontAppId;
}) => {
  const { t } = useModernI18n();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const values = useAtomValue(startForm.values);
  const submit = () => {
    if (Option.isNone(values) || !isReason(values.value.reason.trim())) {
      setNotice('reasonRequired');
      return;
    }
    // Opened by the click itself: a tab opened after the answer would be a blocked pop-up.
    const tab = window.open('', '_blank');
    if (tab === null) {
      setNotice('popupBlocked');
      return;
    }
    tab.opener = null;
    setBusy(true);
    setNotice('');
    browserRuntime.runFork(
      start(values.value, storefrontAppId).pipe(
        Effect.match({
          onFailure: (error) => {
            tab.close();
            setBusy(false);
            setNotice(failureKey(error));
          },
          onSuccess: (url) => {
            tab.location.replace(url);
            onClose();
          },
        }),
      ),
    );
  };
  return (
    <Dialog
      actions={
        <div className="flex w-full flex-wrap justify-end gap-100">
          <Button appearance="outline" disabled={busy} onClick={onClose} severity="secondary" type="button">
            {t(`${key}.cancel`)}
          </Button>
          <Button isLoading={busy} loadingText={t(`${key}.opening`)} onClick={submit} severity="primary" type="button">
            {t(`${key}.open`)}
          </Button>
        </div>
      }
      closeLabel={dialogCloseLabel}
      customTrigger
      description={t(`${key}.description`)}
      onOpenChange={({ open }) => {
        if (!open && !busy) {
          onClose();
        }
      }}
      open
      size="md"
      title={t(`${key}.title`)}
    >
      <FormRoot
        className="flex flex-col gap-200"
        defaultValues={{
          account: accounts[0]?.principalId ?? '',
          reason: '',
          testOrders: true,
        }}
        form={startForm}
        translateMessage={(message) => t(message, { defaultValue: message })}
      >
        <startForm.account
          items={accounts.map(({ email, name, principalId }) => ({ label: `${name} (${email})`, value: principalId }))}
          label={t(`${key}.account`)}
        />
        <startForm.reason
          id="customer-impersonation-reason"
          label={t(`${key}.reason`)}
          maxLength={500}
          required
          rows={3}
        />
        <startForm.testOrders helpText={t(`${key}.testOrdersHelp`)} label={t(`${key}.testOrders`)} />
        {notice !== '' && (
          <StatusText showIcon status="error">
            {t(`${key}.${notice}`)}
          </StatusText>
        )}
      </FormRoot>
    </Dialog>
  );
};

/** "Přihlásit se jako zákazník" of one customer record: its shop accounts are read on the click, then the start asked. */
export const CustomerImpersonation = ({
  counterpartyId,
  disabled,
  partyId,
}: {
  readonly counterpartyId: string;
  readonly disabled: boolean;
  readonly partyId: string;
}) => {
  const { t } = useModernI18n();
  const [offer, setOffer] = useState<{
    readonly accounts: readonly Account[];
    readonly storefrontAppId: StorefrontAppId;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const open = () => {
    setBusy(true);
    setNotice('');
    browserRuntime.runFork(
      correlation.pipe(
        Effect.flatMap((id) =>
          executeCustomerPortalAccounts(
            {
              counterpartyId: CustomerCounterpartyIdSchema.make(counterpartyId),
              partyId: CustomerPartyIdSchema.make(partyId),
            },
            id,
          ),
        ),
        Effect.match({
          onFailure: (error) => {
            setBusy(false);
            setNotice(isRefused(error) ? 'forbidden' : 'unavailable');
          },
          onSuccess: ({ accounts: known, storefrontAppId }) => {
            const usable = known.filter((account) => account.usable);
            setBusy(false);
            if (usable.length === 0) {
              setNotice(known.length === 0 ? 'noAccount' : 'noUsableAccount');
              return;
            }
            if (storefrontAppId === undefined) {
              setNotice('customer_impersonation_shop_unavailable');
              return;
            }
            setOffer({ accounts: usable, storefrontAppId });
          },
        }),
      ),
    );
  };
  return (
    <section className="flex flex-col gap-150">
      <h3 className="font-semibold">{t(`${key}.section`)}</h3>
      <div>
        <Button
          appearance="outline"
          disabled={disabled || busy}
          icon="icon-[mdi--account-switch-outline]"
          onClick={open}
          severity="secondary"
          type="button"
        >
          {t(`${key}.start`)}
        </Button>
      </div>
      {notice !== '' && <StatusText status="error">{t(`${key}.${notice}`)}</StatusText>}
      {offer !== null && <StartDialog {...offer} onClose={() => setOffer(null)} />}
    </section>
  );
};
