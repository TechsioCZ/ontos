import type { ConfigureMethodPayload } from '../../shared/actions/configure-method.ts';
import type { Tariff } from '../../shared/domain/charge.ts';
import type { MethodConfiguration } from '../../shared/domain/configuration.ts';

export const amountMinor = (input: string) => {
  const parts = /^(?<whole>\d+)(?:[,.](?<fraction>\d{1,2}))?$/u.exec(input.trim());
  if (parts?.groups === undefined) {
    return null;
  }
  const minor = Number(parts.groups['whole'] + (parts.groups['fraction'] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(minor) ? minor : null;
};

export const scopedFixedTariffs = (configuration: MethodConfiguration) =>
  configuration.tariffs.filter(
    (t) =>
      t.bandRef === undefined &&
      configuration.method.scopes.some((s) => s.marketId === t.marketId && s.channel === 'B2B'),
  );

export const overlapsOverride = (common: Tariff, other: Tariff) =>
  other.audience === 'B2B' &&
  other.marketId === common.marketId &&
  other.country === common.country &&
  other.bandRef === undefined &&
  other.validFrom < common.validUntil &&
  common.validFrom < other.validUntil;

export const tariffChange = (
  current: MethodConfiguration,
  tariff: Tariff,
  addition?: { readonly amountMinor: number; readonly tariffId: string },
): ConfigureMethodPayload | undefined => {
  if (!scopedFixedTariffs(current).includes(tariff)) {
    return undefined;
  }
  const { tariffs } = current;
  if (
    tariff.audience === 'COMMON' &&
    addition !== undefined &&
    !tariffs.some((other) => overlapsOverride(tariff, other))
  ) {
    return {
      configuration: {
        ...current,
        revision: current.revision + 1,
        tariffs: [...tariffs, { ...tariff, ...addition, audience: 'B2B', revision: 1 }],
      },
      expectedRevision: current.revision,
      legalEntityId: tariff.legalEntityId,
    };
  }
  if (tariff.audience === 'B2B' && addition === undefined) {
    return {
      configuration: {
        ...current,
        revision: current.revision + 1,
        tariffs: tariffs.filter((t) => t.tariffId !== tariff.tariffId),
      },
      expectedRevision: current.revision,
      legalEntityId: tariff.legalEntityId,
    };
  }
  return undefined;
};
