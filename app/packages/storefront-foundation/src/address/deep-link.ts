import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import type { AddressLocation, PublicUrl, StorefrontApplicationIdentity } from '@app/storefront-url-contracts';
import { Option, Schema } from 'effect';

import type { ParsedQuery } from './normalize.ts';
import type { AddressProfile } from './profile.ts';
import { urlWithParameter } from './public-url.ts';

const canonicalUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const decodeVariant = Schema.decodeUnknownOption(VariantRefSchema);

/** What a Variant deep link says on the wire: only the Variant's own id. Its Tenant is the application's, never stated. */
export const encodeVariantParameter = (variantRef: VariantRef): string => variantRef.resourceId.toLowerCase();

/**
 * The Variant a request names, if it names exactly one in the one spelling. An absent, repeated, malformed or foreign
 * value names none; no other Variant stands in for it.
 */
export const decodeVariantParameter = (
  application: StorefrontApplicationIdentity,
  variant: ParsedQuery['variant'],
): Option.Option<VariantRef> =>
  variant.kind === 'PRESENT' && canonicalUuid.test(variant.value)
    ? decodeVariant({
        moduleId: 'commerce.catalog',
        resourceId: variant.value,
        resourceType: 'commerce.catalog.variant',
        tenantId: application.tenantId,
      })
    : Option.none();

/**
 * A deep link to one Variant of the Product at an address. It is a navigation inside that address and carries no
 * canonical of its own.
 */
export const variantDeepLink = (
  profile: AddressProfile,
  location: AddressLocation,
  variantRef: VariantRef,
): Option.Option<PublicUrl> =>
  urlWithParameter(location, {
    name: profile.queryClasses.variantParameter,
    value: encodeVariantParameter(variantRef),
  });
