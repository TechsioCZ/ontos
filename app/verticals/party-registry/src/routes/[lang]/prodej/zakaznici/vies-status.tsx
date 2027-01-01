import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Fiber, Option } from 'effect';
import { useEffect, useState } from 'react';
import { companyDic } from '../../../../../shared/domain/abra-register-enrichment.ts';
import type { ViesEvidence, ViesObservation } from '../../../../../shared/domain/vies.ts';
import { isValidCzechIco } from '../../../../../shared/domain/identifier-contracts.ts';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { lookupAres, lookupVies } from './registry-lookups.ts';
import { normalizedCustomerName } from './customers-model.ts';

const key = 'party-registry.pages.customers.create';
interface ViesStatusProps {
  readonly aresName?: string | undefined;
  readonly compareIco?: string | undefined;
  readonly saved?: ViesObservation | undefined;
  readonly value: string;
}

const previewVies = Effect.fn('CustomersData.previewVies')(function* previewVies(dic: string, ico: string | undefined) {
  yield* Effect.sleep('600 millis');
  const evidence = Option.getOrUndefined(yield* Effect.option(lookupVies(dic)));
  const ares =
    evidence?.name !== undefined && ico !== undefined && isValidCzechIco(ico)
      ? yield* Effect.option(lookupAres(ico))
      : Option.none();
  return {
    businessName: ares.pipe(
      Option.flatMap((result) => result.subject.businessName),
      Option.getOrUndefined,
    ),
    dic,
    evidence,
    ico,
  };
});
const tones = { INVALID: 'warning', LOADING: 'default', UNAVAILABLE: 'warning', VALID: 'success' } as const;
const differentNames = (name: string | undefined, registered: string | undefined) =>
  name !== undefined && registered !== undefined && normalizedCustomerName(name) !== normalizedCustomerName(registered);

/** A preview never becomes write evidence: the Action checks the actual accepted DIČ separately. */
export const ViesStatus = ({ aresName, compareIco, saved: recorded, value }: ViesStatusProps) => {
  const { t } = useModernI18n();
  // A recorded outage says nothing about the DIČ, so it is looked up again instead of being shown forever.
  const saved = recorded?.status === 'UNAVAILABLE' ? undefined : recorded;
  const dic = value.trim().toUpperCase();
  const [preview, setPreview] = useState<{
    readonly businessName: string | undefined;
    readonly dic: string;
    readonly evidence: ViesEvidence | undefined;
    readonly ico: string | undefined;
  }>();
  const validFormat = companyDic(dic);
  useEffect(() => {
    const fiber =
      validFormat && saved === undefined
        ? browserRuntime.runFork(previewVies(dic, compareIco).pipe(Effect.map(setPreview)))
        : undefined;
    return () => {
      if (fiber !== undefined) {
        browserRuntime.runFork(Fiber.interrupt(fiber));
      }
    };
  }, [compareIco, dic, saved, validFormat]);
  if (!validFormat) {
    return null;
  }
  const current = preview?.dic === dic && preview.ico === compareIco ? preview : undefined;
  const evidence = saved === undefined ? current?.evidence : undefined;
  const result = saved ?? evidence;
  const name = aresName ?? current?.businessName;
  const mismatch = differentNames(name, evidence?.name);
  const status = result?.status ?? (current === undefined ? 'LOADING' : 'UNAVAILABLE');
  return (
    <div aria-live="polite">
      <StatusText status={tones[status]}>
        {[t(`${key}.vies${status}`), evidence?.name, evidence?.address, result?.checkedAt]
          .filter((part) => part !== undefined)
          .join(' · ')}
      </StatusText>
      {mismatch && <StatusText status="warning">{t(`${key}.viesMismatch`, { name })}</StatusText>}
    </div>
  );
};
