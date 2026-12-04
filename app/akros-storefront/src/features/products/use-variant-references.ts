"use client";

import { useState, useSyncExternalStore } from "react";
import {
  parseVariantReferences,
  replaceProductReferences,
} from "@/features/products/variant-references";
import type { ProductVariantReference } from "@/features/products/variant-references";

const changedEvent = "sf-variant-references-changed";
const unavailable = "storage-unavailable";
type Snapshot = string | null | undefined;

const getServerSnapshot = (): Snapshot => undefined;

export const replaceStoredProductReferences = (
  storageKey: string,
  productId: string,
  selected: ProductVariantReference[],
) => {
  const current = parseVariantReferences(localStorage.getItem(storageKey));
  localStorage.setItem(
    storageKey,
    JSON.stringify(replaceProductReferences(current, productId, selected)),
  );
  window.dispatchEvent(new CustomEvent(changedEvent, { detail: storageKey }));
};

const createStorageSource = (storageKey: string) => ({
  getSnapshot: (): Snapshot => {
    try {
      return localStorage.getItem(storageKey);
    } catch {
      return unavailable;
    }
  },
  storageKey,
  subscribe: (notify: () => void) => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) {
        notify();
      }
    };
    const onChange = (event: Event) => {
      if (
        Object.prototype.isPrototypeOf.call(CustomEvent.prototype, event) &&
        "detail" in event &&
        event.detail === storageKey
      ) {
        notify();
      }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(changedEvent, onChange);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(changedEvent, onChange);
    };
  },
});

export const useVariantReferences = (storageKey: string) => {
  const [source, setSource] = useState(() => createStorageSource(storageKey));
  let currentSource = source;
  if (source.storageKey !== storageKey) {
    currentSource = createStorageSource(storageKey);
    setSource(currentSource);
  }
  const snapshot = useSyncExternalStore(
    currentSource.subscribe,
    currentSource.getSnapshot,
    getServerSnapshot,
  );
  const [parsed, setParsed] = useState(() => ({
    references: parseVariantReferences(snapshot),
    snapshot,
  }));
  let currentParsed = parsed;
  if (parsed.snapshot !== snapshot) {
    currentParsed = { references: parseVariantReferences(snapshot), snapshot };
    setParsed(currentParsed);
  }
  return {
    available: snapshot !== unavailable,
    ready: snapshot !== undefined,
    references: currentParsed.references,
  };
};
