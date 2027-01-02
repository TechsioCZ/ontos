import {
  createCounterpartyPurchasingProfilesBulkRequestIdentity,
  ensureRetailCustomerProfilesBulkRequestIdentity,
} from '@app/commerce-customer-context/domain/native-action-request-identity';
import {
  assignSkusBulkRequestIdentity,
  completeSourceProductsBulkRequestIdentity,
  createProductsBulkRequestIdentity,
  prepareSourceProductsBulkRequestIdentity,
  setProductLocalizedFactsBulkRequestIdentity,
  setVariantLocalizedFactsBulkRequestIdentity,
} from '@app/catalog/api/native-action-request-identity';
import { computeActionRequestHash, computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import type { ActionRequestHashInput } from '@app/core-runtime/actions/canonical-value-hash';
import {
  addContactPointsBulkRequestIdentity,
  createPartiesBulkRequestIdentity,
  onboardCounterpartyCustomersBulkRequestIdentity,
  updatePartiesBulkRequestIdentity,
} from '@app/party-registry/api/native-action-request-identity';
import { provisionSourceStockItemsBulkRequestIdentity } from '@app/inventory/source-request-identity';
import { definePricesBulkRequestIdentity } from '@app/pricing/source-request-identity';
import { Effect, Match, Option, Schema } from 'effect';

import type { SourceProductReadinessStep } from '@app/catalog/actions/prepare-source-products-bulk';
import type { SymmyBulkOwnerOperation } from './symmy-bulk-owner-operations.ts';
import { SymmyOwnerCallSchema } from './symmy-job-execution.ts';
import type { SymmyExecutionEffectState, SymmyOwnerCall, SymmyPinnedEffect } from './symmy-job-execution.ts';
import { SymmyCatalogPricingInventoryIntentSchema } from './symmy-catalog-pricing-inventory-intents.ts';
import { SymmyPartyCommerceIntentSchema } from './symmy-party-commerce-intents.ts';

/** One item of a bulk owner call: the command an effect would send alone, under the effect's id. */
export type SymmyBulkOwnerItem = Readonly<{ itemKey: string; payload: Schema.Json }>;

interface ResolvedCommand {
  readonly intentTag: SymmyBulkOwnerOperation['intentTag'];
  readonly payload: Schema.Json;
}
const BulkIntentSchema = Schema.Union([SymmyPartyCommerceIntentSchema, SymmyCatalogPricingInventoryIntentSchema]);
/** A readiness step as the one Action of them all takes it. */
const readinessStep = (
  intentTag: ResolvedCommand['intentTag'],
  step: SourceProductReadinessStep['step'],
  command: Schema.Json,
) => Option.some<ResolvedCommand>({ intentTag, payload: { command, step } });
const commandOf = (intent: typeof BulkIntentSchema.Type): Option.Option<ResolvedCommand> =>
  Match.value(intent).pipe(
    Match.tag(
      'AddPartyContactPoint',
      'CreateCounterpartyProfile',
      'EnsureRetailProfile',
      'OnboardCounterpartyCustomer',
      'PartyCreate',
      'PartyUpdate',
      'PriceDefine',
      'CatalogAssignVariantSku',
      'CatalogCreateProduct',
      'CatalogReadinessComplete',
      'CatalogSetProductLocalizedFacts',
      'CatalogSetVariantLocalizedFacts',
      'InventoryProvision',
      ({ _tag, payload }) => Option.some<ResolvedCommand>({ intentTag: _tag, payload }),
    ),
    Match.tag('CatalogReadinessName', ({ payload }) =>
      Option.some<ResolvedCommand>({ intentTag: 'CatalogSetProductLocalizedFacts', payload }),
    ),
    Match.tag('CatalogReadinessAxes', ({ _tag, payload }) => readinessStep(_tag, 'AXES', payload)),
    Match.tag('CatalogReadinessConfirm', ({ _tag, payload }) => readinessStep(_tag, 'CONFIRM', payload)),
    Match.tag('CatalogUpdateProduct', ({ _tag, payload }) => readinessStep(_tag, 'ACTIVATE', payload)),
    Match.tag('CatalogReadinessUnit', ({ _tag, payload }) => readinessStep(_tag, 'UNIT', payload)),
    Match.tag('CatalogReadinessUntyped', ({ _tag, payload }) => readinessStep(_tag, 'UNTYPED', payload)),
    Match.orElse(() => Option.none<ResolvedCommand>()),
  );

/** The items of a call, in the order of its effects, or none when an effect is no resolved command of the operation. */
export const symmyBulkOwnerItems = (
  operation: SymmyBulkOwnerOperation,
  effects: readonly SymmyPinnedEffect[],
): Option.Option<readonly SymmyBulkOwnerItem[]> =>
  Option.all(
    effects.map((effect) =>
      Schema.decodeUnknownOption(BulkIntentSchema, { onExcessProperty: 'error' })(effect.intent).pipe(
        Option.flatMap(commandOf),
        Option.filter(
          ({ intentTag }) =>
            intentTag === operation.intentTag &&
            effect.ref.operation.moduleId === operation.moduleId &&
            effect.ref.operation.entrypointKey === operation.singleActionKey,
        ),
        Option.map(({ payload }) => ({ itemKey: effect.ref.effectId, payload })),
      ),
    ),
  );

/** The request hash Core stores for the call: the owner's own request identity over exactly these items. */
export const symmyBulkOwnerRequestHash = (
  operation: SymmyBulkOwnerOperation,
  items: readonly SymmyBulkOwnerItem[],
  principal: ActionRequestHashInput['principal'],
): Effect.Effect<Option.Option<string>> => {
  const payload = { items };
  return Match.value(operation.intentTag).pipe(
    Match.when('PartyCreate', () => createPartiesBulkRequestIdentity(payload)),
    Match.when('PartyUpdate', () => updatePartiesBulkRequestIdentity(payload)),
    Match.when('AddPartyContactPoint', () => addContactPointsBulkRequestIdentity(payload)),
    Match.when('OnboardCounterpartyCustomer', () => onboardCounterpartyCustomersBulkRequestIdentity(payload)),
    Match.when('EnsureRetailProfile', () => ensureRetailCustomerProfilesBulkRequestIdentity(payload)),
    Match.when('CreateCounterpartyProfile', () => createCounterpartyPurchasingProfilesBulkRequestIdentity(payload)),
    Match.when('PriceDefine', () => definePricesBulkRequestIdentity(payload)),
    Match.when('CatalogCreateProduct', () => createProductsBulkRequestIdentity(payload)),
    Match.when('CatalogAssignVariantSku', () => assignSkusBulkRequestIdentity(payload)),
    Match.when('CatalogSetProductLocalizedFacts', () => setProductLocalizedFactsBulkRequestIdentity(payload)),
    Match.when('CatalogSetVariantLocalizedFacts', () => setVariantLocalizedFactsBulkRequestIdentity(payload)),
    Match.whenOr(
      'CatalogReadinessAxes',
      'CatalogReadinessConfirm',
      'CatalogReadinessUnit',
      'CatalogReadinessUntyped',
      'CatalogUpdateProduct',
      () => prepareSourceProductsBulkRequestIdentity(payload),
    ),
    Match.when('CatalogReadinessComplete', () => completeSourceProductsBulkRequestIdentity(payload)),
    Match.when('InventoryProvision', () => provisionSourceStockItemsBulkRequestIdentity(payload)),
    Match.exhaustive,
    Effect.map((identity) => computeActionRequestHash({ ...identity, principal })),
    Effect.option,
  );
};

/**
 * The call that carries these claimed effects, in this order. Its key is a digest of the bulk Action and of every effect
 * with the version of its claim, so no two calls ever share one: whoever sends an effect again outside its pinned call
 * claimed it again. It is minted once and pinned with the effects; a resend reads it and never derives it anew.
 */
export const symmyBulkOwnerCall = (
  operation: SymmyBulkOwnerOperation,
  claimed: readonly { readonly effectId: string; readonly version: number }[],
): Effect.Effect<SymmyOwnerCall, Schema.SchemaError> => {
  const digest = computeCanonicalValueHash({
    actionKey: operation.actionKey,
    effects: claimed.map(({ effectId, version }) => `${effectId}:${version}`).toSorted(),
  });
  const variant = ['8', '9', 'a', 'b'][Number.parseInt(digest[16] ?? '0', 16) % 4] ?? '8';
  return Schema.decodeUnknownEffect(SymmyOwnerCallSchema)({
    effectIds: claimed.map(({ effectId }) => effectId),
    idempotencyKey: `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
  });
};

/** What an effect is sent as: its resolved command once one is stored, else the admitted one. Neither ever changes. */
export const symmySentEffect = (state: SymmyExecutionEffectState): SymmyPinnedEffect =>
  Option.getOrElse(state.resolvedEffect ?? Option.none<SymmyPinnedEffect>(), () => state.effect);

/**
 * The effects of a pinned call as they were sent, or none when one is missing. An effect may have left the call since
 * (its item was rolled back and sent again), but what it was sent as in it stays.
 */
export const symmyOwnerCallEffects = (
  call: SymmyOwnerCall,
  states: readonly SymmyExecutionEffectState[],
): Option.Option<readonly SymmyPinnedEffect[]> => {
  const byId = new Map<string, SymmyExecutionEffectState>(states.map((state) => [state.effect.ref.effectId, state]));
  return Option.all(
    call.effectIds.map((effectId) => Option.map(Option.fromUndefinedOr(byId.get(effectId)), symmySentEffect)),
  );
};
