import "server-only";
import { Schema } from "effect";

/** The image fields the storefront uses from either governed media read. */
export const decodeMediaResponse = Schema.decodeUnknownOption(
  Schema.Struct({
    contentBase64: Schema.String,
    mimeType: Schema.Literals(["image/jpeg", "image/png", "image/webp"]),
  }),
);
