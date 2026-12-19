import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { ListAccessConditionSchema } from '@app/core-runtime/access/decision/list-access';
import type {
  ListAccessClauseGroup,
  ListAccessCondition,
  ListAccessPredicate,
} from '@app/core-runtime/access/decision/list-access';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  configurationTargetVisible,
  storefrontAccessTarget,
  storefrontRowAccess,
} from '../../src/configuration/storefront-access.ts';
import { activateStorefrontSearchConfigurationAction } from '../../src/actions/activate-storefront-search-configuration.action.ts';
import { activateTenantSearchConfigurationAction } from '../../src/actions/activate-tenant-search-configuration.action.ts';
import { searchConfigurationCurrentRead } from '../../src/api/search-configuration-current.read.ts';
import { staffPreviewAuthorizeRead } from '../../src/api/staff-preview-authorize.read.ts';
import { ActivateStorefrontSearchConfigurationPayloadSchema } from '../../shared/actions/activate-storefront-search-configuration.ts';
import { ConfigurationTargetSchema } from '../../shared/configuration/policy.ts';
import { SearchConfigurationCurrentRequestSchema } from '../../shared/apis/search-configuration-current.ts';
import { StaffPreviewAuthorizeRequestSchema } from '../../shared/apis/staff-preview-authorize.ts';

const scope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:search-storefront-access-tests:run:1',
    authMethod: 'system',
    principalId: '00000000-0000-4000-8000-000000000004',
    tenantId: '00000000-0000-4000-8000-000000000003',
  }),
  correlationId: 'search-storefront-access-tests',
};

const shopA = 'shop-a';
const shopB = 'shop-b';
const shopC = 'shop-c';
const condition = (encoded: (typeof ListAccessConditionSchema)['Encoded']): ListAccessCondition =>
  Schema.decodeUnknownSync(ListAccessConditionSchema)(encoded);
const recordKeys = (...keys: [string, ...string[]]) => condition({ _tag: 'RecordKeyIn', recordKeys: keys });
const assignedElsewhere = condition({
  _tag: 'AssignedTo',
  holder: { _tag: 'Principal', principalId: '20000000-0000-4000-8000-000000000099' },
});
type Clause = readonly [ListAccessCondition, ...ListAccessCondition[]];
const groupOf = (...clauses: readonly [Clause, ...Clause[]]): ListAccessClauseGroup => {
  const [firstClause, ...restClauses] = clauses;
  return { clauses: [{ conditions: firstClause }, ...restClauses.map((conditions) => ({ conditions }))] };
};
type EncodedTarget = (typeof ConfigurationTargetSchema)['Encoded'];
const targetOf = (encoded: EncodedTarget) => Schema.decodeUnknownSync(ConfigurationTargetSchema)(encoded);
const accessOf = (listAccess?: ListAccessPredicate) => storefrontRowAccess(listAccess);

describe('Search storefront record access', () => {
  it('names one Storefront as the record of a per-shop Search grant', () => {
    expect(storefrontAccessTarget(shopA)).toEqual({ moduleKey: 'commerce.search', recordKey: shopA });
  });

  it('declares storefront activation record-scoped and tenant activation scope-wide', () => {
    const storefront = activateStorefrontSearchConfigurationAction.descriptor.accessDeclaration;
    expect({
      key: storefront?.key,
      risk: storefront?.risk,
      selectors: storefront?.selectors,
    }).toEqual({
      key: 'commerce.search.storefront-search-configuration.activate',
      risk: 'sensitive',
      selectors: ['all'],
    });
    const tenant = activateTenantSearchConfigurationAction.descriptor.accessDeclaration;
    expect({
      key: tenant?.key,
      risk: tenant?.risk,
      selectors: tenant?.selectors,
    }).toEqual({
      key: 'commerce.search.tenant-search-configuration.activate',
      risk: 'critical',
      selectors: [],
    });
  });

  it('decides storefront activation, the current read and the preview by the Storefront they name', () => {
    const activation = Schema.decodeSync(ActivateStorefrontSearchConfigurationPayloadSchema)({
      expectedGeneration: 0,
      operation: { kind: 'RESET' },
      storefrontAppId: shopA,
    });
    expect(activateStorefrontSearchConfigurationAction.descriptor.accessTarget?.(activation, scope)).toEqual({
      moduleKey: 'commerce.search',
      recordKey: shopA,
    });
    const current = Schema.decodeSync(SearchConfigurationCurrentRequestSchema)({
      languageTag: 'en',
      target: { kind: 'STOREFRONT', storefrontAppId: shopA },
    });
    expect(searchConfigurationCurrentRead.descriptor.accessTarget?.(current, scope)).toEqual({
      moduleKey: 'commerce.search',
      recordKey: shopA,
    });
    const preview = Schema.decodeSync(StaffPreviewAuthorizeRequestSchema)({
      executionNonce: '12345678-1234-4567-8901-123456789abc',
      intent: { kind: 'full_search', languageTag: 'en', pageSize: 12, purpose: 'text', query: 'table' },
      revisionId: '99999999-9999-4999-8999-999999999999',
      storefrontAppId: shopA,
    });
    expect(staffPreviewAuthorizeRead.descriptor.accessTarget?.(preview, scope)).toEqual({
      moduleKey: 'commerce.search',
      recordKey: shopA,
    });
  });

  it('declares the current read and the preview record-scoped for the Storefront', () => {
    const current = searchConfigurationCurrentRead.descriptor.accessDeclaration;
    expect({ key: current?.key, selectors: current?.selectors }).toEqual({
      key: 'commerce.search.search-configuration-current.read',
      selectors: ['all'],
    });
    expect(searchConfigurationCurrentRead.descriptor.accessKind).toBe('detail');
    const preview = staffPreviewAuthorizeRead.descriptor.accessDeclaration;
    expect({ key: preview?.key, selectors: preview?.selectors }).toEqual({
      key: 'commerce.search.preview.authorize',
      selectors: ['all'],
    });
    // Demo serves this key unmarked with the scope DEV served (scripts/authorization/demo-legacy-scopes.json): a
    // scope marker would change its meaning and deny it to every Role on DEV until adopted again.
    expect(preview?.meaningVersion).toBeUndefined();
    expect(staffPreviewAuthorizeRead.descriptor.accessKind).toBe('detail');
    expect(staffPreviewAuthorizeRead.descriptor.legalEntityScope).toBe('required');
  });

  it('derives the visible Storefront rows from the list predicate', () => {
    expect(accessOf()).toEqual({ kind: 'STOREFRONTS', storefrontAppIds: [] });
    expect(storefrontRowAccess({ groups: [] })).toEqual({ kind: 'EVERY_ROW' });
    expect(storefrontRowAccess({ groups: [groupOf([recordKeys(shopA, shopB)])] })).toEqual({
      kind: 'STOREFRONTS',
      storefrontAppIds: [shopA, shopB],
    });
    expect(storefrontRowAccess({ groups: [groupOf([condition({ _tag: 'AllInScope' })])] })).toEqual({
      kind: 'EVERY_ROW',
    });
    expect(
      storefrontRowAccess({
        groups: [groupOf([condition({ _tag: 'AllInScope' })]), groupOf([recordKeys(shopA, shopB)])],
      }),
    ).toEqual({ kind: 'STOREFRONTS', storefrontAppIds: [shopA, shopB] });
    expect(
      storefrontRowAccess({ groups: [groupOf([recordKeys(shopA, shopB)]), groupOf([recordKeys(shopB, shopC)])] }),
    ).toEqual({ kind: 'STOREFRONTS', storefrontAppIds: [shopB] });
    // An AssignedTo clause adds nothing; only the RecordKeyIn clauses of the group count.
    expect(
      storefrontRowAccess({
        groups: [groupOf([recordKeys(shopA, shopB)], [assignedElsewhere])],
      }),
    ).toEqual({ kind: 'STOREFRONTS', storefrontAppIds: [shopA, shopB] });
    expect(storefrontRowAccess({ groups: [groupOf([recordKeys(shopA, shopB), assignedElsewhere])] })).toEqual({
      kind: 'STOREFRONTS',
      storefrontAppIds: [],
    });
    expect(storefrontRowAccess({ groups: [groupOf([assignedElsewhere])] })).toEqual({
      kind: 'STOREFRONTS',
      storefrontAppIds: [],
    });
  });

  it('shows a TENANT target only under EVERY_ROW and a Storefront target under its own rows', () => {
    const everyRow = { kind: 'EVERY_ROW' } as const;
    const onlyA = { kind: 'STOREFRONTS', storefrontAppIds: [shopA] } as const;
    const none = { kind: 'STOREFRONTS', storefrontAppIds: [] } as const;
    const tenant = targetOf({ kind: 'TENANT' });
    const targetA = targetOf({ kind: 'STOREFRONT', storefrontAppId: shopA });
    const targetB = targetOf({ kind: 'STOREFRONT', storefrontAppId: shopB });
    expect([
      configurationTargetVisible(tenant, everyRow),
      configurationTargetVisible(targetA, everyRow),
      configurationTargetVisible(targetB, everyRow),
    ]).toEqual([true, true, true]);
    expect([
      configurationTargetVisible(tenant, onlyA),
      configurationTargetVisible(targetA, onlyA),
      configurationTargetVisible(targetB, onlyA),
    ]).toEqual([false, true, false]);
    expect([
      configurationTargetVisible(tenant, none),
      configurationTargetVisible(targetA, none),
      configurationTargetVisible(targetB, none),
    ]).toEqual([false, false, false]);
  });
});
