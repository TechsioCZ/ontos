import { extractVerticalRuntimeSafeDescriptors } from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { commerceCustomerContextApi } from '../../shared/api.ts';
import { customerProfileReadRead } from '../../src/api/customer-profile-read.read.ts';

describe('Customer Context owner-authored dependency contracts', () => {
  it('registers the projection owner reads of the Guest and B2B bases for both admitted build callers', () => {
    const workloadKey = 'commerce.customer-context.discovery-build-facts';
    const { registeredWorkloadCalls, requirements } = commerceCustomerContextManifest;
    const calls = registeredWorkloadCalls?.filter((call) => call.workloadKey === workloadKey);
    expect(calls).toHaveLength(6);
    const owners = (basis: string) =>
      requirements?.operations
        .filter(({ entrypointKey }) => entrypointKey === `commerce.customer-context.api.${basis}-discovery-slice-basis`)
        .map(({ callers, provider }) => [
          provider.moduleId,
          (callers ?? []).map((caller) => ('declarationKey' in caller ? caller.declarationKey : caller.kind)),
        ]);
    expect(owners('guest')).toEqual([
      ['commerce.storefront-registry', ['commerce.storefront-registry.storefront-application.read-current']],
      ['commerce.market-catalog', ['commerce.market-catalog.guest-projection-market-tuple.read']],
    ]);
    expect(owners('b2b')).toEqual([
      ['commerce.storefront-registry', ['commerce.storefront-registry.storefront-application.read-current']],
      ['commerce.market-catalog', ['commerce.market-catalog.b2b-projection-market-tuple.read']],
    ]);
    expect(
      calls?.map(({ audience, declarationKey, sourceWorkloadKey }) => [audience, declarationKey, sourceWorkloadKey]),
    ).toEqual([
      [
        'storefront-registry',
        'commerce.storefront-registry.storefront-application.read-current',
        'commerce.assortment.discovery-build-facts',
      ],
      [
        'storefront-registry',
        'commerce.storefront-registry.storefront-application.read-current',
        'commerce.search.discovery-projection',
      ],
      [
        'commerce-market-catalog',
        'commerce.market-catalog.guest-projection-market-tuple.read',
        'commerce.assortment.discovery-build-facts',
      ],
      [
        'commerce-market-catalog',
        'commerce.market-catalog.guest-projection-market-tuple.read',
        'commerce.search.discovery-projection',
      ],
      [
        'commerce-market-catalog',
        'commerce.market-catalog.b2b-projection-market-tuple.read',
        'commerce.assortment.discovery-build-facts',
      ],
      [
        'commerce-market-catalog',
        'commerce.market-catalog.b2b-projection-market-tuple.read',
        'commerce.search.discovery-projection',
      ],
    ]);
  });

  it('publishes the actual private customer-profile Read with only its existing customer-export workload carrier', () => {
    const binding = commerceCustomerContextManifest.publicSurface.operationContracts?.find(
      ({ apiKey }) => apiKey === 'customer-profile-read',
    );
    expect(binding?.registration).toBe(customerProfileReadRead);
    const safe = extractVerticalRuntimeSafeDescriptors(commerceCustomerContextRegistration);
    const claims = safe.operationContracts.filter(
      ({ entrypoint }) => entrypoint.entrypointKey === 'commerce.customer-context.api.customer-profile-read',
    );
    expect(claims).toEqual([
      {
        apiKey: 'commerce.customer-context.customer-profile-read',
        entrypoint: customerProfileReadRead.descriptor.entrypoint,
        operationKey: 'customerProfileRead.execute',
        schemaVersion: '1',
        workloadCarrier: {
          declarationKey: 'commerce.customer-context.customer-profile.read',
          workloads: ['commerce.customer-context.customer-export'],
        },
      },
    ]);
  });

  it('registers the native customer-export SDK call with its exact existing registered caller', () => {
    const safe = extractVerticalRuntimeSafeDescriptors(commerceCustomerContextRegistration);
    const requirement = safe.requirements?.operations.find(
      ({ key }) => key === 'commerce.customer-context.requirement.customer-profile-export-party',
    );
    expect(requirement?.callers).toEqual([
      {
        declarationKey: 'party.registry.customer-profile-export.read',
        kind: 'registered',
        legalEntityScope: 'subject',
        pinPrincipal: false,
      },
    ]);
    expect(requirement?.provider.entrypointKey).toBe('party.registry.api.customer-profile-export');
  });

  it('does not turn local saved-address reads, omitted updates or Commerce-only addresses into Party dependencies', () => {
    const { requirements } = commerceCustomerContextManifest;
    expect(requirements?.intrinsic).toEqual([]);
    const party = requirements?.operations.filter(({ provider }) => provider.moduleId === 'party.registry');
    const addresses = party?.filter(({ entrypointKey }) => /(?:add|update|remove)-saved-address$/u.test(entrypointKey));
    expect(new Set(addresses?.map(({ entrypointKey }) => entrypointKey))).toEqual(
      new Set(['commerce.customer-context.add-saved-address', 'commerce.customer-context.update-saved-address']),
    );
    expect(party?.some(({ entrypointKey }) => /saved-address-(?:list|detail|defaults)$/u.test(entrypointKey))).toBe(
      false,
    );
    const update = party?.find(({ entrypointKey }) => entrypointKey.endsWith('.update-saved-address'));
    expect(update?.condition).toBe('commerce.customer-context.condition.saved-address-explicit-party-origin');
    expect(party?.some(({ condition }) => condition.includes('commerce-only') || condition.includes('omitted'))).toBe(
      false,
    );
  });

  it('declares four PriceGroup mutation calls and keeps Current resolution and empty definition batches conditional', () => {
    const requirements = commerceCustomerContextManifest.requirements?.operations;
    const priceGroup = requirements?.filter(({ provider }) => provider.moduleId === 'pricing.price-group-catalog');
    expect(priceGroup).toHaveLength(6);
    const current = priceGroup?.find(
      ({ key }) => key === 'commerce.customer-context.requirement.price-group-single-assignment',
    );
    expect(current?.condition).toBe(
      'commerce.customer-context.condition.complete-current-single-price-group-assignment',
    );
    expect(current?.evidence).toContain(
      'commerce.customer-context.evidence.price-group.complete-current-assignment-set',
    );
    expect(
      requirements
        ?.filter(({ provider }) => provider.moduleId === 'payment.term-catalog')
        .every(({ condition }) => condition.endsWith('referenced-payment-term-definitions-nonempty')),
    ).toBe(true);
    for (const operation of ['assign-customer', 'assign-counterparty', 'migrate-customer', 'migrate-counterparty']) {
      const requirement = priceGroup?.find(
        ({ key }) => key === `commerce.customer-context.requirement.${operation}-price-group-catalog`,
      );
      expect(requirement?.entrypointKey).toBe(`commerce.customer-context.${operation}-price-group`);
      expect(requirement?.provider).toEqual({
        entrypointKey: 'pricing.price-group-catalog.api.validate-price-group-compatibility',
        moduleId: 'pricing.price-group-catalog',
        schemaVersion: '1',
      });
    }
    expect(priceGroup?.some(({ entrypointKey }) => entrypointKey.includes('remove-'))).toBe(false);
    // The one approved Inventory edge (#1935, #1996): Current backend configuration, for the Inventory-qualified context only.
    expect(
      requirements
        ?.filter(({ provider }) => provider.moduleId === 'commerce.inventory')
        .map(({ entrypointKey, provider }) => [entrypointKey, provider.entrypointKey]),
    ).toEqual([
      [
        'commerce.customer-context.api.inventory-qualified-context',
        'commerce.inventory.api.inventory-backend-configuration-current',
      ],
    ]);
  });

  it('binds the two actual mounted reservation Actions and original reservation recovery without fabricating a provider', () => {
    const safe = extractVerticalRuntimeSafeDescriptors(commerceCustomerContextRegistration);
    expect(safe.requirements).toEqual(commerceCustomerContextManifest.requirements);
    for (const operationKey of [
      'reserveMarketRetirementAction.execute',
      'reservePaymentTermRetirementAction.execute',
    ]) {
      const claim = safe.operationContracts.find((contract) => contract.operationKey === operationKey);
      expect(claim?.entrypoint.moduleKey).toBe('commerce.customer-context');
      expect(Object.keys(commerceCustomerContextApi.groups)).toContain(operationKey.split('.')[0]);
    }
    expect(
      safe.operationContracts.some(
        ({ operationKey }) => operationKey === 'marketRetirementReservationRecovery.execute',
      ),
    ).toBe(true);
  });
});
