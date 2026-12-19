/** Only published Czech informational pages are shared between retail and the company storefront. */
const publicPages = new Set([
  "/doprava-a-platba",
  "/faq",
  "/formular-pro-odstoupeni",
  "/gdpr",
  "/kontakty",
  "/moznosti-vyroby",
  "/o-nas",
  "/obchodni-podminky",
  "/obchodni-podminky-rozcestnik",
  "/partnersky-program",
  "/reklamace",
]);

export const isCompanyInfoPage = (path: string) => publicPages.has(path);

export const isCompanyInfoImage = (path: string) => {
  const slug =
    /^\/obrazky\/clanky\/page-(?<slug>[a-z-]+)\/cs\/[^/]+\/[^/]+\/[^/]+\/(?:full|thumbnail)$/u.exec(
      path,
    )?.groups?.slug;
  return slug !== undefined && isCompanyInfoPage(`/${slug}`);
};
