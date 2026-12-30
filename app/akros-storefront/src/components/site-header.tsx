"use client";

import StoreLink from "@/components/store-link";
import Image from "next/image";
import { useSearchParams } from "next/navigation";
import { useId, useRef, useState } from "react";
import type { ComponentType } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { HeaderAccount } from "@/components/header-account";
import { HeaderSearch } from "@/components/header-search";
import type { MobileMenuProps } from "@/components/mobile-menu";

import { useBrand } from "@/brand/brand-context";
import { MiniCart } from "@/features/cart/mini-cart";
import type { Dictionary } from "@/i18n";
import { useDictionary, useMarketSwitcher, useStorePathname } from "@/ontos/market-context";

// Informational pages only: home stays on the logo, catalogue entries live in the catalogue navigation.
const utilityLinks = (cs: Dictionary) => [
  { href: "/obchodni-podminky", label: cs.header.terms },
  { href: "/o-nas", label: cs.header.about },
  { href: "/blog", label: cs.header.blog },
  { href: "/partnersky-program", label: cs.header.partnerProgram },
  { href: "/reklamace", label: cs.header.claims },
  { href: "/kontakty", label: cs.header.contacts },
];

/** Null when the download fails; the next opening asks for it again. */
const loadMobileMenu = async () => {
  const file = await import("./mobile-menu").catch(() => null);
  return file?.MobileMenu ?? null;
};

/** The button is part of the page; the menu itself loads when the visitor first opens it. */
export const MobileNavigation = ({
  loadMenu = loadMobileMenu,
  pathname,
}: {
  loadMenu?: () => Promise<ComponentType<MobileMenuProps> | null>;
  pathname: string;
}) => {
  const cs = useDictionary();
  const contentId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<{ Content: ComponentType<MobileMenuProps> } | null>(null);
  const [open, setOpen] = useState(false);
  const openMenu = async () => {
    const Content = menu?.Content ?? (await loadMenu());
    if (Content) {
      setMenu({ Content });
      setOpen(true);
    }
  };
  return (
    <div className="sf-header__mobile-menu">
      <Button
        appearance="ghost"
        aria-controls={open ? contentId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={cs.header.openNavigation}
        icon="icon-[mdi--menu]"
        iconSize="lg"
        onClick={() => {
          void openMenu();
        }}
        ref={trigger}
        severity="secondary"
        size="sm"
        type="button"
      />
      {menu && (
        <menu.Content
          contentId={contentId}
          links={utilityLinks(cs)}
          onOpenChange={setOpen}
          open={open}
          pathname={pathname}
          trigger={trigger}
        />
      )}
    </div>
  );
};

export const SiteHeader = () => {
  // Without the market prefix, so current-page state matches Kai's unprefixed routes.
  const pathname = useStorePathname();
  // The results page keeps its q in the box, in its loading shell too (a new q gives a fresh box).
  const q = useSearchParams()?.get("q");
  const searchQuery = pathname === "/vyhledavani" ? (q ?? "").trim() : "";
  const cs = useDictionary();
  const brand = useBrand();
  const switcher = useMarketSwitcher();

  return (
    <header className="sf-header">
      <div className="sf-header__utility-bar">
        <div className="sf-header__utility">
          <nav aria-label={cs.header.utilityNavigation} className="sf-header__utility-links">
            {utilityLinks(cs).map((item) => (
              <LinkButton
                appearance="ghost"
                aria-current={pathname === item.href ? "page" : undefined}
                as={StoreLink}
                className="leading-(--text-sm--line-height) underline"
                href={item.href}
                key={item.href}
                severity="secondary"
                size="sm"
              >
                {item.label}
              </LinkButton>
            ))}
          </nav>
          {switcher}
          <HeaderAccount />
        </div>
      </div>

      <div className="sf-header__main">
        <div className="sf-header__top-row">
          <MobileNavigation key={pathname} pathname={pathname} />
          <StoreLink aria-label={cs.footer.homeLinkLabel(brand.name)} className="sf-brand" href="/">
            {brand.logo ? (
              <Image
                alt=""
                className="sf-brand__logo"
                height={246}
                priority
                src={brand.logo.header}
                width={1200}
              />
            ) : (
              <span aria-hidden="true" className="sf-brand__wordmark">
                {brand.name}
              </span>
            )}
          </StoreLink>

          <div className="sf-header__cart-actions flex shrink-0 items-center gap-3">
            <nav
              aria-label={cs.header.personalNavigation}
              className="sf-header__personal-navigation flex items-center"
            >
              <LinkButton
                appearance="ghost"
                aria-label={cs.header.account}
                as={StoreLink}
                className="w-10"
                href="/muj-ucet"
                icon="icon-[mdi-light--account]"
                iconSize="xl"
                size="md"
              />
              <LinkButton
                appearance="ghost"
                aria-label={cs.header.favorites}
                as={StoreLink}
                className="w-12"
                href="/oblibene"
                icon="icon-[mdi-light--heart]"
                iconSize="xl"
                size="md"
              />
            </nav>
            <MiniCart />
          </div>
        </div>
        <div className="sf-header__search">
          <HeaderSearch initialQuery={searchQuery} key={searchQuery} />
        </div>
      </div>
    </header>
  );
};
