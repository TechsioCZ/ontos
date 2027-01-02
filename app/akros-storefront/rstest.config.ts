import { fileURLToPath } from "node:url";

import { defineConfig } from "@rstest/core";
import type { ProjectConfig } from "@rstest/core";

// Next’s unbundled router loads its own published, compiled RSC runtime by package name.
process.env.NODE_PATH = fileURLToPath(new URL("node_modules/next/dist/compiled", import.meta.url));

process.env.TURBOPACK = "1";

// Plain .ts tests run in Node; .tsx gets a browser unless it renders a server page.
const serverPages = [
  "tests/component/account-profile-stream.test.tsx",
  "tests/component/blog-articles.test.tsx",
  "tests/component/boot-landing-records.test.tsx",
  "tests/component/boot-landing.test.tsx",
  "tests/component/category-content-preservation.test.tsx",
  "tests/component/customer-price-outage.test.tsx",
  "tests/component/homepage-sections.test.tsx",
  "tests/component/ontos-catalog-pages.test.tsx",
  "tests/component/ontos-product-news-pages.test.tsx",
  "tests/component/product-detail-page.test.tsx",
  "tests/component/search-results-page.test.tsx",
];
// These units use happy-dom's browser controls, document or XML parser (also via readCartXlsx).
const browserUnits = [
  "tests/unit/cart-file.test.ts",
  "tests/unit/cart-import.test.ts",
  "tests/unit/cart-xlsx.test.ts",
  "tests/unit/company-memberships.test.ts",
  "tests/unit/market-selection.test.ts",
  "tests/unit/ontos-catalog-server.test.ts",
  "tests/unit/ontos-inquiry-route.test.ts",
  "tests/unit/ontos-market-denial.test.ts",
  "tests/unit/ontos-owner-issues.test.ts",
  "tests/unit/ontos-quote-weight.test.ts",
  "tests/unit/ontos-quote.test.ts",
  "tests/unit/ontos-search-request.test.ts",
  "tests/unit/ontos-shell-fetch.test.ts",
  "tests/unit/ontos-warehouse-stock.test.ts",
  "tests/unit/owner-prices.test.ts",
  "tests/unit/owner-products-groups.test.ts",
  "tests/unit/owner-products.test.ts",
  "tests/unit/owner-stock.test.ts",
  "tests/unit/smart-address.test.ts",
  "tests/unit/storefront-load.test.ts",
];
const jsdomTests = [
  "tests/component/favorites-store.test.tsx",
  "tests/unit/theme-preview-layout.test.tsx",
];

const root = import.meta.dirname;

const project = {
  output: { bundleDependencies: false },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("src", import.meta.url)),
      // Keep ESM context imports on the same native context instances as Next's require hook.
      "next/dist/shared/lib/app-router-context.shared-runtime": fileURLToPath(
        new URL(
          "node_modules/next/dist/server/route-modules/pages/vendored/contexts/app-router-context.js",
          import.meta.url,
        ),
      ),
      "next/dist/shared/lib/hooks-client-context.shared-runtime": fileURLToPath(
        new URL(
          "node_modules/next/dist/server/route-modules/pages/vendored/contexts/hooks-client-context.js",
          import.meta.url,
        ),
      ),
      // Route-handler tests run outside Next's server-only module substitution.
      "server-only": fileURLToPath(
        new URL("node_modules/next/dist/compiled/server-only/empty.js", import.meta.url),
      ),
    },
  },
  root,
  setupFiles: ["./tests/setup-match-media.ts", "./tests/setup-fresh-reads.ts"],
  tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
} satisfies ProjectConfig;

export default defineConfig({
  // Build from the workspace: Next’s PostCSS plugin tuples are not Rsbuild configuration.
  // Each test project still resolves its setup, dependencies and files from the storefront.
  pool: { maxWorkers: 1 },
  projects: [
    {
      ...project,
      exclude: browserUnits,
      include: ["tests/**/*.test.ts", ...serverPages],
      name: "node",
      testEnvironment: "node",
    },
    {
      ...project,
      include: jsdomTests,
      name: "jsdom",
      testEnvironment: { name: "jsdom", prebundle: false },
    },
    {
      ...project,
      exclude: [...serverPages, ...jsdomTests],
      include: ["tests/**/*.test.tsx", ...browserUnits],
      name: "happy-dom",
      testEnvironment: { name: "happy-dom", prebundle: false },
    },
  ],
  root: fileURLToPath(new URL("..", import.meta.url)),
});
