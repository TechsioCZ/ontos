const scopedTheme = `${import.meta.dirname}/scripts/scoped-default-theme.mts`;

export default {
  plugins: Object.fromEntries([
    [scopedTheme, {}],
    ["@tailwindcss/postcss", {}],
  ]),
};
