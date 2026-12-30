// The UI kit registers every component it ships with Tailwind and declares every design token. The shop uses about
// half of them, and its one stylesheet blocks the first paint of every page. This plugin keeps what the shop can render:
// - before Tailwind (`Once`), kit modules that no shop file imports leave Tailwind's sources;
// - after Tailwind (`OnceExit`), tokens nothing reads, scheme copies of root tokens and the unused player styles go.
// The lists come from the shop's imports at build time, so a newly imported component brings its styles by itself.
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, ManagedRuntime, Path } from "effect";
import { flow } from "effect/Function";
import type tailwindPlugin from "@tailwindcss/postcss";

type PostcssPlugin = Extract<ReturnType<typeof tailwindPlugin>, { postcssPlugin: string }>;
type Root = Parameters<NonNullable<PostcssPlugin["Once"]>>[0];
type Helpers = Parameters<NonNullable<PostcssPlugin["Once"]>>[1];

const kitImport =
  /@techsio\/ui-kit\/(?<module>(?:atoms|messages|molecules|organisms|templates|theme)\/[\w-]+)/gu;
const relativeImport = /["'](?<module>\.{1,2}\/[^"'\s]+\.js)["']/gu;
const tokenName = /--[\w-]+/gu;
const modulesIn = (source: string, pattern: RegExp) =>
  Array.from(source.matchAll(pattern), (match) => match.groups?.module ?? "");

/** Kit modules the shop reaches through its imports, the rest of the kit, and every token name either code mentions. */
export const readKitUsage = Effect.gen(function* readKitUsage() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shop = yield* path.fromFileUrl(new URL("../src", import.meta.url));
  const button = yield* path.fromFileUrl(
    new URL(import.meta.resolve("@techsio/ui-kit/atoms/button")),
  );
  // Tailwind compares real paths; the package itself is a pnpm link.
  const kit = path.dirname(path.dirname(yield* fs.realPath(button)));
  const names = new Set<string>();
  const readNames = (source: string) => {
    for (const [name] of source.matchAll(tokenName)) {
      names.add(name);
    }
  };
  const pending: string[] = [];
  for (const file of yield* fs.readDirectory(shop, { recursive: true })) {
    if (/\.tsx?$/u.test(file)) {
      const source = yield* fs.readFileString(path.join(shop, file));
      readNames(source);
      pending.push(...modulesIn(source, kitImport).map((name) => path.join(kit, `${name}.js`)));
    }
  }
  const used = new Set<string>();
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (!used.has(file)) {
      used.add(file);
      const source = yield* fs.readFileString(file);
      readNames(source);
      const directory = path.dirname(file);
      pending.push(
        ...modulesIn(source, relativeImport).map((name) => path.resolve(directory, name)),
      );
    }
  }
  const unused: string[] = [];
  for (const name of yield* fs.readDirectory(kit, { recursive: true })) {
    const file = path.join(kit, name);
    if (name.endsWith(".js") && !used.has(file)) {
      unused.push(file);
    }
  }
  return { names, unused, used };
});

const runtime = ManagedRuntime.make(NodeServices.layer);

// Other files pass through the same chain (Next's generated font CSS); only the one that imports the kit is trimmed.
const kitStylesheets = new WeakSet<Helpers["result"]>();

const leaveOutUnusedModules = (root: Root, { result }: Helpers) =>
  Effect.gen(function* excludeUnusedSources() {
    const imports = root.nodes.filter((node) => node.type === "atrule" && node.name === "import");
    if (
      !imports.some((node) => node.type === "atrule" && node.params.includes("@techsio/ui-kit"))
    ) {
      return;
    }
    kitStylesheets.add(result);
    const { unused } = yield* readKitUsage;
    const lastImport = imports.at(-1);
    for (const file of unused) {
      lastImport?.after({ name: "source", params: `not "${file}"` });
    }
  });

const compact = (selector: string) => selector.replaceAll(/\s/gu, "");
const rootTokens = ":root,:host";

/** In the theme layer `:root` outranks `:where(…)`, and the shop sets its scheme only on `<html>`. */
const dropSchemeCopies = (root: Root) => {
  const declared = new Set<string>();
  root.walkAtRules("layer", (layer) => {
    if (layer.params !== "theme") {
      return;
    }
    layer.walkRules((rule) => {
      if (compact(rule.selector) === rootTokens) {
        rule.each((node) => {
          if (node.type === "decl") {
            declared.add(node.prop);
          }
        });
      }
    });
    layer.walkRules((rule) => {
      if (rule.selector.startsWith(":where(")) {
        rule.each((node) => {
          if (node.type === "decl" && declared.has(node.prop)) {
            node.remove();
          }
        });
      }
    });
  });
};

/** Removes tokens that no style, at-rule or script reads, directly or through another token. */
const dropUnreadTokens = (root: Root, scriptNames: ReadonlySet<string>) => {
  const read = new Set(scriptNames);
  const reads = new Map<string, Set<string>>();
  root.walkDecls(({ prop, value }) => {
    const names = Array.from(value.matchAll(tokenName), ([name]) => name);
    const target = prop.startsWith("--") ? (reads.get(prop) ?? new Set<string>()) : read;
    for (const name of names) {
      target.add(name);
    }
    if (target !== read) {
      reads.set(prop, target);
    }
  });
  root.walkAtRules(({ params }) => {
    for (const [name] of params.matchAll(tokenName)) {
      read.add(name);
    }
  });
  // A Set iterates over names added on the way, so this follows whole chains of tokens.
  for (const name of read) {
    for (const next of reads.get(name) ?? []) {
      read.add(next);
    }
  }
  root.walkDecls(/^--/u, (declaration) => {
    if (!read.has(declaration.prop)) {
      declaration.remove();
    }
  });
};

const trimStylesheet = (root: Root, { result }: Helpers) =>
  Effect.gen(function* removeUnusedStyles() {
    if (!kitStylesheets.has(result)) {
      return;
    }
    const { names, used } = yield* readKitUsage;
    if (![...used].some((file) => /[/\\](?:audio-|video-)?player\.js$/u.test(file))) {
      root.walkAtRules("layer", (layer) => {
        if (layer.params === "ui-player-sdk" && layer.nodes !== undefined) {
          layer.remove();
        }
      });
    }
    dropSchemeCopies(root);
    dropUnreadTokens(root, names);
    root.walkRules((rule) => {
      if (rule.nodes.length === 0) {
        rule.remove();
      }
    });
  });

export default function usedKitCss(): PostcssPlugin {
  return {
    Once: flow(leaveOutUnusedModules, runtime.runPromise),
    OnceExit: flow(trimStylesheet, runtime.runPromise),
    postcssPlugin: "storefront-used-kit-css",
  };
}
usedKitCss.postcss = true;
// Next's CommonJS PostCSS loader accepts an ES module's named postcss plugin object.
export const postcss: PostcssPlugin = usedKitCss();
