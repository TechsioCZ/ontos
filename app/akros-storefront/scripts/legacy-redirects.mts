// Matches the addresses of the old akros.cz shop to the catalogue. No I/O: generate-legacy-redirects.mts reads and writes.
/// <reference lib="es2023.array" />

export interface LegacyVariant {
  readonly id: number;
  readonly label: string;
}
export interface LegacyProduct {
  readonly categoryId?: string | undefined;
  readonly id: number;
  readonly slug: string;
  readonly variants: readonly LegacyVariant[];
}
export interface LegacyCategory {
  readonly id?: string | undefined;
  readonly parentId?: string | undefined;
  readonly slug: string;
}
export interface LegacySource {
  readonly categories: readonly LegacyCategory[];
  /** What the shop answers now: internal paths (`/produkt/x`, `/kategorie/x`, `/blog/x`) that open. */
  readonly live: ReadonlySet<string>;
  /** Old addresses matched by hand: old slug → the page that replaced it. */
  readonly pages: ReadonlyMap<string, string>;
  readonly products: readonly LegacyProduct[];
  /** The old sitemap in its own order: every product, each followed by its variants by ascending item id. */
  readonly sitemap: { readonly products: readonly string[]; readonly texts: readonly string[] };
}

/** The old shop's slug of a name, with everything but letters and digits dropped: its separators vary. */
const signature = (text: string) =>
  text
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]/gu, "");

const numbers = (text: string) => text.match(/\d+/gu) ?? [];

/** Shared numbers of both names, 0 to 1: a renamed variant (`DIN 914` → `ISO 4027`) keeps its dimensions. */
const sharedNumbers = (left: readonly string[], right: readonly string[]) => {
  const rest = [...right];
  let shared = 0;
  for (const number of left) {
    const at = rest.indexOf(number);
    if (at !== -1) {
      rest.splice(at, 1);
      shared += 1;
    }
  }
  return shared / Math.max(1, left.length + right.length - shared);
};

/** At this score a slug names its variant by itself, without its place in the sitemap. */
const CERTAIN = 0.5;
const similarity = (slug: string, label: string) => {
  const name = signature(label);
  const own = slug.replace(/-(?:product-)?\d+$/u, "");
  return signature(slug) === name || signature(own) === name
    ? 2
    : sharedNumbers(numbers(slug), numbers(label));
};

/** The best pairing of two lists in the same order, as `variant index` per slug; either list may have extra rows. */
const align = (slugs: readonly string[], variants: readonly LegacyVariant[]) => {
  const scores = slugs.map((slug) => variants.map(({ label }) => similarity(slug, label)));
  const score = (row: number, column: number) => scores[row]?.[column] ?? 0;
  const best = Array.from({ length: slugs.length + 1 }, () =>
    Array.from({ length: variants.length + 1 }, () => 0),
  );
  const at = (row: number, column: number) => best[row]?.[column] ?? 0;
  // A pair is always worth a little: with nothing else to go by, the order decides.
  const paired = (row: number, column: number) =>
    at(row + 1, column + 1) + score(row, column) + 0.01;
  for (let row = slugs.length - 1; row >= 0; row -= 1) {
    const line = best[row] ?? [];
    for (let column = variants.length - 1; column >= 0; column -= 1) {
      line[column] = Math.max(at(row + 1, column), at(row, column + 1), paired(row, column));
    }
  }
  // Between two certain pairs the order is proof only when neither list has an extra row there.
  const matches = new Map<string, LegacyVariant>();
  let open: [string, LegacyVariant][] = [];
  let skipped = false;
  const settle = () => {
    for (const [slug, variant] of skipped ? [] : open) {
      matches.set(slug, variant);
    }
    open = [];
    skipped = false;
  };
  let row = 0;
  let column = 0;
  while (row < slugs.length && column < variants.length) {
    const slug = slugs[row];
    const variant = variants[column];
    if (slug !== undefined && variant !== undefined && at(row, column) === paired(row, column)) {
      if (score(row, column) >= CERTAIN) {
        settle();
        matches.set(slug, variant);
      } else {
        open.push([slug, variant]);
      }
      row += 1;
      column += 1;
    } else {
      skipped = true;
      if (at(row, column) === at(row + 1, column)) {
        row += 1;
      } else {
        column += 1;
      }
    }
  }
  skipped ||= row < slugs.length || column < variants.length;
  settle();
  return matches;
};

const byText = (left: string, right: string) => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

const add = (lines: Map<string, string[]>, target: string, entry: string) => {
  lines.set(target, [...(lines.get(target) ?? []), entry]);
};

/** Every old address once: a target with the old slugs it replaces per line, the format `src/ontos/legacy-address.ts` reads. */
export const buildLegacyRedirects = (source: LegacySource) => {
  const categoriesById = new Map(source.categories.map((category) => [category.id, category]));
  const categoriesBySlug = new Map(source.categories.map((category) => [category.slug, category]));
  const productsBySlug = new Map(source.products.map((product) => [product.slug, product]));
  const categories = new Map<string, string[]>();
  const pages = new Map<string, string[]>();
  const products = new Map<string, string[]>();
  const gone: string[] = [];
  const unmatched: string[] = [];
  const count = { categories: 0, categoryParents: 0, pages: 0, products: 0, variants: 0 };
  const isLive = (path: string) => source.live.has(path);
  /** The category itself, or its nearest parent, that the shop still opens. */
  const liveCategory = (id: string | undefined): string | undefined => {
    const seen = new Set<string>();
    let next = id;
    while (next !== undefined && !seen.has(next)) {
      seen.add(next);
      const category = categoriesById.get(next);
      if (category !== undefined && isLive(`/kategorie/${category.slug}`)) {
        return category.slug;
      }
      next = category?.parentId;
    }
    return undefined;
  };
  const toCategory = (slug: string, categoryId: string | undefined) => {
    const category = liveCategory(categoryId);
    if (category === undefined) {
      gone.push(slug);
    } else {
      count.categoryParents += 1;
      add(categories, category, slug);
    }
  };

  const owners = new Map(
    source.products.flatMap((product) => product.variants.map(({ id }) => [id, product] as const)),
  );
  const toVariant = (slug: string, { categoryId, slug: target }: LegacyProduct, id: number) => {
    if (isLive(`/produkt/${target}`)) {
      count.variants += 1;
      add(products, target, `${id}:${slug}`);
    } else {
      toCategory(slug, categoryId);
    }
  };

  // A slug two products would share ends with its own item id (`-product-36044`).
  const named = new Map(
    source.sitemap.products.flatMap((slug) => {
      const id = Number(/-product-(?<id>\d+)$/u.exec(slug)?.groups?.id);
      return !productsBySlug.has(slug) && owners.has(id) ? [[id, slug] as const] : [];
    }),
  );
  let parent: LegacyProduct | undefined;
  let run: string[] = [];
  const finishRun = () => {
    if (parent !== undefined) {
      const { categoryId, slug: target, variants } = parent;
      const matches = align(
        run,
        variants.filter(({ id }) => !named.has(id)).toSorted((left, right) => left.id - right.id),
      );
      for (const slug of run) {
        const variant = matches.get(slug);
        if (variant === undefined) {
          unmatched.push(slug);
          if (isLive(`/produkt/${target}`)) {
            add(products, target, slug);
          } else {
            toCategory(slug, categoryId);
          }
        } else {
          toVariant(slug, parent, variant.id);
        }
      }
    }
    run = [];
  };
  for (const [id, slug] of named) {
    const owner = owners.get(id);
    if (owner !== undefined) {
      toVariant(slug, owner, id);
    }
  }
  const settled = new Set(named.values());
  for (const slug of source.sitemap.products) {
    const product = productsBySlug.get(slug);
    const page = source.pages.get(slug);
    if (product !== undefined) {
      finishRun();
      parent = product;
    }
    if (settled.has(slug)) {
      // Matched by its item id above.
    } else if (page !== undefined) {
      count.pages += 1;
      add(pages, page, slug);
    } else if (isLive(`/produkt/${slug}`)) {
      count.products += 1;
      add(products, slug, slug);
    } else if (product === undefined) {
      run.push(slug);
    } else {
      toCategory(slug, product.categoryId);
    }
  }
  finishRun();

  for (const slug of source.sitemap.texts) {
    const page = source.pages.get(slug);
    const category = categoriesBySlug.get(slug);
    // A target chosen by hand wins over the old category itself, which may still open without any product.
    if (page !== undefined) {
      count.pages += 1;
      add(pages, page, slug);
    } else if (isLive(`/kategorie/${slug}`)) {
      count.categories += 1;
      add(categories, slug, slug);
    } else if (category !== undefined) {
      toCategory(slug, category.id);
    } else if (isLive(`/blog/${slug}`)) {
      count.pages += 1;
      add(pages, `/blog/${slug}`, slug);
    } else if (isLive(`/${slug}`)) {
      count.pages += 1;
      add(pages, `/${slug}`, slug);
    } else {
      gone.push(slug);
    }
  }
  const lines = (entries: Map<string, string[]>) =>
    [...entries]
      .toSorted(([left], [right]) => byText(left, right))
      .map(([target, slugs]) => [target, ...slugs].join(" "));
  return {
    redirects: {
      categories: lines(categories),
      gone: gone.toSorted(byText),
      pages: lines(pages),
      products: lines(products),
    },
    report: { ...count, gone: gone.length, unmatched },
  };
};
