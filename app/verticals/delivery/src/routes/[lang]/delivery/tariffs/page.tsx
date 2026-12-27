import { withBrowserTelemetry } from '@app/shared-contracts/browser-telemetry';
import {
  FormRegistry,
  FormRoot,
  FormReact,
  FormRootError,
  SubmitButton,
  TextField,
  fromPayload,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { Effect, Layer, Schema } from 'effect';
import { Atom } from 'effect/reactivity';
import { useMemo, useId, useState } from 'react';
import type { MethodConfiguration } from '../../../../../shared/domain/configuration.ts';
import type { Tariff } from '../../../../../shared/domain/charge.ts';
import { executeDeliveryConfiguration } from '../../../../api/delivery-configuration-client.ts';
import { executeConfigureMethod } from '../../../../api/configure-method-action-client.ts';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';
import { deliveryI18nResources } from '../../../../i18n/resources';
import { dateFormatter, rowKey, deliveryRead, failureMessage, requestKey } from '../../../delivery-admin.tsx';
import { amountMinor, overlapsOverride, scopedFixedTariffs, tariffChange } from '../../../tariff-change.ts';

const Configuration = deliveryRead(requestKey.pipe(Effect.flatMap((key) => executeDeliveryConfiguration({}, key))));

interface RowProps {
  readonly configuration: MethodConfiguration;
  readonly saved: (revision: number) => void;
  readonly tariff: Tariff;
  readonly writable: boolean;
}

class TariffRefused extends Schema.TaggedError<TariffRefused>()('TariffRefused', {
  reason: Schema.Literals(['invalidAmount', 'invalid', 'conflict', 'forbidden', 'uncertain', 'missing']),
}) {}

const tariffForm = ({ configuration, saved, tariff }: Omit<RowProps, 'writable'>) => {
  const locked = Atom.make(false);
  const save = Effect.fn('Delivery.saveTariff')(function* save(amount: string, get: Atom.FnContext) {
    if (get(locked)) {
      return yield* new TariffRefused({ reason: 'uncertain' });
    }
    const minor = amountMinor(amount);
    if (tariff.audience === 'COMMON' && minor === null) {
      return yield* new TariffRefused({ reason: 'invalidAmount' });
    }
    const key = yield* requestKey;
    const payload = tariffChange(
      configuration,
      tariff,
      minor === null ? undefined : { amountMinor: minor, tariffId: key },
    );
    if (payload === undefined) {
      return yield* new TariffRefused({ reason: 'invalid' });
    }
    const result = yield* executeConfigureMethod(payload, key, { idempotencyKey: key }).pipe(
      Effect.mapError((error) => {
        const reason = failureMessage(error);
        return new TariffRefused({ reason: reason === 'unavailable' ? 'uncertain' : reason });
      }),
      Effect.tapError(({ reason }) =>
        Effect.sync(() => {
          if (reason === 'uncertain' || reason === 'conflict') {
            get.set(locked, true);
          }
        }),
      ),
    );
    if (!('revision' in result)) {
      get.set(locked, true);
      return yield* new TariffRefused({ reason: 'uncertain' });
    }
    return yield* Effect.sync(() => saved(result.revision));
  });
  const form = FormReact.make(fromPayload(Schema.Struct({ amount: Schema.String })), {
    fields: { amount: TextField },
    onSubmit: (_submit, { decoded, get }) => withBrowserTelemetry(save(decoded.amount, get)),
    runtime: Atom.runtime(Layer.empty),
    submitErrors: ({ reason }) => [
      { message: `delivery.${reason}`, path: reason === 'invalidAmount' ? ('amount' as const) : ('' as const) },
    ],
  });
  return { form, locked };
};

const TariffRow = ({ configuration, saved, tariff, writable }: RowProps) => {
  const { language, t } = useModernI18n();
  const id = useId();
  const common = tariff.audience === 'COMMON';
  const blocked = common && configuration.tariffs.some((other) => overlapsOverride(tariff, other));
  const { form, locked } = useMemo(() => tariffForm({ configuration, saved, tariff }), [configuration, saved, tariff]);
  const isLocked = useAtomValue(locked);
  const time = useMemo(() => dateFormatter(language), [language]);
  const money = useMemo(
    () => new Intl.NumberFormat(language, { currency: tariff.currency, style: 'currency' }),
    [language, tariff.currency],
  );
  const price = money.format(tariff.amountMinor / 100);
  return (
    <article className="flex flex-col gap-100 rounded-lg bg-surface p-200">
      <h2 className="text-xl font-bold">
        {configuration.shortName} · {tariff.marketId} · {tariff.country}
      </h2>
      <p>
        {t(`delivery.${tariff.audience}`)} · {price} · {tariff.amountBasis}
      </p>
      <p>
        {tariff.methodRef} · {tariff.legalEntityId} · {t('delivery.revision')} {configuration.revision}
      </p>
      <p>
        {time.format(tariff.validFrom)} – {time.format(tariff.validUntil)} UTC
      </p>
      {writable &&
        (blocked ? (
          <p>{t('delivery.overlap')}</p>
        ) : (
          <FormRoot
            blocked={isLocked}
            className="flex flex-col gap-150"
            defaultValues={{ amount: '' }}
            form={form}
            translateMessage={(message) => t(message, { defaultValue: t('delivery.invalid') })}
          >
            {common && <form.amount id={id} label={t('delivery.amount')} required />}
            <FormRootError form={form} />
            <SubmitButton>{t(common ? 'delivery.add' : 'delivery.end')}</SubmitButton>
          </FormRoot>
        ))}
    </article>
  );
};

const TariffsPageContent = ({ writable }: { readonly writable: boolean | undefined }) => {
  const { t } = useModernI18n();
  const [revision, setRevision] = useState<number>();
  return (
    <>
      <UltramodernRouteHead page="tariffs" />
      <section
        aria-labelledby="tariffs-heading"
        className="mx-auto flex w-full max-w-5xl flex-col gap-200 px-200 py-400"
        data-modern-mf-expose="./PageTariffs"
      >
        <h1 className="text-3xl font-bold" id="tariffs-heading">
          {t('delivery.pages.tariffs.title')}
        </h1>
        <p>{t('delivery.pages.tariffs.description')}</p>
        {revision !== undefined && (
          <output>
            {t('delivery.saved')} {revision}
          </output>
        )}
        {writable === false && <p>{t('delivery.readOnly')}</p>}
        {writable !== undefined && (
          <Configuration>
            {({ canConfigureMethod, methods }, refresh) => {
              const saved = (next: number) => {
                setRevision(next);
                refresh();
              };
              const rows = methods.flatMap((configuration) =>
                scopedFixedTariffs(configuration).map((tariff) => (
                  <TariffRow
                    configuration={configuration}
                    key={rowKey([configuration.method.methodRef, configuration.revision, tariff.tariffId])}
                    saved={saved}
                    tariff={tariff}
                    writable={writable && canConfigureMethod}
                  />
                )),
              );
              return rows.length > 0 ? rows : <p>{t('delivery.emptyTariffs')}</p>;
            }}
          </Configuration>
        )}
      </section>
    </>
  );
};

const TariffsPage = ({ target }: { readonly target?: { readonly writable: boolean } }) =>
  target === undefined ? (
    <TariffsPageContent writable={undefined} />
  ) : (
    <FederatedI18nBoundary
      defaultNamespace="delivery"
      fallbackLanguage="en"
      resources={deliveryI18nResources}
      supportedLanguages={['en', 'cs']}
    >
      <FormRegistry>
        <TariffsPageContent writable={target.writable} />
      </FormRegistry>
    </FederatedI18nBoundary>
  );
export default TariffsPage;
