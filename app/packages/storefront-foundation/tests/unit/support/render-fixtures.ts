import { StorefrontContentSchema } from '@app/commerce-storefront-api-contracts/product-content';
import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import { Schema } from 'effect';

import { content } from './routing-fixtures.ts';

/** What a wire body is made of. */
export type WireValue = boolean | number | string | readonly WireValue[] | { readonly [key: string]: WireValue };

export interface WireFields {
  readonly blocks?: readonly WireValue[];
  readonly seo?: WireValue;
  readonly subject?: WireValue;
  readonly useKey?: string;
}

/** A published text with fields of the wire shape replaced, decoded as the owner's answer is: its shape is checked. */
export const contentWith = (n: number, fields: WireFields): StorefrontContent =>
  Schema.decodeUnknownSync(StorefrontContentSchema)({
    ...Schema.encodeSync(StorefrontContentSchema)(content(n)),
    ...fields,
  });
