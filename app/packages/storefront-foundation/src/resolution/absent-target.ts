import type { StorefrontApplicationIdentity, StorefrontRouteTarget } from '@app/storefront-url-contracts';
import { decodeTargetReference, routeTargetOf } from '@app/storefront-url-contracts/consumer';
import { Option } from 'effect';

/** An id no owner has a record of: the target an owner is asked about where there is nothing to ask about. */
const ABSENT_ID = '00000000-0000-4000-8000-000000000000';

const REFERENCES = {
  content: `content:${ABSENT_ID}/absent/tenant`,
  product: `product:${ABSENT_ID}`,
} as const;

/** The target of one family of which no owner knows anything. */
export const absentTargetOf = (
  application: StorefrontApplicationIdentity,
  family: keyof typeof REFERENCES,
): Option.Option<StorefrontRouteTarget> =>
  decodeTargetReference(REFERENCES[family]).pipe(
    Option.flatMap((reference) => routeTargetOf(application, reference)),
    Option.map(({ target }) => target),
  );
