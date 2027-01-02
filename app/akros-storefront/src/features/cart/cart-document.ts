import { Option, Schema } from "effect";
import { encodeChoices, OPENING_QUOTE_HEADER } from "@/lib/opening-quote";
import type { CheckoutChoice } from "@/lib/opening-quote";
import { sameStaffSession } from "@/lib/staff-session";
import { marketRequestHeaders } from "@/ontos/market-locale";

// The pre-hydration entry only reads the wire format. React and the cart domain stay in the app bundle.
export const CARTS_ENDPOINT = "/api/ontos/carts";
export const OPENING_QUOTE_MS = 5000;

export const readAccountText = async (signal: AbortSignal) => {
  try {
    const response = await fetch("/api/ontos/account", { cache: "no-store", signal });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
};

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

export interface PendingQuote {
  readonly answeredAt: number | undefined;
  readonly choices: Readonly<Record<string, CheckoutChoice>>;
  readonly text: Promise<string | null>;
}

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

export const readCartText = async (signal: AbortSignal, withQuote = false) => {
  try {
    const choices = withQuote ? storedChoices() : undefined;
    const response = await fetch(CARTS_ENDPOINT, {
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
    if (!choices || !response.body) {
      return { quote: null, snapshot: await response.text() };
    }
    const { first, rest } = await readLines(response.body);
    // Drain both lines immediately: hydration and admission must not extend the verdict's lifetime.
    let answeredAt: number | undefined;
    const verdict = async () => {
      try {
        return await rest();
      } catch {
        return null;
      } finally {
        answeredAt = performance.now();
      }
    };
    const quote: PendingQuote = {
      get answeredAt() {
        return answeredAt;
      },
      choices,
      text: verdict(),
    };
    return { quote, snapshot: first };
  } catch {
    return null;
  }
};

// These are reads, not an admission. Nothing is published or merged before the first subscription.
const openCart = () => {
  const controller = new AbortController();
  return {
    carts: readCartText(controller.signal, true),
    controller,
    session: readAccountText(controller.signal),
    started: performance.now(),
  };
};
let opening: ReturnType<typeof openCart> | null = null;
export const discardOpening = () => {
  if (!opening) {
    return;
  }
  window.removeEventListener("pagehide", discardOpening);
  opening.controller.abort();
  opening = null;
};
export const startCartDocument = () => {
  if (document.body?.dataset.sfCartQuote !== undefined && !opening && sameStaffSession()) {
    opening = openCart();
    window.addEventListener("pagehide", discardOpening, { once: true });
  }
};

export const takeOpening = () => {
  const pending = opening;
  if (pending && performance.now() - pending.started < OPENING_QUOTE_MS && sameStaffSession()) {
    window.removeEventListener("pagehide", discardOpening);
    opening = null;
    return pending;
  }
  // A suspended document must not apply an old account or quote on resume.
  discardOpening();
  return openCart();
};
