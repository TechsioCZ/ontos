import { fileURLToPath } from "node:url";

export default {
  plugins: [
    [fileURLToPath(new URL("scripts/scoped-default-theme.mts", import.meta.url)), {}],
    ["@tailwindcss/postcss", {}],
  ],
};
