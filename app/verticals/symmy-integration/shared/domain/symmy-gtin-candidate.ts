import { Result, Schema } from 'effect';

/** Public candidate bounds only; formal GS1 validity remains Catalog's published decision. */
export const SymmyGtinCandidateCodeSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

const candidateJson = Schema.fromJsonString(SymmyGtinCandidateCodeSchema);
export const encodeSymmyGtinCandidate = Schema.encodeEffect(candidateJson);
export const decodeSymmyGtinCandidate = Schema.decodeUnknownEffect(candidateJson);

/** Canonical JSON text, stored as a JSONB string: lossless even for NUL and unpaired UTF-16 surrogates. */
export const SymmyGtinCandidateJsonSchema = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(386),
  Schema.makeFilter((text) => {
    const decoded = Schema.decodeUnknownResult(candidateJson)(text);
    if (Result.isFailure(decoded)) {
      return decoded.failure.issue;
    }
    const encoded = Schema.encodeResult(candidateJson)(decoded.success);
    if (Result.isFailure(encoded)) {
      return encoded.failure.issue;
    }
    return encoded.success === text ? undefined : 'GTIN candidate must be canonical JSON string text';
  }),
);
