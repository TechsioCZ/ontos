import { Predicate, Schema } from "effect";
import { describe, expect, it } from "@rstest/core";

import { cs } from "@/i18n/cs";
import { en } from "@/sroubshop/i18n/en";
import { sk } from "@/sroubshop/i18n/sk";

const dictionaryTemplate = Schema.declare(Predicate.isFunction);
const isDictionaryBranch = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
type DictionaryTemplate = typeof dictionaryTemplate.Type;
type DictionaryLeaf = string | DictionaryTemplate;
interface DictionaryBranch {
  readonly [key: string]: DictionaryBranch | DictionaryLeaf;
}
type DictionaryNode = DictionaryBranch | DictionaryLeaf;
type Leaves = ReadonlyMap<string, DictionaryLeaf>;

/** Every value of a dictionary by its dotted key (`product.stockStatus.in-stock`, `cart.issue.OUT_OF_STOCK`). */
const leaves = (
  value: DictionaryNode,
  path = "",
  into = new Map<string, DictionaryLeaf>(),
): Leaves => {
  if (!Schema.is(Schema.String)(value) && !Schema.is(dictionaryTemplate)(value)) {
    if (!isDictionaryBranch(value)) {
      throw new Error(`Invalid dictionary value at ${path}`);
    }
    for (const [key, child] of Object.entries(value)) {
      leaves(child, path ? `${path}.${key}` : key, into);
    }
    return into;
  }
  into.set(path, value);
  return into;
};

/**
 * The sentence a template function produces. Functions are called with the arguments their arity
 * suggests (quantity numbers first, labels second); the first call that returns text wins.
 */
const renderTemplate = (value: DictionaryLeaf | undefined): string | null => {
  if (Schema.is(Schema.String)(value)) {
    return value;
  }
  if (!Predicate.isFunction(value)) {
    return null;
  }
  const attempts: (number | string)[][] = [
    [1234, "ks", 10],
    [1234, "ks"],
    ["Label", "ks", 10],
    ["Label"],
    [1234],
  ];
  for (const args of attempts) {
    try {
      const rendered: unknown = value(...args.slice(0, value.length));
      if (Schema.is(Schema.String)(rendered)) {
        return rendered;
      }
    } catch {
      // Wrong argument shape for this template; try the next one.
    }
  }
  return null;
};

const czechOnly = /[ěĚřŘůŮ]/u;
const slovakOnly = /[äÄľĽĺĹŕŔôÔ]/u;

describe("market dictionaries", () => {
  it("names every offered shipping and payment method in each language", () => {
    const label = expect.stringMatching(/\S/u);
    for (const { checkout } of [cs, en, sk]) {
      expect(checkout.methods.shipping).toStrictEqual({
        CESKA_POSTA: label,
        DPD: label,
        OSOBNI_ODBER: label,
        PPL: label,
        TOPTRANS: label,
        ZASILKOVNA: label,
      });
      expect(checkout.methods.payment).toStrictEqual({
        BANK_TRANSFER_ADVANCE: label,
        CASH_AT_STORE: label,
        CASH_ON_DELIVERY: label,
        ONLINE_GATEWAY: label,
      });
    }
  });

  const dictionaries = { cs, en, sk };
  it.each(["cs", "en", "sk"] as const)("keeps foreign-only letters out of %s labels", (locale) => {
    const foreign = locale === "cs" ? slovakOnly : czechOnly;
    const offenders = [...leaves(dictionaries[locale])]
      .map(([key, value]) => ({ key, text: renderTemplate(value) }))
      .filter(({ text }) => text !== null && foreign.test(text))
      .map(({ key, text }) => `${locale}:${key} = ${text}`);
    expect(offenders).toEqual([]);
  });
});
