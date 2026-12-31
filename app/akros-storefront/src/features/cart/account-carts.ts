import { CartSnapshotSchema } from "@app/merchandise-storefront-contracts/storefront-order";
import { Option, Schema } from "effect";
import { encodeChoices, NO_CHOICE, OPENING_QUOTE_HEADER } from "@/lib/opening-quote";
import type { CheckoutChoice } from "@/lib/opening-quote";
import { isCartQuote } from "@/ontos/cart-quote";
import type { Quote } from "@/ontos/cart-quote";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { combineCarts, createCartCollection, snapshotCartCollection } from "./cart-collection";
import type { CartCollection, DefaultCartNames } from "./cart-collection";
import { createEmptyCart } from "./cart-state";
import type { CartState } from "./cart-state";

const endpoint = "/api/ontos/carts";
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
      const response = await fetch(endpoint, {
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

const checkoutDraftPrefix = "sf-checkout-v2";
const decodeChoice = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      draft: Schema.Struct({ deliveryId: Schema.String, paymentMethodId: Schema.String }),
    }),
  ),
);
/** What the shopper chose in this tab, by cart id (the last part of the checkout draft's key). */
const storedChoices = () => {
  const choices: Record<string, CheckoutChoice> = {};
  try {
    for (const [key, value] of Object.entries(window.sessionStorage)) {
      const choice = key.startsWith(checkoutDraftPrefix)
        ? Option.getOrUndefined(decodeChoice(value))?.draft
        : undefined;
      if (choice !== undefined && (choice.deliveryId !== "" || choice.paymentMethodId !== "")) {
        choices[key.slice(key.lastIndexOf(":") + 1)] = choice;
      }
    }
  } catch {
    // Without tab storage the checkout starts without a choice as well.
  }
  return choices;
};

/** The owner's verdict, "failed" when it could not be reached, null when the answer brought none. */
type OpeningAnswer = Quote | "failed" | null;
/** The verdict that travels behind a snapshot, and the choices it was asked for. */
interface PendingQuote {
  readonly answer: Promise<OpeningAnswer>;
  readonly choices: Readonly<Record<string, CheckoutChoice>>;
}
const pendingQuotes = new WeakMap<Snapshot, PendingQuote>();

/** The first line now, the rest when it arrives. */
const readLines = async (body: ReadableStream<Uint8Array>) => {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const readUntil = async (ended: () => boolean): Promise<void> => {
    if (ended()) {
      return;
    }
    const { done, value } = await reader.read();
    if (!done) {
      text += decoder.decode(value, { stream: true });
      await readUntil(ended);
    }
  };
  await readUntil(() => text.includes("\n"));
  const [first = ""] = text.split("\n", 1);
  const rest = async () => {
    await readUntil(() => false);
    return text.slice(first.length + 1);
  };
  return { first, rest };
};

const readSnapshot = async (signal: AbortSignal) => {
  // Only the document of a cart page asks for the verdict too, and only once: later checks have a cart to send.
  const choices = document.body.dataset.sfCartQuote === undefined ? undefined : storedChoices();
  delete document.body.dataset.sfCartQuote;
  const response = await fetch(endpoint, {
    cache: "no-store",
    headers: {
      ...marketRequestHeaders(),
      ...(choices !== undefined && { [OPENING_QUOTE_HEADER]: encodeChoices(choices) }),
    },
    signal,
  });
  if (!response.ok) {
    return null;
  }
  const lines =
    choices === undefined || response.body === null ? null : await readLines(response.body);
  const decoded = decodeSnapshot(lines === null ? await response.text() : lines.first);
  if (Option.isNone(decoded) || signal.aborted) {
    return null;
  }
  const snapshot = decoded.value;
  if (choices !== undefined && lines !== null) {
    const read = async (): Promise<OpeningAnswer> => {
      const text = await lines.rest();
      if (text === "") {
        return null;
      }
      const quote: unknown = JSON.parse(text);
      return isCartQuote(quote) ? quote : "failed";
    };
    const answer = read();
    // Observed where it is used; a page that never uses it has nothing to report.
    void Promise.allSettled([answer]);
    pendingQuotes.set(snapshot, { answer, choices });
  }
  return snapshot;
};

/** How long an arrived verdict still speaks for the moment the page asks for it. */
const OPENING_QUOTE_MS = 5000;
interface OpeningQuote {
  readonly answer: Promise<OpeningAnswer>;
  answeredAt?: number;
  readonly cart: CartState;
  readonly choice: CheckoutChoice;
}
let openingQuote: OpeningQuote | null = null;

const openWith = (cart: CartState, cartId: string, { answer, choices }: PendingQuote) => {
  const opening: OpeningQuote = { answer, cart, choice: choices[cartId] ?? NO_CHOICE };
  openingQuote = opening;
  const settle = async () => {
    await Promise.allSettled([answer]);
    opening.answeredAt = performance.now();
  };
  void settle();
};

/** The verdict already on its way for exactly this cart, delivery and payment; null when the page has to ask. */
export const openingQuoteFor = (cart: CartState, { deliveryId, paymentMethodId }: CheckoutChoice) =>
  openingQuote !== null &&
  openingQuote.cart === cart &&
  openingQuote.choice.deliveryId === deliveryId &&
  openingQuote.choice.paymentMethodId === paymentMethodId &&
  (openingQuote.answeredAt === undefined ||
    performance.now() - openingQuote.answeredAt < OPENING_QUOTE_MS)
    ? openingQuote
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
  const read = async () => {
    try {
      return await readSnapshot(signal);
    } catch {
      return null;
    }
  };
  const pending = read();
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

export const prepareAccountCarts = ({
  accountId,
  signal,
}: {
  accountId: Promise<string | null>;
  signal: AbortSignal;
}) => {
  const read = async () => {
    try {
      const [id, snapshot] = await Promise.all([accountId, readSnapshot(signal)]);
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

/** The cookie decides whose carts are read: "other" when they are not the ones of the customer the header knows. */
const takeSnapshot = async (signal: AbortSignal, owner: string) => {
  const pending = preparedRead;
  preparedRead = null;
  const snapshot = await (pending ?? readSnapshot(signal));
  if (!snapshot || signal.aborted) {
    return null;
  }
  return owner === "" || snapshot.customerAccountId === owner ? snapshot : "other";
};

export const loadAccountCarts = async (
  signal: AbortSignal,
  guest: CartState,
  names: DefaultCartNames,
  failed: () => void,
  local: Storage | null,
  key: string,
  backorders = false,
  owner = "",
) => {
  const snapshot = await takeSnapshot(signal, owner);
  if (snapshot === null || snapshot === "other") {
    return snapshot;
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
    openWith(active.cart, active.id, pendingQuote);
  }
  return { collection, write };
};
