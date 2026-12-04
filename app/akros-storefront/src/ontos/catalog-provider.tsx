"use client";
import { createContext, useContext, useState } from "react";
import type { ReactNode } from "react";
import { createCatalog } from "./catalog-model";
import type { CatalogCategory } from "@/ontos/catalog-types";
import type { CatalogSnapshot } from "./catalog-server";
import { useDictionary } from "./market-context";

const Context = createContext<CatalogSnapshot | null>(null);

const mergeBranch = (parent: CatalogSnapshot | null, categories: CatalogCategory[]) => {
  if (!parent || categories.length === 0) {
    return parent;
  }
  const known = new Set(parent.categories.categories.map((category) => category.id));
  return {
    ...parent,
    categories: {
      ...parent.categories,
      categories: [
        ...parent.categories.categories,
        ...categories.filter((category) => !known.has(category.id)),
      ],
    },
  };
};

export const CatalogProvider = ({
  children,
  snapshot,
}: {
  children: ReactNode;
  snapshot: CatalogSnapshot;
}) => {
  const dictionary = useDictionary();
  return (
    <Context.Provider value={snapshot}>
      <p className="bg-base-dark p-2 text-center text-sm text-base-light" role="note">
        {dictionary.demoBanner}
      </p>
      {children}
    </Context.Provider>
  );
};
/** Adds one active category branch (trail + children) to the slim layout navigation. */
export const CatalogBranchProvider = ({
  categories,
  children,
}: {
  categories: CatalogCategory[];
  children: ReactNode;
}) => {
  const parent = useContext(Context);
  const [branch, setBranch] = useState(() => ({
    categories,
    parent,
    value: mergeBranch(parent, categories),
  }));
  if (branch.parent !== parent || branch.categories !== categories) {
    setBranch({ categories, parent, value: mergeBranch(parent, categories) });
  }
  return <Context.Provider value={branch.value}>{children}</Context.Provider>;
};
export const useCatalog = () => {
  const snapshot = useContext(Context);
  if (!snapshot) {
    throw new Error("CatalogProvider missing");
  }
  const [catalog, setCatalog] = useState(() => ({
    snapshot,
    value: createCatalog(snapshot.catalog, snapshot.categories),
  }));
  if (catalog.snapshot !== snapshot) {
    const value = createCatalog(snapshot.catalog, snapshot.categories);
    setCatalog({ snapshot, value });
    return value;
  }
  return catalog.value;
};
