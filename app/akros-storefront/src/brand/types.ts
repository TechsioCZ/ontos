import { isString } from "effect/Predicate";
import type { ReactNode } from "react";

/** Storefront brands one build can serve (`STOREFRONT_BRAND`). */
export const BRAND_IDS = ["akros", "sroubshop"] as const;
export type BrandId = (typeof BRAND_IDS)[number];

/** Chrome languages a brand writes its own copy in; any other market locale uses English. */
export type BrandLocale = "cs" | "sk" | "en";

/** Brand content in each brand language (`brandLocale(market.locale)` picks the entry). */
export type PerLocale<T> = Readonly<Record<BrandLocale, T>>;

/** A paragraph with emphasized parts (`{ strong }`), as the home page renders it. */
interface RichParagraph {
  content: readonly (string | { strong: string })[];
  id: string;
}

/** Brand copy that differs per market language. */
export interface BrandCopy {
  /** Company introduction below the featured products. */
  companyIntro: { label: string; paragraphs: readonly RichParagraph[] };
  /** Visually hidden main heading of the home page. */
  companyTitle: string;
  /** Footer copyright line. */
  copyright: string;
  /** Labels of the brand's own manufacturing page (header) and external site (catalog sidebar). */
  production?: { headerLabel: string; sidebarLabel: string };
}

export interface CarouselSlide {
  alt: string;
  href?: string;
  id: string;
  src: string;
}

/** A home banner as the brand defines it; `alt` is per language, `CarouselSlide` is the resolved one. */
interface BrandCarouselSlide extends Omit<CarouselSlide, "alt"> {
  alt: PerLocale<string>;
}

export interface GalleryImage {
  alt: string;
  caption: string;
  src: string;
}

/** Brand data (names, addresses) stays as written; demo disclaimers may be given per language. */
export type BranchText = string | PerLocale<string>;

interface Branch {
  address: BranchText;
  city: string;
  details?: BranchText;
  email?: string;
  id: string;
  mapSrc?: string;
  phone?: string;
  title: BranchText;
}

export interface BlogArticle {
  category: string;
  date: string;
  excerpt: string;
  imageSrc: string;
  title: string;
}

/** One storefront brand: everything the shop shows that is not OntOS data or generic shop copy. */
export interface Brand {
  carousel: readonly BrandCarouselSlide[];
  /**
   * Newsletter consent text this brand shows instead of the OntOS notice, which is AKROS-worded demo text.
   * Unset keeps the OntOS wording; the stored consent still names OntOS's notice version.
   */
  consentWording?: string;
  contact: {
    email: string;
    /** Address for custom manufacturing inquiries (FAQ). */
    inquiryEmail: string;
    phone?: { display: string; href: string };
  };
  copy: Readonly<Record<BrandLocale, BrandCopy>>;
  id: BrandId;
  /** Registered company name (legal pages, about page). */
  legalName: string;
  /** Raster logo; without one the header and footer show the store name as a text wordmark. */
  logo: { footer: string; header: string } | null;
  metadata: {
    defaultTitle: PerLocale<string>;
    description: PerLocale<string>;
    icon: string;
  };
  /** Store name used in titles and running text (`AKROS`, `ŠroubShop`). */
  name: string;
  pages: {
    /** `/o-nas` body (inside the content article). */
    about: PerLocale<ReactNode>;
    /** `/blog` articles and the featured story image. */
    blog: { articles: PerLocale<readonly BlogArticle[]>; featuredImage: string };
    /** `/kontakty` locations. */
    branches: readonly Branch[];
    /** `/novinky-a-akce` hero image. */
    newsHero: string;
  };
  /** The brand's manufacturing page (`/kategorie/akroscz-vyroba`) and external site; null hides both. */
  production: {
    externalUrl: string;
    /** Page title and body per language. */
    pages: PerLocale<{ page: ReactNode; title: string }>;
  } | null;
}

/** Serializable brand chrome for client components (header, footer, sidebar, forms). */
export interface ClientBrand {
  contact: { email: string; phone?: { display: string; href: string } };
  copyright: string;
  logo: Brand["logo"];
  name: string;
  production: {
    externalUrl: string;
    headerLabel: string;
    path: string;
    sidebarLabel: string;
  } | null;
}

/** The text of a branch field in `locale` (a plain string is brand data, the same in every language). */
export const branchText = (value: BranchText, locale: BrandLocale): string =>
  isString(value) ? value : value[locale];
