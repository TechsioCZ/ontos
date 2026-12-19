import path from "node:path";
import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";

// The one declared source of the deployed revision is ONTOS_SOURCE_REVISION, which scripts/zerops/build-storefront.sh
// sets to the release commit for every artifact (the DEV deploy and the STABLE deploy both run it). `next build` has no
// other source and fails without it; `next dev`, typegen and the tests do not produce an artifact, so they carry their
// mode instead.
// `next typegen` also loads the config with PHASE_PRODUCTION_BUILD; only `next build` produces a production artifact
// and sets the next-build process title before loading the config.
const isProductionBuild = (phase: string) =>
  phase === PHASE_PRODUCTION_BUILD && process.title.startsWith("next-build");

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

export default function n1StorefrontConfig(phase: string): NextConfig {
  const config: NextConfig = {
    agentRules: false,
    env: {
      ONTOS_SOURCE_REVISION: sourceRevisionFor(phase),
    },
    experimental: {
      dynamicOnHover: true,
      staleTimes: { dynamic: 30, static: 30 },
      // Compile only the core-runtime modules N1's platform contracts use. Without this, the root and enforcement
      // barrels pull the SpiceDB/gRPC client and about 600 other server-only modules into the server build.
      optimizePackageImports: ["@app/core-runtime", "@app/core-runtime/access/enforcement"],
    },
    async headers() {
      return [
        {
          headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" }],
          source: "/:path*",
        },
      ];
    },
    images: { unoptimized: true },
    output: "standalone",
    // Kept out of the standalone server. The server never loads build-only tooling (same list as the
    // AKROS storefront, plus the type checkers and the test runner), and webpack compiles every
    // @app/* module N1 imports into .next/server, so workspace sources are never read at runtime.
    // Native binaries (@next/swc, sharp) also stay out: the runner builds on glibc, Zerops runs musl.
    outputFileTracingExcludes: {
      "*": [
        "**/node_modules/.pnpm/{webpack,minimizer-webpack-plugin,cssnano*,postcss-*,clean-css,csso,css-tree,html-minifier-terser,terser,svgo,sass,lightningcss*,esbuild,@esbuild+*,@swc+core*,@next+swc-*,sharp,@img+*,typescript,@typescript+*,tsrs,@tsrs+*,@effect+tsgo*,tailwindcss,@tailwindcss+*,@rstest+*,oxlint*,@oxlint+*,oxfmt*}@*/**",
        "{apps,verticals,packages}/*/{src,shared,server,api,scripts,tests,locales}/**",
      ],
    },
    // pnpm resolves dependencies through the workspace virtual store above this app.
    outputFileTracingRoot: path.resolve(process.cwd(), ".."),
    reactStrictMode: true,
    // `pnpm --filter n1-storefront typecheck` checks the types in CI; the build only compiles.
    typescript: { ignoreBuildErrors: true },
  };

  return config;
}
