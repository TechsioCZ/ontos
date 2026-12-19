import { StorefrontRegistryResourceIdSchema } from '@app/storefront-registry-contracts';
import {
  StorefrontDispatchDaysSchema,
  StorefrontDispatchVariantIdSchema,
} from '@app/storefront-registry-contracts/storefront-dispatch-time';
import { Schema } from 'effect';
import { StorefrontApplicationRefSchema } from '../resources/storefront-application.ts';

/** `null` is the withdrawn statement on the wire. */
const statedDays = StorefrontDispatchDaysSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded);
const reason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500), Schema.isTrimmed());

/**
 * States how many days one application needs to dispatch, for the whole storefront or for one Catalog Variant that
 * differs. `dispatchDays: null` withdraws the statement: nothing is then stated, and no number stands in for it.
 */
export const SetStorefrontDispatchTimePayloadSchema = Schema.Struct({
  dispatchDays: statedDays,
  reason,
  storefrontApplicationId: StorefrontRegistryResourceIdSchema,
  variantId: Schema.optionalKey(StorefrontDispatchVariantIdSchema),
});
export type SetStorefrontDispatchTimePayload = typeof SetStorefrontDispatchTimePayloadSchema.Type;

export const SetStorefrontDispatchTimeResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  dispatchDays: statedDays,
  storefrontApplicationRef: StorefrontApplicationRefSchema,
  variantId: SetStorefrontDispatchTimePayloadSchema.fields.variantId,
});

export class StorefrontDispatchTimeCommandRejected extends Schema.TaggedError<StorefrontDispatchTimeCommandRejected>()(
  'StorefrontDispatchTimeCommandRejected',
  {
    code: Schema.Literals(['application_not_found', 'application_retired']),
    reason,
  },
) {}
