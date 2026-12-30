import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { lazyPostCSS } from "next/dist/build/webpack/config/blocks/css";
import { getPostCssPlugins } from "next/dist/build/webpack/config/blocks/css/plugins";
import type tailwindPlugin from "@tailwindcss/postcss";
import { beforeAll, describe, expect, it } from "@rstest/core";

const appDirectory = fileURLToPath(new URL("../../", import.meta.url));
const stylesheet = fileURLToPath(new URL("../../src/app/globals.css", import.meta.url));
// Tailwind remembers its sources per file name, so the untrimmed run goes under a neighbour's name.
const neighbour = fileURLToPath(new URL("../../src/app/layout.tsx", import.meta.url));
const tokenName = /--[\w-]+/gu;
const compact = (text: string) => text.replaceAll(/\s/gu, "");

type TailwindPlugin = Extract<ReturnType<typeof tailwindPlugin>, { postcssPlugin: string }>;
interface Stylesheet {
  css: string;
  root: Parameters<NonNullable<TailwindPlugin["Once"]>>[0];
}

/** The shop's stylesheet through Next's own PostCSS setup, with and without the trimming plugin. */
const compile = async () => {
  const { postcss } = await lazyPostCSS(appDirectory, [], false, false);
  const [scopedTheme, usedKitCss, tailwind] = await getPostCssPlugins(appDirectory, []);
  const source = await readFile(stylesheet, "utf-8");
  const run = async (chain: (typeof tailwind)[], from: string): Promise<Stylesheet> => {
    const { css, root } = await postcss(chain).process(source, { from });
    return { css, root };
  };
  return {
    full: await run([scopedTheme, tailwind], neighbour),
    trimmed: await run([scopedTheme, usedKitCss, tailwind], stylesheet),
  };
};

const ownRules = ({ root }: Stylesheet) => {
  const rules: string[] = [];
  root.walkRules(/\.sf-/u, (rule) => {
    if (rule.nodes.some((node) => node.type === "decl" && !node.prop.startsWith("--"))) {
      rules.push(compact(rule.selector));
    }
  });
  return rules;
};

/** What `<html class="light">` gets for each token from the theme layer: `:root` outranks `:where(…)`. */
const rootTokens = ({ root }: Stylesheet) => {
  const weak = new Map<string, string>();
  const strong = new Map<string, string>();
  root.walkDecls(/^--/u, ({ parent, prop, value }) => {
    const selector = parent?.type === "rule" && "selector" in parent ? parent.selector : "";
    if (compact(selector) === ":root,:host") {
      strong.set(prop, compact(value));
    } else if (compact(selector).startsWith(":where(:root,")) {
      weak.set(prop, compact(value));
    }
  });
  return new Map([...weak, ...strong]);
};

describe("stylesheet without the unused half of the UI kit", () => {
  let full: Stylesheet;
  let trimmed: Stylesheet;
  beforeAll(async () => {
    ({ full, trimmed } = await compile());
  }, 60_000);

  it("leaves out components the shop never imports and keeps the ones it does", () => {
    expect(full.css).toContain("data-media-player");
    expect(trimmed.css).not.toContain("data-media-player");
    expect(trimmed.css).not.toContain(".audio-player-card");
    expect(trimmed.css).toContain("--color-combobox");
    expect(trimmed.css.length).toBeLessThan(full.css.length * 0.65);
  });

  it("gives every token that is still read the value it had", () => {
    const before = rootTokens(full);
    const after = rootTokens(trimmed);
    const read = new Set<string>();
    trimmed.root.walkDecls(({ value }) => {
      for (const [name] of value.matchAll(tokenName)) {
        read.add(name);
      }
    });
    const changed = [...read].filter((name) => before.get(name) !== after.get(name));
    expect(read.size).toBeGreaterThan(1000);
    expect(changed).toEqual([]);
  });

  it("keeps every rule of the shop's own stylesheet that styles something", () => {
    expect(ownRules(trimmed)).toEqual(ownRules(full));
  });
});
