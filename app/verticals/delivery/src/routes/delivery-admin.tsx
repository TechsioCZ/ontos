import { useAtomSet, useAtomValue } from '@app/core-runtime/ui/form';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Effect, Random } from 'effect';
import { Atom, AsyncResult } from 'effect/reactivity';
import type { ReactNode } from 'react';

export const requestKey = Effect.gen(function* deliveryRequestKey() {
  return `delivery:${yield* Random.nextInt}:${yield* Random.nextInt}`;
});

export const rowKey = (fields: readonly (string | number)[]) =>
  fields.map((field) => encodeURIComponent(field)).join('/');
export const dateFormatter = (locale: string) =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
export const failureMessage = <E extends object>(error: E) => {
  if ('status' in error) {
    switch (error.status) {
      case 401:
      case 403: {
        return 'forbidden';
      }
      case 409: {
        return 'conflict';
      }
      case 400:
      case 422: {
        return 'invalid';
      }
      case 404: {
        return 'missing';
      }
      default: {
        break;
      }
    }
  }
  return 'unavailable';
};

export const deliveryRead = <A, E extends object>(read: Effect.Effect<A, E>) => {
  const version = Atom.make(0);
  const query = Atom.make((get) => {
    get(version);
    return read.pipe(
      Effect.match({
        onFailure: (error) => ({ error: failureMessage(error) }) as const,
        onSuccess: (data) => ({ data }) as const,
      }),
    );
  });
  return function DeliveryRead({ children }: { readonly children: (data: A, refresh: () => void) => ReactNode }) {
    const { t } = useModernI18n();
    const result = useAtomValue(query);
    const increment = useAtomSet(version);
    const refresh = () => increment((value) => value + 1);
    const loading = AsyncResult.isInitial(result) || result.waiting;
    const response = AsyncResult.isSuccess(result) ? result.value : { error: 'unavailable' };
    return (
      <div className="flex flex-col gap-200">
        <div>
          <Button isLoading={loading} loadingText={t('delivery.loading')} onClick={refresh} type="button">
            {t('delivery.refresh')}
          </Button>
        </div>
        {loading ? <output>{t('delivery.loading')}</output> : null}
        {!loading &&
          ('data' in response ? (
            children(response.data, refresh)
          ) : (
            <p role="alert">{t(`delivery.${response.error}`)}</p>
          ))}
      </div>
    );
  };
};
