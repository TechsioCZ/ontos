import { readFile } from "node:fs/promises";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { Schema } from "effect";
import { loadBindings, parse, transform } from "next/dist/build/swc";
import { generateMetadata } from "@/app/storefront-metadata";

const metadataIdentifier = Schema.Struct({
  type: Schema.Literal("Identifier"),
  value: Schema.Literal("generateMetadata"),
});
const isMetadataSpecifier = Schema.is(
  Schema.Struct({
    exported: Schema.NullOr(metadataIdentifier),
    isTypeOnly: Schema.Literal(false),
    orig: metadataIdentifier,
    type: Schema.Literal("ExportSpecifier"),
  }),
);
const isMetadataReExport = Schema.is(
  Schema.Struct({
    source: Schema.Struct({
      type: Schema.Literal("StringLiteral"),
      value: Schema.Literal("./storefront-metadata"),
    }),
    specifiers: Schema.Array(Schema.Unknown),
    type: Schema.Literal("ExportNamedDeclaration"),
    typeOnly: Schema.Literal(false),
  }),
);
const parseCompiled = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String }));
const parseModule = Schema.decodeUnknownSync(
  Schema.Struct({ body: Schema.Array(Schema.Unknown), type: Schema.Literal("Module") }),
);

const assertMetadataReExport = (module: ReturnType<typeof parseModule>): void => {
  if (
    !module.body.some(
      (statement) =>
        isMetadataReExport(statement) && statement.specifiers.some(isMetadataSpecifier),
    )
  ) {
    throw new Error("The root layout must re-export generateMetadata from ./storefront-metadata");
  }
};

/**
 * Compile the real layout, including next/font, and verify its exact runtime
 * metadata re-export. Return that same source binding without evaluating the
 * unrelated layout UI/CSS or executing metadata outside its request context.
 */
export const loadLayoutMetadata = async (): Promise<typeof generateMetadata> => {
  const layout = fileURLToPath(new NodeURL("../../src/app/layout.tsx", import.meta.url));
  await loadBindings();
  const { code } = parseCompiled(
    await transform(await readFile(layout, "utf-8"), {
      filename: layout,
      fontLoaders: {
        fontLoaders: ["next/font/local"],
        relativeFilePathFromRoot: "src/app/layout.tsx",
      },
      jsc: { parser: { syntax: "typescript", tsx: true } },
    }),
  );
  assertMetadataReExport(parseModule(await parse(code, { filename: `${layout}.js` })));
  return generateMetadata;
};
