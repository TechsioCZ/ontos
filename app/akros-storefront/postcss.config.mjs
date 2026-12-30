const scopedTheme = `${import.meta.dirname}/scripts/scoped-default-theme.mts`;
const usedKitCss = `${import.meta.dirname}/scripts/used-kit-css.mts`;

export default {
  plugins: Object.fromEntries([
    [scopedTheme, {}],
    [usedKitCss, {}],
    ["@tailwindcss/postcss", {}],
  ]),
};
