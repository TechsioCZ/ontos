import { selectionScopeKey } from '@app/content-contracts/selection';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { changeExternalDomainAction } from '../../src/actions/change-external-domain.action.ts';
import { changeSelectionAction } from '../../src/actions/change-selection.action.ts';
import { createContentAction } from '../../src/actions/create-content.action.ts';
import { createVariantAction } from '../../src/actions/create-variant.action.ts';
import { publishRevisionAction } from '../../src/actions/publish-revision.action.ts';
import { renameContentAction } from '../../src/actions/rename-content.action.ts';
import { saveRevisionAction } from '../../src/actions/save-revision.action.ts';
import { withdrawPublicationAction } from '../../src/actions/withdraw-publication.action.ts';

const ACTIONS = [
  createContentAction,
  renameContentAction,
  createVariantAction,
  saveRevisionAction,
  changeSelectionAction,
  publishRevisionAction,
  withdrawPublicationAction,
  changeExternalDomainAction,
] as const;

const contentId = '00000000-0000-4000-8000-000000000001';
const variantId = '00000000-0000-4000-8000-000000000002';
const scope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:content-declaration-tests:run:1',
    authMethod: 'system',
    principalId: '00000000-0000-4000-8000-000000000004',
    tenantId: '00000000-0000-4000-8000-000000000003',
  }),
  correlationId: 'content-declaration-tests',
};

const targetOf = <Input>(
  descriptor: { readonly accessTarget?: (input: Input, trusted: typeof scope) => { readonly recordKey: string } },
  input: Input,
) => descriptor.accessTarget?.(input, scope).recordKey;

describe('Content Action declarations', () => {
  it('gives every entrypoint its own capability key, risk and record selector', () => {
    expect(
      ACTIONS.map(({ descriptor }) => {
        const { key, modes, risk, selectors } = descriptor.accessDeclaration ?? {};
        return { idempotency: descriptor.idempotency, key, modes, risk, selectors };
      }),
    ).toEqual(
      [
        ['commerce.content.content.create', 'routine', [], ['run', 'propose', 'approve']],
        ['commerce.content.content.rename', 'routine', ['all'], ['run', 'propose', 'approve']],
        ['commerce.content.variant.create', 'routine', ['all'], ['run', 'propose', 'approve']],
        // A proposal would store the whole command, text included.
        ['commerce.content.revision.save', 'routine', ['all'], ['run']],
        ['commerce.content.selection.change', 'sensitive', ['all'], ['run', 'propose', 'approve']],
        // Publishing is its own permission; the modes require no second approver for a direct run.
        ['commerce.content.publication.publish', 'sensitive', ['all'], ['run', 'propose', 'approve']],
        ['commerce.content.publication.withdraw', 'sensitive', ['all'], ['run', 'propose', 'approve']],
        // Its own permission: neither writing nor publishing Content allows a host.
        ['commerce.content.external-domain.change', 'sensitive', ['all'], ['run', 'propose', 'approve']],
      ].map(([key, risk, selectors, modes]) => ({ idempotency: 'required', key, modes, risk, selectors })),
    );
    expect(new Set(ACTIONS.map(({ descriptor }) => descriptor.entrypoint.entrypointKey)).size).toBe(ACTIONS.length);
    expect(createContentAction.descriptor.accessTarget).toBeUndefined();
  });

  it('targets the record each Action changes', () => {
    expect(targetOf(renameContentAction.descriptor, { contentId, expectedVersion: 1, internalName: 'Name' })).toBe(
      contentId,
    );
    expect(targetOf(createVariantAction.descriptor, { contentId, language: 'cs', scope: { kind: 'TENANT' } })).toBe(
      contentId,
    );
    expect(
      targetOf(saveRevisionAction.descriptor, {
        contentId,
        document: { blocks: [], title: 'Title' },
        variantId,
      }),
    ).toBe(variantId);

    const publication = { contentId, expectedPublicationVersion: 0, variantId };
    expect(targetOf(publishRevisionAction.descriptor, { ...publication, revisionId: contentId })).toBe(variantId);
    expect(targetOf(withdrawPublicationAction.descriptor, publication)).toBe(variantId);

    const selection = {
      language: 'cs',
      target: {
        channel: 'B2C',
        kind: 'STOREFRONT',
        storefrontAppId: StorefrontApplicationIdSchema.make('shop-cz'),
      },
      use: { useKey: 'about-us' },
    } as const;
    expect(targetOf(changeSelectionAction.descriptor, { ...selection, choice: 'NONE', expectedVersion: 0 })).toBe(
      selectionScopeKey(selection),
    );
    expect(selectionScopeKey(selection)).toBe('about-us|||cs|STOREFRONT|B2C|shop-cz');

    // The record of a host decision is the canonical host, however the request spells it.
    const decision = Schema.decodeSync(changeExternalDomainAction.descriptor.payloadSchema)({
      allowed: true,
      expectedVersion: 0,
      host: 'Shop.BÜCHER.example.',
    });
    expect(targetOf(changeExternalDomainAction.descriptor, decision)).toBe('shop.xn--bcher-kva.example');
  });
});
