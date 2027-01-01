/**
 * The account carts in an answer of `GET /api/ontos/carts`. The document of a cart page asks for the owner's verdict on
 * the active cart too, and then the shop sends JSON lines: the carts, and behind them at most one verdict. Every other
 * read gets one JSON document. Anything else fails, a cut or malformed verdict included.
 */
export function cartsOf(contentType: string | undefined, text: string): { collection?: { activeCartId: string } } {
  const type = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  if (type === 'application/json') return JSON.parse(text);
  if (type !== 'application/x-ndjson') throw new Error(`The account carts came as ${type ?? 'an unnamed type'}`);
  if (!text.endsWith('\n')) throw new Error('The answer with the account carts was cut off');
  const [carts, ...verdicts] = text
    .slice(0, -1)
    .split('\n')
    .map((line) => JSON.parse(line));
  if (verdicts.length > 1) throw new Error(`The account carts came with ${verdicts.length} verdicts instead of one`);
  return carts;
}
