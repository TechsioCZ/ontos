"use client";
// The mobile menu's content. `site-header.tsx` loads this file at the first opening; do not import it directly.
import StoreLink from "@/components/store-link";
import { useEffect, useRef } from "react";
import type { RefObject } from "react";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { Drawer } from "@techsio/ui-kit/molecules/drawer";
import { CatalogHelpNavigation, CatalogNavigation } from "@/components/catalog-sidebar";
import { HeaderAccount } from "@/components/header-account";
import { useCatalog } from "@/ontos/catalog-provider";
import { useDictionary } from "@/ontos/market-context";

const isElement = (value: EventTarget): value is Element =>
  Object.prototype.isPrototypeOf.call(Element.prototype, value);

export interface MobileMenuProps {
  contentId: string;
  links: readonly { href: string; label: string }[];
  onOpenChange: (open: boolean) => void;
  open: boolean;
  pathname: string;
  /** The page's menu button, which gets the focus back. */
  trigger: RefObject<HTMLButtonElement | null>;
}

export const MobileMenu = ({
  contentId,
  links,
  onOpenChange,
  open,
  pathname,
  trigger,
}: MobileMenuProps) => {
  const { getSidebarCategories } = useCatalog();
  const cs = useDictionary();
  const closeRef = useRef<HTMLButtonElement>(null);
  const activeSlug = pathname.startsWith("/kategorie/") ? pathname.split("/")[2] : undefined;
  const categories = getSidebarCategories(activeSlug);

  useEffect(() => {
    const desktop = "matchMedia" in window ? window.matchMedia("(min-width: 1024px)") : undefined;
    const closeOnDesktop = () => {
      if (desktop?.matches === true) {
        onOpenChange(false);
      }
    };
    desktop?.addEventListener("change", closeOnDesktop);
    return () => desktop?.removeEventListener("change", closeOnDesktop);
  }, [onOpenChange]);

  return (
    <Drawer
      closeOnEscape
      closeOnInteractOutside
      finalFocusEl={() => trigger.current}
      ids={{ content: contentId }}
      initialFocusEl={() => closeRef.current}
      modal
      onOpenChange={({ open: nextOpen }) => onOpenChange(nextOpen)}
      open={open}
      placement="start"
      preventScroll
      size="sm"
      trapFocus
    >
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
                  onOpenChange(false);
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
                  <HeaderAccount block />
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
                  {links.map((item) => (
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
  );
};
