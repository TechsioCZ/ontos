/**
 * The cart page saves the account carts on its own too: when OntOS answers its check with fresh prices or limits, it
 * stores them. A save seen on the page is therefore not always the one the test caused, and the revision can move at any
 * moment while a page is open.
 */
interface Carts {
  activeCartId: string;
  carts: { id: string; name: string }[];
}

/** Whether the body of a `POST /api/ontos/carts` stores the cart of this name as the active one. */
export function savesActiveCart(body: string | undefined, name: string): boolean {
  if (body === undefined) return false;
  const { collection }: { collection: Carts } = JSON.parse(body).command;
  return collection.carts.some((cart) => cart.id === collection.activeCartId && cart.name === name);
}

/**
 * Removes only the cart of this name and returns the status of the last answer. A 409 says that the carts changed after
 * they were read and nothing was stored: they are read again, so the other change stays. Runs in the page, so it must
 * not use anything from this module.
 */
export async function removeDraft({ name, original }: { name: string; original: string }): Promise<number> {
  const headers = { 'content-type': 'application/json', 'x-akros-market-locale': 'cs' };
  let status = 409;
  for (let attempt = 0; attempt < 5 && status === 409; attempt += 1) {
    const current = await fetch('/api/ontos/carts', { cache: 'no-store', headers });
    if (!current.ok) return current.status;
    const { collection, customerAccountId, marketId, revision } = await current.json();
    const draft = collection.carts.find((entry: { name: string }) => entry.name === name);
    if (!draft) throw new Error('The saved test cart is absent from the account');
    collection.carts = collection.carts.filter((entry: { id: string }) => entry.id !== draft.id);
    if (collection.activeCartId === draft.id) collection.activeCartId = original;
    const saved = await fetch('/api/ontos/carts', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        command: { _tag: 'SaveCustomerCarts', collection, customerAccountId, marketId },
        expectedRevision: revision,
      }),
    });
    status = saved.status;
  }
  return status;
}
