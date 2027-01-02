import { CartSnapshotSchema } from "@app/merchandise-storefront-contracts/storefront-order";
import { Option, Schema } from "effect";
import { NO_CHOICE } from "@/lib/opening-quote";
import type { CheckoutChoice } from "@/lib/opening-quote";
import { isCartQuote } from "@/ontos/cart-quote";
import type { Quote } from "@/ontos/cart-quote";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { combineCarts, createCartCollection, snapshotCartCollection } from "./cart-collection";
import type { CartCollection, DefaultCartNames } from "./cart-collection";
import { createEmptyCart } from "./cart-state";
import type { CartState } from "./cart-state";
import { CARTS_ENDPOINT, OPENING_QUOTE_MS, readCartText } from "./cart-document";
import type { PendingQuote } from "./cart-document";

const decodeSnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(CartSnapshotSchema));
const decodeRevision = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ revision: Schema.Int })),
);

/** Serialize writes against the revision actually acknowledged, coalescing intermediate edits. */
const cartWriter = (
  { customerAccountId, marketId, revision }: typeof CartSnapshotSchema.Type,
  lastGuestMerge: string | undefined,
  failed: () => void,
) => {
  let expectedRevision = revision;
  let stopped = false;
  let pending: CartCollection | null = null;
  let saving: Promise<boolean> | null = null;
  const save = async (collection: CartCollection): Promise<boolean> => {
    try {
      const response = await fetch(CARTS_ENDPOINT, {
        body: JSON.stringify({
          command: {
            _tag: "SaveCustomerCarts",
            collection: { ...collection, lastGuestMerge },
            customerAccountId,
            marketId,
          },
          expectedRevision,
        }),
        cache: "no-store",
        headers: { "content-type": "application/json", ...marketRequestHeaders() },
        method: "POST",
      });
      if (!response.ok) {
        return false;
      }
      const saved = decodeRevision(await response.text());
      if (Option.isNone(saved) || saved.value.revision !== expectedRevision + 1) {
        return false;
      }
      expectedRevision = saved.value.revision;
      return true;
    } catch {
      return false;
    }
  };
  const flush = async (collection: CartCollection): Promise<boolean> => {
    if (!(await save(collection))) {
      stopped = true;
      failed();
      return false;
    }
    const next = pending;
    pending = null;
    if (next) {
      return await flush(next);
    }
    saving = null;
    return true;
  };
  return async (collection: CartCollection) => {
    if (stopped) {
      return false;
    }
    if (saving) {
      pending = collection;
      return await saving;
    }
    saving = flush(collection);
    return await saving;
  };
};

const guestMarker = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ merge: Schema.String.check(Schema.isUUID()) })),
);
/** Keep the attempt on the single guest draft until the owner acknowledges it, including a lost response. */
const mergeAttempt = (local: Storage | null, key: string, guest: CartState) => {
  const previous = guestMarker(local?.getItem(key));
  if (Option.isSome(previous)) {
    return previous.value.merge;
  }
  const merge = crypto.randomUUID();
  local?.setItem(key, JSON.stringify({ ...guest, merge }));
  return merge;
};

type Snapshot = typeof CartSnapshotSchema.Type;

const pendingQuotes = new WeakMap<Snapshot, PendingQuote>();

const readSnapshot = async (signal: AbortSignal, request = readCartText(signal)) => {
  const response = await request;
  if (!response || signal.aborted) {
    return null;
  }
  const decoded = decodeSnapshot(response.snapshot);
  if (Option.isNone(decoded)) {
    return null;
  }
  if (response.quote) {
    pendingQuotes.set(decoded.value, response.quote);
  }
  return decoded.value;
};

/** No second line means no verdict. A broken or invalid answer must never confirm a price. */
const readVerdict = async (pending: PendingQuote): Promise<Quote | "failed" | null> => {
  const text = await pending.text;
  if (text === "") {
    return null;
  }
  if (text === null) {
    return "failed";
  }
  try {
    const quote: unknown = JSON.parse(text);
    return isCartQuote(quote) ? quote : "failed";
  } catch {
    return "failed";
  }
};

interface OpeningQuote {
  readonly cart: CartState;
  readonly choice: CheckoutChoice;
  readonly pending: PendingQuote;
}
let openingQuote: OpeningQuote | null = null;

/** The verdict already on its way for exactly this cart, delivery and payment; null when the page has to ask. */
export const openingQuoteFor = (cart: CartState, { deliveryId, paymentMethodId }: CheckoutChoice) =>
  openingQuote !== null &&
  openingQuote.cart === cart &&
  openingQuote.choice.deliveryId === deliveryId &&
  openingQuote.choice.paymentMethodId === paymentMethodId &&
  (openingQuote.pending.answeredAt === undefined ||
    performance.now() - openingQuote.pending.answeredAt < OPENING_QUOTE_MS)
    ? { answer: readVerdict(openingQuote.pending) }
    : null;
/** The page has taken the verdict: the next check asks the owner again. */
export const closeOpeningQuote = () => {
  openingQuote = null;
};

// One document has one market. Overlap the two independently authorized reads on document load and sign-in,
// but never merge, show or write a draft before the header proves the same customer.
let preparedRead: ReturnType<typeof readSnapshot> | null = null;

// The edge obtains this id from fresh portal admission, never from browser storage or a caller.
// A successful cart read can therefore also answer the header's signed-in question.
export const admitFromCart = async (signal: AbortSignal) => {
  const pending = readSnapshot(signal);
  preparedRead = pending;
  const snapshot = await pending;
  if (signal.aborted) {
    if (preparedRead === pending) {
      preparedRead = null;
    }
    return null;
  }
  signal.addEventListener(
    "abort",
    () => {
      if (preparedRead === pending) {
        preparedRead = null;
      }
    },
    { once: true },
  );
  return snapshot?.customerAccountId ?? null;
};

export const prepareAccountCarts = (
  { accountId, signal }: { accountId: Promise<string | null>; signal: AbortSignal },
  opening?: ReturnType<typeof readCartText>,
) => {
  const read = async () => {
    try {
      const [id, snapshot] = await Promise.all([accountId, readSnapshot(signal, opening)]);
      return !signal.aborted && snapshot?.customerAccountId === id ? snapshot : null;
    } catch {
      return null;
    }
  };
  const pending = read();
  preparedRead = pending;
  signal.addEventListener(
    "abort",
    () => {
      if (preparedRead === pending) {
        preparedRead = null;
      }
    },
    { once: true },
  );
};

export const loadAccountCarts = async (
  signal: AbortSignal,
  guest: CartState,
  names: DefaultCartNames,
  failed: () => void,
  local: Storage | null,
  key: string,
  backorders = false,
) => {
  const pending = preparedRead;
  preparedRead = null;
  const snapshot = await (pending ?? readSnapshot(signal));
  if (!snapshot || signal.aborted) {
    return null;
  }
  const merge = guest.lines.length > 0 ? mergeAttempt(local, key, guest) : undefined;
  const last = snapshot.collection?.lastGuestMerge;
  const write = cartWriter(snapshot, merge ?? last, failed);
  let collection: CartCollection =
    snapshot.collection === undefined
      ? createCartCollection(createEmptyCart(), names)
      : {
          activeCartId: snapshot.collection.activeCartId,
          carts: snapshot.collection.carts.map((entry) => ({
            ...entry,
            cart: { lines: [...entry.cart.lines], version: 3 },
          })),
        };
  if (merge !== undefined && merge !== last) {
    const active = collection.carts.find((entry) => entry.id === collection.activeCartId);
    if (!active) {
      return null;
    }
    const merged = combineCarts(active.cart, guest.lines, backorders);
    // A full cart or a duplicate custom cut must not strand a guest's selections.
    if (merged) {
      collection = snapshotCartCollection(collection, merged);
    } else {
      const id = crypto.randomUUID();
      collection = {
        activeCartId: id,
        carts: [
          ...collection.carts,
          { cart: guest, id, name: `${names.default} (${id.slice(0, 6)})` },
        ],
      };
    }
    if (!(await write(collection))) {
      return null;
    }
  }
  const pendingQuote = pendingQuotes.get(snapshot);
  const active = collection.carts.find((entry) => entry.id === collection.activeCartId);
  // The verdict is for the saved cart: a guest's lines merged into it, or a cart created here, are checked anew.
  if (
    pendingQuote !== undefined &&
    active !== undefined &&
    snapshot.collection !== undefined &&
    (merge === undefined || merge === last)
  ) {
    openingQuote = {
      cart: active.cart,
      choice: pendingQuote.choices[active.id] ?? NO_CHOICE,
      pending: pendingQuote,
    };
  }
  return { collection, write };
};
