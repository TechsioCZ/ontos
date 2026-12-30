import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "@rstest/core";

const source = fileURLToPath(new URL("../../src", import.meta.url));
const sroubshop = path.join(source, "sroubshop");

const filesIn = (directory: string): string[] =>
  readdirSync(directory).flatMap((name) => {
    const entry = path.join(directory, name);
    if (statSync(entry).isDirectory()) {
      return filesIn(entry);
    }
    return /\.tsx?$/u.test(name) ? [entry] : [];
  });

/** The app modules a module loads with it: type imports and `import()` are not part of its chunk. */
const loadedBy = (file: string): string[] =>
  Array.from(
    readFileSync(file, "utf-8").matchAll(
      /^(?:import|export)\s(?!type\s)(?:[^;]*?\sfrom\s)?"(?<module>(?:@\/|\.)[^"]+)";/gmu,
    ),
    ({ groups }) => groups?.module ?? "",
  ).flatMap((module) => {
    const target = module.startsWith("@/")
      ? path.join(source, module.slice(2))
      : path.join(path.dirname(file), module);
    return [target, `${target}.ts`, `${target}.tsx`, path.join(target, "index.ts")]
      .filter((candidate) => existsSync(candidate) && statSync(candidate).isFile())
      .slice(0, 1);
  });

it("ships ŠroubShop's languages and markets to no AKROS browser", () => {
  const reached = new Set(
    filesIn(source).filter(
      (file) =>
        !file.startsWith(sroubshop) && readFileSync(file, "utf-8").startsWith('"use client";'),
    ),
  );
  // A set also visits what is added while it is read.
  for (const file of reached) {
    for (const loaded of loadedBy(file)) {
      reached.add(loaded);
    }
  }
  expect(reached.has(path.join(source, "i18n/cs.ts"))).toBe(true);
  expect(
    [...reached].filter((file) => file.startsWith(sroubshop)).map((file) => path.basename(file)),
  ).toEqual(["browser.tsx"]);
});
