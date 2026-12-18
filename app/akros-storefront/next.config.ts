import path from "node:path";
import type { NextConfig } from "next";

// Extra https image hosts an OntOS admin may use (comma-separated). Must match the server env at build AND start;
// src/ontos/catalog-projection.ts replaces images from any other host with the honest placeholder.
const extraImageHosts = (process.env.STOREFRONT_IMAGE_HOSTS ?? "")
  .split(",")
  .map((host) => host.trim())
  .filter(Boolean);

// Zerops runs the storefront as a plain Node server from the self-contained standalone bundle
// (.next/standalone/akros-storefront/server.js). The server serves image URLs as is.
const nextConfig: NextConfig = {
  agentRules: false,
  env: {
    ONTOS_SOURCE_REVISION: process.env.ONTOS_SOURCE_REVISION ?? process.env.GITHUB_SHA ?? "unknown",
  },
  output: "standalone",
  // Build-only tooling the workspace hoists next to Next.js; the server never loads it. Native
  // binaries (@next/swc, sharp) also stay out: the runner builds on glibc, Zerops runs musl.
  outputFileTracingExcludes: {
    "*": [
      "**/node_modules/.pnpm/{webpack,minimizer-webpack-plugin,cssnano*,postcss-*,clean-css,csso,css-tree,html-minifier-terser,terser,svgo,sass,lightningcss*,esbuild,@esbuild+*,@swc+core*,@next+swc-*,sharp,@img+*}@*/**",
    ],
  },
  // Preserve loopback IP origins so the exact-origin request guard matches the browser.
  images: {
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
    unoptimized: true,
  },
  skipProxyUrlNormalize: true,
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
};

export default nextConfig;
