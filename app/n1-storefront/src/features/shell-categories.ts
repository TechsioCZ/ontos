"use client";

import { createContext } from "react";
import type { CatalogModel } from "@/ontos/catalog-model";

export const ShellCategories = createContext<Readonly<CatalogModel["categories"]>>([]);
