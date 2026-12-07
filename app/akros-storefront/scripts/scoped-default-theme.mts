import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, ManagedRuntime, Schema } from "effect";
import { fileURLToPath } from "node:url";
import { flow } from "effect/Function";
import type tailwindPlugin from "@tailwindcss/postcss";

const legacyImport = "@techsio/ui-kit/tokens/figma/akros/variables";
const rootSelector = ":root {";
const scopedSelector = ":root:where(:not([data-theme])) {";

class ThemeImportError extends Schema.TaggedError<ThemeImportError>()("ThemeImportError", {
  cause: Schema.optional(Schema.Defect()),
  reason: Schema.String,
}) {}

export const readScopedDefaultTheme = Effect.gen(function* readScopedDefaultTheme() {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* Effect.try({
    catch: (cause) =>
      new ThemeImportError({ cause, reason: "Cannot resolve the kit's AKROS tokens" }),
    try: () => fileURLToPath(import.meta.resolve(legacyImport)),
  });
  const source = yield* fs.readFileString(file);
  if (
    !source.includes(rootSelector) ||
    source.indexOf(rootSelector) !== source.lastIndexOf(rootSelector)
  ) {
    return yield* new ThemeImportError({ reason: "Expected one exported AKROS :root token block" });
  }
  return { css: source.replace(rootSelector, scopedSelector), file, source };
});

// This build-time PostCSS adapter owns one runtime for the framework's forced Promise callbacks.
export const themeImportRuntime = ManagedRuntime.make(NodeServices.layer);

type PostcssPlugin = Extract<ReturnType<typeof tailwindPlugin>, { postcssPlugin: string }>;
type RootHook = NonNullable<PostcssPlugin["Once"]>;

const applyScopedDefaultTheme = (
  root: Parameters<RootHook>[0],
  { result }: Parameters<RootHook>[1],
) =>
  Effect.gen(function* scopeImportedTheme() {
    const tokenImport = root.nodes.find(
      (node) =>
        node.type === "atrule" && node.name === "import" && node.params === `"${legacyImport}"`,
    );
    if (tokenImport === undefined || tokenImport.type !== "atrule") {
      return;
    }
    const { css, file } = yield* readScopedDefaultTheme;
    result.messages.push({ file, plugin: "storefront-scoped-default-theme", type: "dependency" });
    // PostCSS parses this replacement using its real AST API; no copied tokens or parser shim.
    // :where() adds no specificity, preserving the original disabled-mode cascade.
    tokenImport.replaceWith(css);
  });

export default function scopedDefaultTheme(): PostcssPlugin {
  return {
    Once: flow(applyScopedDefaultTheme, themeImportRuntime.runPromise),
    postcssPlugin: "storefront-scoped-default-theme",
  };
}
scopedDefaultTheme.postcss = true;
// Next's CommonJS PostCSS loader accepts an ES module's named postcss plugin object.
export const postcss = scopedDefaultTheme();
