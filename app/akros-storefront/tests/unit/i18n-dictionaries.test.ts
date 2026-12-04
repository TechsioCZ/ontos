import { Predicate, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { cs } from "@/i18n/cs";
import { en } from "@/i18n/en";
import { sk } from "@/i18n/sk";
import type { Dictionary } from "@/i18n";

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
const dictionaries = { en, sk } satisfies Record<"sk" | "en", Dictionary>;
const czech = leaves(cs);

describe("market dictionaries", () => {
  it("have the same keys as the Czech dictionary", () => {
    const keys = [...czech.keys()].toSorted();
    for (const [locale, dictionary] of Object.entries(dictionaries)) {
      expect({ keys: [...leaves(dictionary).keys()].toSorted(), locale }).toEqual({ keys, locale });
    }
  });

  it("hold no Czech-only letters outside the Czech dictionary", () => {
    for (const [locale, dictionary] of Object.entries(dictionaries)) {
      const offenders = [...leaves(dictionary)]
        .map(([key, value]) => ({ key, text: renderTemplate(value) }))
        .filter(({ text }) => text !== null && czechOnly.test(text))
        .map(({ key, text }) => `${locale}:${key} = ${text}`);
      expect(offenders).toEqual([]);
    }
  });

  it("hold no Slovak-only letters in the Czech dictionary", () => {
    const offenders = [...czech]
      .map(([key, value]) => ({ key, text: renderTemplate(value) }))
      .filter(({ text }) => text !== null && slovakOnly.test(text))
      .map(({ key, text }) => `cs:${key} = ${text}`);
    expect(offenders).toEqual([]);
  });

  it("translate the product detail, cart and filter copy", () => {
    const keys = [
      "product.netWeight",
      "product.minimumOrder",
      "product.variantCount",
      "product.askQuestion",
      "product.sendToFriend",
      "product.table.availability",
      "product.wholePackagesOnly",
      "cart.itemsTitle",
      "cart.availability",
      "cart.lineState.checking",
      "cart.issue.NOT_OFFERED_IN_MARKET",
      "cart.servicesNote",
      "cart.chooseDelivery",
      "filters.query",
      "filters.sortPriceDesc",
      "filters.clear",
      "filters.invalidRange",
    ];
    for (const key of keys) {
      expect(renderTemplate(leaves(sk).get(key))).not.toBe(renderTemplate(czech.get(key)));
      expect(renderTemplate(leaves(en).get(key))).not.toBe(renderTemplate(czech.get(key)));
    }
  });
});
