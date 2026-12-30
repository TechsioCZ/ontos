import { CartSnapshotSchema } from "@app/merchandise-storefront-contracts/storefront-order";
import { Option, Schema } from "effect";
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

const readSnapshot = async (signal: AbortSignal) => {
  const response = await fetch(endpoint, {
    cache: "no-store",
    headers: marketRequestHeaders(),
    signal,
  });
  if (!response.ok) {
    return null;
  }
  const decoded = decodeSnapshot(await response.text());
  if (Option.isNone(decoded) || signal.aborted) {
    return null;
  }
  return decoded.value;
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
  return { collection, write };
};
