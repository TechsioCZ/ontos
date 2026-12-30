import { OrganizationBusinessSourceIdentifierSchema } from '../../shared/apis/organization-record-facts.ts';
import type { PartyCandidate } from '../../shared/domain/identity-contracts.ts';
import { DateTime, Effect, Option, Schema } from 'effect';
import type { ViesObservation } from '../../shared/domain/vies.ts';
import { VIES_CHECK_BUDGET, ViesCheckService } from '../integrations/vies/vies-check.service.ts';

// Preparation runs before the source projection can reject a personal DIČ. Never send it to the provider.
export const candidateViesIdentifiers = (
  candidate: Pick<PartyCandidate, 'partyType' | 'officialIdentifiers' | 'provenance' | 'subjectEvidence'>,
) => {
  if (
    candidate.provenance.method !== 'CLIENT_SOURCE_ASSERTION' &&
    candidate.subjectEvidence?.some(({ kind }) => kind === 'CLIENT_SOURCE_ASSERTION') !== true
  ) {
    return candidate.officialIdentifiers;
  }
  // The AKROS ABRA customer feed must not spend a provider timeout per imported company.
  if (
    candidate.subjectEvidence?.some(
      (item) =>
        item.kind === 'CLIENT_SOURCE_ASSERTION' &&
        item.source.issuer === 'symmy-akros' &&
        item.source.namespace === 'akros-erp' &&
        item.source.recordType === 'CUSTOMER' &&
        item.source.routeRef === candidate.provenance.source,
    ) === true
  ) {
    return [];
  }
  return candidate.partyType === 'ORGANIZATION'
    ? candidate.officialIdentifiers.filter(Schema.is(OrganizationBusinessSourceIdentifierSchema))
    : [];
};

export type ViesObservations = ReadonlyMap<string, ViesObservation>;
export const prepareVies = Effect.fn('PartyRegistry.prepareVies')(function* prepareVies(
  identifiers: readonly { readonly identifierType: string; readonly value: string }[],
) {
  const observations = new Map<string, ViesObservation>();
  const values = new Set(
    identifiers.filter((item) => item.identifierType === 'CZ_DIC').map((item) => item.value.trim().toUpperCase()),
  );
  const service = yield* Effect.serviceOption(ViesCheckService);
  if (Option.isSome(service)) {
    const checks = Effect.forEach(
      values,
      Effect.fn('PartyRegistry.checkIdentifier')(function* checkIdentifier(dic) {
        const { checkedAt, status } = yield* service.value.check(dic);
        observations.set(dic, { checkedAt, status });
      }),
      { concurrency: 1, discard: true },
    );
    // One advisory lookup budget per Action, not one timeout per VAT number. Keep completed evidence;
    // neither a stalled provider nor waiting for its single-flight gate is a negative VAT decision.
    if (values.size > 1) {
      const completed = yield* checks.pipe(Effect.timeoutOption(VIES_CHECK_BUDGET));
      if (Option.isNone(completed)) {
        yield* Effect.logWarning('VIES batch budget exhausted').pipe(
          Effect.annotateLogs({ unavailable: values.size - observations.size }),
        );
      }
    } else {
      yield* checks;
    }
  }
  if (observations.size < values.size) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    for (const dic of values) {
      if (!observations.has(dic)) {
        observations.set(dic, { checkedAt, status: 'UNAVAILABLE' });
      }
    }
  }
  return observations;
});
