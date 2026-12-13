import { Schema } from "effect";

/** The Storefront API edge refused a governed route: its status and its declared problem `code`. */
export class StorefrontRouteRefusal extends Schema.TaggedError<StorefrontRouteRefusal>()(
  "StorefrontRouteRefusal",
  { code: Schema.optionalKey(Schema.String), status: Schema.Int },
) {}
