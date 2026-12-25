# N1 asset sources

Most assets are original exports from the user-provided Figma file `gIHtMwCCl2OXhMAW9s9LIn`.
No temporary download URL is used by the application. These are individual brand
images and icons, never page screenshots used as UI.

| File                    | Figma node / context      | Natural size |
| ----------------------- | ------------------------- | ------------ |
| `logo.png`              | `33:685` header logo      | 256 × 61     |
| `logo-footer.png`       | `35:1131` footer logo     | 322 × 78     |
| `hero-northwave.webp`   | N1 reference, Northwave   | 1600 × 469   |
| `hero-tallboy.webp`     | N1 reference, Tallboy     | 1600 × 469   |
| `flag-cs.png`           | `170:2031`                | 24 × 16      |
| `flag-en.png`           | `170:2033`                | 32 × 16      |
| `web-revolution.png`    | `171:2178`                | 32 × 17      |
| `email-outline.svg`     | `170:2020` header e-mail  | 13 × 13      |
| `search.svg`            | `170:2041`                | 16 × 16      |
| `heart.svg`             | `170:2054`                | 24 × 24      |
| `account-outline.svg`   | `170:2064`                | 28 × 28      |
| `cart.svg`              | `170:2074`                | 28 × 28      |
| `map-marker.svg`        | `171:2164` footer address | 16 × 16      |
| `phone.svg`             | `171:2167`                | 16 × 16      |
| `email.svg`             | `171:2170`                | 16 × 16      |
| `clock.svg`             | `171:2173`                | 16 × 16      |
| `breadcrumb-home.svg`   | `214:3153`                | 14 × 14      |
| `benefit-delivery.png`  | `33:812`                  | 50 × 50      |
| `benefit-payment.png`   | `33:817`                  | 50 × 50      |
| `benefit-pickup.png`    | `33:822`                  | 50 × 50      |
| `benefit-selection.png` | `33:827`                  | 50 × 50      |

The second and third carousel banners are the original
[Northwave](https://n1-fe.netlify.app/_next/static/media/nw.a292723f.webp)
and [Tallboy](https://n1-fe.netlify.app/_next/static/media/tallboy.57792392.webp)
assets from the reference storefront.

Benefit exports are individual static images downloaded again on 2026-11-02.
Mobile Image wrappers follow current `34:983`, `34:988`, `34:994`, `34:999`
geometry. Header search now uses the installed `token-icon-search` through the
supported SearchForm.Button API; `search.svg` remains a historical source asset.

## Imported campaign images

The first carousel banner and the four promo tiles live in `src/brand/`. The code imports them, so the build gives
each file a hashed address that browsers may cache permanently. They are WebP conversions of the PNG exports, made
with `cwebp -m 6 -sharp_yuv -q <quality>`. Quality 80 smears the soft backgrounds of the helmet and glasses tiles, so
those two use 90. To change one, export the Figma node as PNG and convert that export, not the WebP file.

| File                 | Figma node / context        | Natural size | Quality |
| -------------------- | --------------------------- | ------------ | ------- |
| `hero.webp`          | `33:772` promo banner image | 1440 × 423   | 80      |
| `promo-helmet.webp`  | `33:835`                    | 256 × 256    | 90      |
| `promo-purevue.webp` | `33:863`                    | 256 × 256    | 90      |
| `promo-ebikes.webp`  | `33:868`                    | 256 × 256    | 80      |
| `promo-shoes.webp`   | `33:873`                    | 256 × 256    | 80      |
