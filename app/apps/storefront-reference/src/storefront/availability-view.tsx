import type { RenderAvailabilityFact } from '@app/storefront-foundation/render/view';
import { AvailabilityStatus } from '@techsio/ui-kit/molecules/availability-status';
import { Match } from 'effect';

import type { Labels } from './labels.ts';

interface AvailabilityViewProps {
  readonly availability: RenderAvailabilityFact;
  readonly labels: Labels;
}

/**
 * The availability of one exact purchase, apart from its price. It is informational: nothing is reserved. An answer that
 * could not be given (`INDETERMINATE`) or a read that failed is `unknown`: it is never said to be in stock and never to be
 * out of stock, and a stock state is only ever what the owner stated.
 */
export const AvailabilityView = ({ availability, labels }: AvailabilityViewProps) => {
  const words = labels.product.availability;
  return Match.value(availability).pipe(
    Match.discriminatorsExhaustive('kind')({
      AVAILABLE: () => <AvailabilityStatus detail={words.informational} label={words.AVAILABLE} status="available" />,
      INDETERMINATE: () => (
        <AvailabilityStatus detail={words.informational} label={words.INDETERMINATE} status="unknown" />
      ),
      NOT_READ: ({ reason }) => <AvailabilityStatus label={words.notRead[reason]} status="unknown" />,
      UNAVAILABLE: () => (
        <AvailabilityStatus detail={words.informational} label={words.UNAVAILABLE} status="unavailable" />
      ),
    }),
  );
};
