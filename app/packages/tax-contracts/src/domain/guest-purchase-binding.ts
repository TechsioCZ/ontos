/**
 * The Guest member of a TAX purchase binding (#2392): TAX's one-way reference of a verified Guest continuity.
 *
 * A Guest has no Purchasing Subject, account or profile. What binds a Guest's Tax to that Guest's purchase is the Customer
 * Context Guest session the purchase-purpose context and Pricing verified, in the exact Tenant and Selling Legal Entity.
 * TAX never keeps or compares that session reference: it binds the SHA-256 of a versioned canonical text of the three, so a
 * stored Tax result names the Guest without holding the session. A caller that states a Guest binding computes it here
 * from the same verified session; TAX derives it again and compares, so the reference alone proves nothing.
 */
import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
import { Duration, Effect, Schema } from 'effect';

import { GUEST_PURCHASE_REF_PREFIX, GuestPurchaseRefSchema } from './tax-kernel/purchase-binding.ts';
import type { GuestPurchaseRef } from './tax-kernel/purchase-binding.ts';

export { GUEST_PURCHASE_REF_PREFIX, GuestPurchaseRefSchema } from './tax-kernel/purchase-binding.ts';
export type { GuestPurchaseRef } from './tax-kernel/purchase-binding.ts';

/** The material of a Guest purchase reference; a different derivation is a new version of the first element. */
export interface GuestPurchaseMaterial {
  /** The Customer Context Guest session reference (`ccc:guest-session:<uuid>`) the owners verified. */
  readonly guestSessionRef: string;
  readonly sellingLegalEntityRef: string;
  readonly tenantId: string;
}

const DERIVATION_VERSION = 'tax:guest-purchase:v1';

/** The canonical text of the material: a JSON array in a fixed order, led by the derivation version. */
const encodeMaterial = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Tuple([Schema.Literal(DERIVATION_VERSION), Schema.String, Schema.String, Schema.String]),
  ),
);

const hex = (bytes: Uint8Array): string => Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');

/** TAX's reference of the Guest purchase of a verified Guest session in its Tenant and Selling Legal Entity. */
export const guestPurchaseRefOf = ({ guestSessionRef, sellingLegalEntityRef, tenantId }: GuestPurchaseMaterial) =>
  encodeMaterial([DERIVATION_VERSION, tenantId, sellingLegalEntityRef, guestSessionRef]).pipe(
    Effect.flatMap((text) => sha256Bytes(globalThis.crypto, new TextEncoder().encode(text), Duration.seconds(2))),
    Effect.map((digest): GuestPurchaseRef => GuestPurchaseRefSchema.make(`${GUEST_PURCHASE_REF_PREFIX}${hex(digest)}`)),
  );
