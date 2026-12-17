"use client";

import { useState } from "react";

/**
 * Whether the shopper typed more than the stock allows. It stays set while the field clamps the typed value to the
 * maximum on blur, so the shopper learns why the number changed; any other edit clears it.
 */
export const useStockLimit = (maximum: number) => {
  const [limited, setLimited] = useState(false);
  const track = (quantity: number) =>
    setLimited((wasLimited) => quantity > maximum || (wasLimited && quantity === maximum));
  return [limited, track] as const;
};
