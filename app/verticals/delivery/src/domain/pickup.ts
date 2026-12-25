import { DateTime, Schema } from 'effect';
import {
  PickupQuerySchema,
  PickupInstantSchema,
  PickupBindingSchema,
  PickupProofSchema,
  PickupSelectionSchema,
  PickupIdentitySchema,
  PickupOccurrenceSchema,
} from '../../shared/domain/pickup.ts';
import type {
  PickupDirectory,
  PickupQuery,
  PickupPage,
  PickupSelection,
  PickupProof,
  PickupVerification,
} from '../../shared/domain/pickup.ts';

const sameQuery = Schema.toEquivalence(PickupQuerySchema);
const sameBinding = Schema.toEquivalence(PickupBindingSchema);
const sameIdentity = Schema.toEquivalence(PickupIdentitySchema);
const sameAddress = Schema.toEquivalence(PickupSelectionSchema.fields.postalAddress);
const sameOccurrence = Schema.toEquivalence(PickupOccurrenceSchema);
const current = (fact: { readonly validFrom: number; readonly validUntil: number }, now: number) =>
  fact.validFrom <= now && now < fact.validUntil;

// One call per permitted service. A directory page carries no purchase verification.
export const discoverPickup = (query: PickupQuery, pages: readonly PickupPage[], now: number): PickupDirectory => {
  const scoped = pages.filter((page) => sameQuery(query, page.query) && page.validFrom <= now);
  const unavailable =
    scoped.length === 0 || scoped.some((page) => page.availability === 'OUTAGE' || !current(page, now));
  const candidates: PickupDirectory['candidates'][number][] = [];
  let complete = !unavailable && scoped.every((page) => page.coverage === 'COMPLETE');
  for (const page of scoped) {
    for (const point of page.points.filter((row) => row.status !== 'REMOVED')) {
      const { destinationRef, destinationRevision, displayName, postalAddress, status, validFrom, validUntil } = point;
      if (
        destinationRef !== point.identity.destinationRef ||
        postalAddress.countryCode !== query.country ||
        validFrom > now
      ) {
        complete = false;
        continue;
      }
      const state = status === 'CLOSED' ? 'CLOSED' : 'CANDIDATE';
      const stale = unavailable || !current(point, now);
      if (stale) {
        complete = false;
      }
      candidates.push({
        destinationRef,
        destinationRevision,
        displayName,
        postalAddress,
        state: stale ? 'INFORMATION_ONLY' : state,
        validFrom: Math.max(validFrom, page.validFrom),
        validUntil: Math.min(validUntil, page.validUntil),
      });
    }
  }
  return unavailable ? { candidates, complete, warning: 'PROVIDER_UNAVAILABLE' } : { candidates, complete };
};

const checkOccurrences = (selection: PickupSelection, proof: PickupProof): PickupVerification | undefined => {
  const checks = new Map(proof.checks.map((check) => [check.occurrence.occurrenceRef, check]));
  if (checks.size !== proof.checks.length || checks.size !== selection.occurrences.length) {
    return { _tag: 'RETRY' };
  }
  for (const occurrence of selection.occurrences) {
    const check = checks.get(occurrence.occurrenceRef);
    if (check === undefined || !sameOccurrence(occurrence, check.occurrence)) {
      return { _tag: 'RETRY' };
    }
    if (!check.eligible) {
      return { _tag: 'INELIGIBLE' };
    }
    checks.delete(occurrence.occurrenceRef);
  }
  return undefined;
};

const iso = (instant: number) => DateTime.formatIso(DateTime.makeUnsafe(instant));
export const verifyPickup = (
  selection: PickupSelection,
  proof: PickupProof | undefined,
  now: number,
): PickupVerification => {
  if (
    !Schema.is(PickupInstantSchema)(now) ||
    !Schema.is(PickupSelectionSchema)(selection) ||
    !Schema.is(PickupProofSchema)(proof)
  ) {
    return { _tag: 'RETRY' };
  }
  const { binding, point } = proof;
  if (!current(proof, now) || !current(point, now)) {
    return { _tag: 'STALE' };
  }
  if (
    !sameBinding(selection, binding) ||
    point.destinationRef !== selection.destinationRef ||
    point.identity.destinationRef !== point.destinationRef ||
    !sameIdentity(selection.identity, point.identity) ||
    point.status !== 'OPEN'
  ) {
    return { _tag: 'RESELECT' };
  }
  if (point.postalAddress.countryCode !== selection.country) {
    return { _tag: 'INELIGIBLE' };
  }
  if (
    selection.destinationRevision !== point.destinationRevision ||
    !sameAddress(selection.postalAddress, point.postalAddress)
  ) {
    return { _tag: 'RECONFIRM' };
  }
  const failure = checkOccurrences(selection, proof);
  if (failure !== undefined) {
    return failure;
  }
  const validUntil = Math.min(point.validUntil, proof.validUntil);
  return {
    _tag: 'VERIFIED',
    snapshot: {
      displayName: point.displayName,
      ownerRevision: point.destinationRevision,
      pickupDestinationRef: {
        moduleId: point.identity.ownerModuleId,
        resourceId: point.destinationRef,
        resourceType: 'fulfillment.pickup-destination',
        tenantId: selection.tenantId,
      },
      postalAddress: point.postalAddress,
      safeProviderCorrelation: point.safeProviderCorrelation,
      validFrom: iso(Math.max(point.validFrom, proof.validFrom)),
      validUntil: iso(validUntil),
    },
    validUntil,
  };
};
