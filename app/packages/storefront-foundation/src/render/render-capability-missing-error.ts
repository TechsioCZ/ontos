import { Schema } from 'effect';

/** The page cannot be rendered because no owner offers a read it needs. Nothing stands in for it. */
export class RenderCapabilityMissingError extends Schema.TaggedError<RenderCapabilityMissingError>()(
  'RenderCapabilityMissingError',
  {
    capability: Schema.Literals(['MEDIA_DELIVERY', 'PRODUCT_CATEGORY_LISTING']),
    /** The numbers of the issues that own the missing capability, for the operator and the handoff. */
    owners: Schema.Array(Schema.Int),
  },
) {}
