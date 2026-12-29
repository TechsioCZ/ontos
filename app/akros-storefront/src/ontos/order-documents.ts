import { createHash } from "node:crypto";
import { OrderErpDocumentKindSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import { StorefrontOrderDocumentSchema } from "@app/merchandise-storefront-contracts/storefront-media";
import type { OperationOptions } from "@ontos/storefront-runtime";
import "server-only";
import { Option, Schema } from "effect";
// The ERP's PDFs of an order (invoice, deposit invoice, credit note, delivery note). OntOS serves one only for the
// order's own secret submission id and records every read as access evidence of the exact asset.
import { OntosError, storefrontRead } from "./gateway";

const DocumentRequestSchema = Schema.Struct({
  clientRequestId: Schema.String.check(Schema.isPattern(/^sf-[a-f0-9-]{36}$/u)),
  kind: OrderErpDocumentKindSchema,
  number: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  orderId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{8,120}$/u)),
});
export type OrderDocumentRequest = typeof DocumentRequestSchema.Type;

const KeySchema = Schema.Struct({
  kind: OrderErpDocumentKindSchema,
  number: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
});

/** The document a path key names (`<kind>~<number>`), or null for a malformed one. */
export const parseOrderDocumentKey = (key: string) => {
  const separator = key.indexOf("~");
  return separator === -1
    ? null
    : Option.getOrNull(
        Schema.decodeUnknownOption(KeySchema)({
          kind: key.slice(0, separator),
          number: key.slice(separator + 1),
        }),
      );
};

/** The read of one document by the order's proof, or null when the proof or the order id is malformed. */
export const parseOrderDocumentRequest = (input: {
  readonly clientRequestId: string | undefined;
  readonly kind: string;
  readonly number: string;
  readonly orderId: string;
}) => Option.getOrNull(Schema.decodeUnknownOption(DocumentRequestSchema)(input));

export interface OrderDocumentFile {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly filename: string;
}

const decodeDocument = Schema.decodeUnknownOption(StorefrontOrderDocumentSchema);

/** The PDF of one document of the order; undefined when OntOS does not serve it to this proof. */
export const readOrderDocument = async (
  request: OrderDocumentRequest,
  options: OperationOptions = {},
): Promise<OrderDocumentFile | undefined> => {
  try {
    const raw = await storefrontRead("/merchandise/order-document", request, options);
    const body = Option.getOrUndefined(decodeDocument(raw));
    if (body === undefined) {
      throw new OntosError("Order document response is malformed", 502, "order_document_malformed");
    }
    const bytes = Buffer.from(body.contentBase64, "base64");
    if (
      bytes.toString("base64") !== body.contentBase64 ||
      !/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/u.test(bytes.subarray(0, 9).toString("latin1")) ||
      !/%%EOF[\t\n\r ]*$/u.test(bytes.subarray(-1024).toString("latin1")) ||
      createHash("sha256").update(bytes).digest("hex") !== body.contentSha256
    ) {
      return undefined;
    }
    return {
      bytes: new Uint8Array(bytes),
      filename: body.filename,
    };
  } catch (error) {
    if (OntosError.is(error) && (error.status === 404 || error.status === 403)) {
      return undefined;
    }
    throw error;
  }
};
