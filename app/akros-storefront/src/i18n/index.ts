// The browser imports `cs` and the `Dictionary` type only: ŠroubShop's other languages stay out of the shared bundle.
import "server-only";
import type { cs } from "./cs";

/** Same keys as the Czech dictionary, with any (translated) string value. */
type Widen<T> = T extends string
  ? string
  : T extends (...args: infer A) => infer R
    ? (...args: A) => Widen<R>
    : T extends readonly (infer U)[]
      ? readonly Widen<U>[]
      : { readonly [K in keyof T]: Widen<T[K]> };
export type Dictionary = Widen<typeof cs>;

export { dictionaryFor, dictionaryLanguage } from "@/sroubshop/dictionaries";
