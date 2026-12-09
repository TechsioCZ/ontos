"use client";

import StoreLink from "@/components/store-link";
import Image from "next/image";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { Drawer } from "@techsio/ui-kit/molecules/drawer";
import { CatalogHelpNavigation, CatalogNavigation } from "@/components/catalog-sidebar";
import { HeaderSearch } from "@/components/header-search";

import { useBrand } from "@/brand/brand-context";
import { MiniCart } from "@/features/cart/mini-cart";
import type { Dictionary } from "@/i18n";
import { useCatalog } from "@/ontos/catalog-provider";
import { useDictionary, useStorePathname } from "@/ontos/market-context";
import { MarketSwitcher } from "@/ontos/market-switcher";

const isElement = (value: EventTarget): value is Element =>
  Object.prototype.isPrototypeOf.call(Element.prototype, value);

// Informational pages only: home stays on the logo, catalogue entries live in the catalogue navigation.
const utilityLinks = (cs: Dictionary) => [
  { href: "/obchodni-podminky", label: cs.header.terms },
  { href: "/o-nas", label: cs.header.about },
  { href: "/blog", label: cs.header.blog },
  { href: "/partnersky-program", label: cs.header.partnerProgram },
  { href: "/reklamace", label: cs.header.claims },
  { href: "/kontakty", label: cs.header.contacts },
];

const MobileNavigation = ({ pathname }: { pathname: string }) => {
  const { getSidebarCategories } = useCatalog();
  const cs = useDictionary();
  const [open, setOpen] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const activeSlug = pathname.startsWith("/kategorie/") ? pathname.split("/")[2] : undefined;
  const categories = getSidebarCategories(activeSlug);

  useEffect(() => {
    const desktop = "matchMedia" in window ? window.matchMedia("(min-width: 1024px)") : undefined;
    const closeOnDesktop = () => {
      if (desktop?.matches === true) {
        setOpen(false);
      }
    };
    desktop?.addEventListener("change", closeOnDesktop);
    return () => desktop?.removeEventListener("change", closeOnDesktop);
  }, []);

  return (
    <div className="sf-header__mobile-menu">
      <Drawer
        closeOnEscape
        closeOnInteractOutside
        initialFocusEl={() => closeRef.current}
        modal
        onOpenChange={({ open: nextOpen }) => setOpen(nextOpen)}
        open={open}
        placement="start"
        preventScroll
        size="sm"
        trapFocus
      >
        <Drawer.Trigger
          appearance="ghost"
          aria-label={cs.header.openNavigation}
          icon="icon-[mdi--menu]"
          iconSize="lg"
          severity="secondary"
          size="sm"
        />
        <Drawer.Portal>
          <Drawer.Backdrop />
          <Drawer.Positioner>
            <Drawer.Content data-sf-mobile-menu="" draggable={false}>
              <Drawer.Header className="flex-row items-center justify-between">
                <Drawer.Title>{cs.header.menu}</Drawer.Title>
                <Drawer.CloseTrigger
                  aria-label={cs.header.closeNavigation}
                  ref={closeRef}
                  size="lg"
                />
              </Drawer.Header>
              <Drawer.Body
                data-sf-mobile-menu-body=""
                onClick={(event) => {
                  if (isElement(event.target) && event.target.closest("a[href]")) {
                    setOpen(false);
                  }
                }}
              >
                <section>
                  <h3 className="sf-mobile-menu__section-title">{cs.catalog.title}</h3>
                  <CatalogNavigation
                    activeSlug={activeSlug}
                    categories={categories}
                    expandRoots={false}
                    navigationId="catalog-mobile"
                  />
                  <CatalogHelpNavigation />
                </section>
                <section>
                  <h3 className="sf-mobile-menu__section-title">{cs.header.personalNavigation}</h3>
                  <nav aria-label={cs.header.personalNavigation} className="sf-mobile-menu__links">
                    <LinkButton
                      appearance="ghost"
                      as={StoreLink}
                      block
                      className="justify-start"
                      href="/prihlaseni"
                      severity="secondary"
                      size="sm"
                    >
                      {cs.header.login}
                    </LinkButton>
                    <LinkButton
                      appearance="ghost"
                      as={StoreLink}
                      block
                      className="justify-start"
                      href="/muj-ucet"
                      severity="secondary"
                      size="sm"
                    >
                      {cs.header.account}
                    </LinkButton>
                    <LinkButton
                      appearance="ghost"
                      as={StoreLink}
                      block
                      className="justify-start"
                      href="/oblibene"
                      severity="secondary"
                      size="sm"
                    >
                      {cs.header.favorites}
                    </LinkButton>
                  </nav>
                </section>
                <section>
                  <h3 className="sf-mobile-menu__section-title">{cs.header.information}</h3>
                  <nav aria-label={cs.header.mobileNavigation} className="sf-mobile-menu__links">
                    {utilityLinks(cs).map((item) => (
                      <LinkButton
                        appearance="ghost"
                        aria-current={pathname === item.href ? "page" : undefined}
                        as={StoreLink}
                        block
                        className="justify-start"
                        href={item.href}
                        key={item.href}
                        severity="secondary"
                        size="sm"
                      >
                        {item.label}
                      </LinkButton>
                    ))}
                  </nav>
                </section>
              </Drawer.Body>
            </Drawer.Content>
          </Drawer.Positioner>
        </Drawer.Portal>
      </Drawer>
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
          <MarketSwitcher />
          <LinkButton
            as={StoreLink}
            data-sf-header-login
            href="/prihlaseni"
            icon="icon-[mdi--lock]"
            iconSize="sm"
            severity="secondary"
            size="sm"
          >
            {cs.header.login}
          </LinkButton>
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
