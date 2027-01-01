import path from "node:path";
import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";

// Extra https image hosts an OntOS admin may use (comma-separated). Must match the server env at build AND start;
// src/ontos/catalog-projection.ts replaces images from any other host with the honest placeholder.
const extraImageHosts = (process.env.STOREFRONT_IMAGE_HOSTS ?? "")
  .split(",")
  .map((host) => host.trim())
  .filter(Boolean);

// The one declared source of the deployed revision is ONTOS_SOURCE_REVISION, which scripts/zerops/build-storefront.sh
// sets to the release commit for every artifact (the DEV deploy and the STABLE deploy both run it). `next build` has no
// other source and fails without it; `next dev`, typegen and the tests do not produce an artifact, so they carry their
// mode instead.
// `next typegen` also loads the config with PHASE_PRODUCTION_BUILD; only `next build` produces a production artifact
// and sets the next-build process title before loading the config.
const isProductionBuild = (phase: string) =>
  phase === PHASE_PRODUCTION_BUILD && process.title.startsWith("next-build");

// Importing a contract module only declares schemas. The packages do not say so, so webpack would keep a whole module
// graph for one import: an order schema brought the BFF client into every page.
const declarationOnlyModules =
  /[\\/]packages[\\/](?:core-runtime|merchandise-storefront-contracts|pricing-contracts|shared-contracts)[\\/]src[\\/]/u;

interface ModuleRules {
  module: { rules: { sideEffects: boolean; test: RegExp }[] };
}

const sourceRevisionFor = (phase: string) => {
  if (isProductionBuild(phase)) {
    const revision = process.env.ONTOS_SOURCE_REVISION;
    if (!revision || !/^[a-f0-9]{40}$/u.test(revision)) {
      throw new Error(
        "ONTOS_SOURCE_REVISION must be the 40-character release commit for a production build",
      );
    }
    return revision;
  }
  return process.env.ONTOS_SOURCE_REVISION ?? process.env.NODE_ENV ?? "development";
};

// Zerops runs the storefront as a plain Node server from the self-contained standalone bundle
// (.next/standalone/akros-storefront/server.js).
export default function akrosStorefrontConfig(phase: string): NextConfig {
  const nextConfig: NextConfig = {
    agentRules: false,
    env: {
      ONTOS_SOURCE_REVISION: sourceRevisionFor(phase),
    },
    images: {
      // Include card widths below Next's default 640px floor for responsive grids.
      deviceSizes: [192, 256, 384, 480, 640, 750, 960, 1200, 1440, 1920],
      formats: ["image/webp"],
      imageSizes: [16, 32, 48, 64, 96, 128, 160],
      maximumRedirects: 0,
      remotePatterns: [
        {
          hostname: "www.akros.cz",
          pathname: "/data/**",
          protocol: "https",
        },
        ...extraImageHosts.map((hostname) => ({
          hostname,
          pathname: "/**",
          protocol: "https" as const,
        })),
      ],
    },
    output: "standalone",
    // Sharp loads the WASM binary by computed filename, which Next's dependency tracer cannot see.
    // Keep the JS codec and its WASM payload, not the build machine's native glibc addons (Zerops uses musl).
    outputFileTracingExcludes: {
      "*": [
        "**/node_modules/.pnpm/{webpack,minimizer-webpack-plugin,cssnano*,postcss-*,clean-css,csso,css-tree,html-minifier-terser,terser,svgo,sass,lightningcss*,esbuild,@esbuild+*,@swc+core*,@next+swc-*,@img+sharp-linux*,@img+sharp-darwin*,@img+sharp-libvips-*}@*/**",
      ],
    },
    outputFileTracingIncludes: {
      "/*": ["../node_modules/.pnpm/@img+sharp-wasm32@*/node_modules/@img/sharp-wasm32/lib/*.wasm"],
    },
    // Preserve loopback IP origins so the exact-origin request guard matches the browser.
    skipProxyUrlNormalize: true,
    // src/proxy.ts removes a trailing slash itself, in the same redirect that moves the address.
    skipTrailingSlashRedirect: true,
    // pnpm resolves dependencies through the workspace virtual store above this app.
    outputFileTracingRoot: path.resolve(process.cwd(), ".."),
    reactStrictMode: true,
    // The owner supplies current catalogue state. Do not retain it across visits in the client router.
    experimental: { staleTimes: { dynamic: 0, static: 0 } },
    async headers() {
      return [
        {
          headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" }],
          source: "/:path*",
        },
        // Files in public/ keep their names when they change, so an hour without asking again, then a background check.
        {
          headers: [
            { key: "Cache-Control", value: "public, max-age=3600, stale-while-revalidate=86400" },
          ],
          source: "/:directory(akros|sroubshop|storefront)/:path*",
        },
      ];
    },
    async rewrites() {
      return [
        {
          destination: "/kategorie/nerezovy-spojovaci-material",
          source: "/nerezovy-spojovaci-material",
        },
        { destination: "/kategorie/srouby", source: "/srouby" },
        { destination: "/kategorie/matice", source: "/matice" },
        { destination: "/kategorie/podlozky", source: "/podlozky" },
        { destination: "/kategorie/zavitove-tyce-a-svorniky", source: "/zavitove-tyce" },
        { destination: "/kategorie/kotevni-technikalepidla", source: "/kotevni-technika" },
        { destination: "/kategorie/lanaretezypantyjachtdopln", source: "/retezy-a-lana" },
        { destination: "/kategorie/sady-a-sortimenty", source: "/sady-a-sortimenty" },
        { destination: "/kategorie/naradi-a-prislusenstvi", source: "/naradi-a-prislusenstvi" },
        {
          destination: "/produkt/srouby-se-sestihrannou-hlavou-din-933-a2",
          source: "/srouby-se-sestihrannou-hlavou-din-933-a2",
        },
        {
          destination: "/produkt/vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2",
          source: "/produkt/vrut-univerzalni-se-zapustnou-hlavou",
        },
        {
          destination: "/produkt/matice-sestihranne-0-8-d-din-934-a2?variant=10093400080000",
          source: "/matice-sestihranna-m8-din-934-a2",
        },
      ];
    },
    webpack: (config: ModuleRules, { isServer }) => {
      if (!isServer) {
        config.module.rules.push({ sideEffects: false, test: declarationOnlyModules });
      }
      return config;
    },
  };

  return nextConfig;
}
