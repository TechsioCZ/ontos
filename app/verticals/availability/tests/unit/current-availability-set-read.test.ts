import { describe, expect, it } from 'effect-rstest';

import { availabilityManifest } from '../../vertical.manifest.ts';
import { currentAvailabilityRead, currentAvailabilityCalls } from '../../src/api/current-availability.read.ts';
import {
  currentAvailabilitySetRead,
  currentAvailabilitySetCalls,
} from '../../src/api/current-availability-set.read.ts';

const setRequirementPrefix = 'commerce.availability.requirement.current-availability-set-';

describe('Availability set read registration', () => {
  it('declares the storefront edge and Merchandise actors and sensitive access for the set read', () => {
    expect(currentAvailabilitySetRead.descriptor.readKey).toBe('commerce.availability.api.current-availability-set');
    expect(currentAvailabilitySetRead.descriptor.accessDeclaration?.key).toBe(
      'commerce.availability.current-availability-set.read',
    );
    expect(currentAvailabilitySetRead.descriptor.accessActor?.callers).toEqual([
      'commerce-storefront-api',
      'merchandise',
    ]);
    expect(currentAvailabilitySetRead.descriptor.accessActor?.subjectWorkloads).toEqual(['commerce.storefront-client']);
  });

  it('names every set call requirement under the set prefix and never reuses the single-read keys', () => {
    const setKeys = Object.values(currentAvailabilitySetCalls).map(({ requirementKey }) => requirementKey);
    const singleKeys = new Set(Object.values(currentAvailabilityCalls).map(({ requirementKey }) => requirementKey));
    expect(setKeys.length).toBe(8);
    for (const key of setKeys) {
      expect(key.startsWith(setRequirementPrefix)).toBe(true);
      expect(singleKeys.has(key)).toBe(false);
    }
  });

  it('keeps the single current availability read key untouched', () => {
    expect(currentAvailabilityRead.descriptor.readKey).toBe('commerce.availability.api.current-availability');
  });

  it('publishes distinct requirement keys across the current reads and the publication read', () => {
    const keys = (availabilityManifest.requirements?.operations ?? []).map(({ key }) => key);
    expect(keys.length).toBe(37);
    expect(new Set(keys).size).toBe(37);
  });
});
