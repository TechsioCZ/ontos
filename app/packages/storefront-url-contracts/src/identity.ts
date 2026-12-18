import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Schema } from 'effect';

const canonicalUuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());

export const StorefrontTenantIdSchema = canonicalUuid.pipe(Schema.brand('StorefrontTenantId'));
export type StorefrontTenantId = typeof StorefrontTenantIdSchema.Type;

/** The Registry's own UUID of one application record; never interchangeable with the `storefrontAppId` key. */
export const StorefrontApplicationUuidSchema = canonicalUuid.pipe(Schema.brand('StorefrontApplicationUuid'));
export type StorefrontApplicationUuid = typeof StorefrontApplicationUuidSchema.Type;

/** The owner qualification of every storefront address, binding and change: all three parts, always. */
export const StorefrontApplicationIdentitySchema = Schema.Struct({
  storefrontAppId: StorefrontApplicationIdSchema,
  storefrontApplicationId: StorefrontApplicationUuidSchema,
  tenantId: StorefrontTenantIdSchema,
});
export type StorefrontApplicationIdentity = typeof StorefrontApplicationIdentitySchema.Type;

export const applicationIdentityEquivalence = Schema.toEquivalence(StorefrontApplicationIdentitySchema);
