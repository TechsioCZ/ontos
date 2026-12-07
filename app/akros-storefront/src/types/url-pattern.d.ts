// Next.js expects these URLPattern aliases globally when paired with the current Node types.
import type {
  URLPatternInput as NodeURLPatternInput,
  URLPatternOptions as NodeURLPatternOptions,
} from "node:url";

declare global {
  type URLPatternInput = NodeURLPatternInput;
  type URLPatternOptions = NodeURLPatternOptions;
}
