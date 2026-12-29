import { fileURLToPath } from "node:url";

import { defineConfig } from "@rstest/core";
import type { ProjectConfig } from "@rstest/core";

// Next’s unbundled router loads its own published, compiled RSC runtime by package name.
process.env.NODE_PATH = fileURLToPath(new URL("node_modules/next/dist/compiled", import.meta.url));

process.env.TURBOPACK = "1";

const nodeTests = [
  "tests/component/blog-articles.test.tsx",
  "tests/component/category-content-preservation.test.tsx",
  "tests/component/ontos-catalog-pages.test.tsx",
  "tests/component/ontos-product-news-pages.test.tsx",
  "tests/component/product-detail-page.test.tsx",
  "tests/unit/address-suggestions-route.test.ts",
  "tests/unit/b2b-host.test.ts",
  "tests/unit/company-account.test.ts",
  "tests/unit/retail-consents.test.ts",
  "tests/unit/cart-import-route.test.ts",
  "tests/unit/comgate-payment.test.ts",
  "tests/unit/credential-url.test.ts",
  "tests/unit/customer-address-book.test.ts",
  "tests/unit/customer-consent.test.ts",
  "tests/unit/customer-invoices.test.ts",
  "tests/unit/customer-profile.test.ts",
  "tests/unit/enrollment-progress-route.test.ts",
  "tests/unit/feed-cache.test.ts",
  "tests/unit/feeds.test.ts",
  "tests/unit/http-fixture.test.ts",
  "tests/unit/live-changes.test.ts",
  "tests/unit/market-proxy.test.ts",
  "tests/unit/next-origin.test.ts",
  "tests/unit/ontos-account-route.test.ts",
  "tests/unit/ontos-comgate-payment-route.test.ts",
  "tests/unit/ontos-connection-diagnostics.test.ts",
  "tests/unit/ontos-customer-prices.test.ts",
  "tests/unit/ontos-gateway-bounds.test.ts",
  "tests/unit/ontos-gateway-diagnostics.test.ts",
  "tests/unit/ontos-gateway.test.ts",
  "tests/unit/ontos-mock-payment.test.ts",
  "tests/unit/ontos-order-document-route.test.ts",
  "tests/unit/ontos-order-emails-route.test.ts",
  "tests/unit/ontos-order-route.test.ts",
  "tests/unit/ontos-order-status.test.ts",
  "tests/unit/ontos-password-reset-route.test.ts",
  "tests/unit/ontos-payment-start-route.test.ts",
  "tests/unit/ontos-search-route.test.ts",
  "tests/unit/order-model.test.ts",
  "tests/unit/reorder.test.ts",
  "tests/unit/route-paths.test.ts",
  "tests/unit/theme-preview-css.test.ts",
  "tests/unit/theme-preview-proxy.test.ts",
  "tests/unit/theme-preview.test.ts",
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
    { ...project, include: nodeTests, name: "node", testEnvironment: "node" },
    {
      ...project,
      include: jsdomTests,
      name: "jsdom",
      testEnvironment: { name: "jsdom", prebundle: false },
    },
    {
      ...project,
      exclude: [...nodeTests, ...jsdomTests],
      include: ["tests/**/*.test.{ts,tsx}"],
      name: "happy-dom",
      testEnvironment: { name: "happy-dom", prebundle: false },
    },
  ],
  root: fileURLToPath(new URL("..", import.meta.url)),
});
