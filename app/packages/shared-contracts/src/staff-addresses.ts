/** Published staff bookmarks, independent of sidebar placement, module keys and owner renderer paths.
 * Move the binding, not the address. On an intentional rename keep every former spelling here. */
export const staffDirectories = {
  categories: { redirectFrom: ['/provoz/kategorie-eshopu', '/provoz/kategorie'], routePath: '/katalog/kategorie' },
  priceLists: { redirectFrom: ['/provoz/ceniky'], routePath: '/cenotvorba/ceniky' },
  products: { redirectFrom: ['/provoz/produkty'], routePath: '/katalog/produkty' },
} as const;

/** A directory owns exactly its index and one opaque record segment, never an arbitrary subtree. */
const detailAddress = (directory: {
  readonly redirectFrom: readonly [string, ...string[]];
  readonly routePath: string;
}) => {
  const [first, ...others] = directory.redirectFrom;
  return {
    redirectFrom: [`${first}/:id`, ...others.map((path) => `${path}/:id`)],
    routePath: `${directory.routePath}/:id`,
  } as const;
};
export const productDetailAddress = detailAddress(staffDirectories.products);
