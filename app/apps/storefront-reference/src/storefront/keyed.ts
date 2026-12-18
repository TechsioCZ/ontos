export interface Keyed<Item> {
  readonly item: Item;
  readonly key: string;
}

/**
 * Gives each item of a list that has no identity of its own a stable key: what it says, and how many times the same
 * words came before it. The list is never reordered, so the key of an item is the same on the server and in the browser.
 */
export const keyed = <Item>(items: readonly Item[], wordsOf: (item: Item) => string): readonly Keyed<Item>[] => {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const words = wordsOf(item);
    const before = seen.get(words) ?? 0;
    seen.set(words, before + 1);
    return { item, key: `${words}#${String(before)}` };
  });
};
