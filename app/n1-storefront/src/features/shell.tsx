"use client";

import type { ReactNode } from "react";
import NextImage from "next/image";
import NextLink from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Image } from "@techsio/ui-kit/atoms/image";
import { Link } from "@/features/plain-link";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Header } from "@techsio/ui-kit/organisms/header";
import { Toaster } from "@techsio/ui-kit/molecules/toast";
import { StorefrontFooter } from "./footer";
import { StorefrontSearch } from "./search";
import { MiniCart } from "./mini-cart";
import { MiniLogin } from "./mini-login";
import { MobileNavigation } from "./mobile-navigation";
import { changeHeaderPanel } from "./header-panel-state";
import type { HeaderPanel } from "./header-panel-state";
import { DesktopCategoryNavigation } from "./desktop-category-navigation";
import type { Dictionary } from "@/i18n";
import { ShellCategories } from "./shell-categories";

interface ShellProps {
  categories: readonly { id: string; name: string; parentId: string | null; slug: string }[];
  children: ReactNode;
  dictionary: Dictionary;
  locale: string;
}

/** N1 composition of existing kit components; no backend or primitive implementation lives here. */
export const StorefrontShell = ({ categories, children, dictionary: d, locale }: ShellProps) => {
  const pathname = usePathname();
  const content = pathname.split("/")[2] ?? "";
  const inlineAuth = content === "prihlaseni" || content === "registrace";
  const compactContent = inlineAuth || ["kosik", "pokladna", "doprava", "platba"].includes(content);
  const [headerPanel, setHeaderPanel] = useState<HeaderPanel>(null);
  const headerRef = useRef<HTMLElement>(null);
  const mobileMenuOpen = headerPanel === "navigation";
  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 48rem)");
    const closeOnDesktop = () => {
      if (mobileMenuOpen && desktop.matches) {
        setHeaderPanel((current) => changeHeaderPanel(current, "navigation", false));
      }
    };
    closeOnDesktop();
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, [mobileMenuOpen]);
  const links = [
    ["obchodni-podminky", d.terms],
    ["novinky", d.news],
    ["kontakty", d.contacts],
  ];
  return (
    <div className="min-h-dvh w-full">
      <Link as={NextLink} className="sr-only focus:not-sr-only" href="#main">
        {d.skip}
      </Link>
      <Header direction="vertical" ref={headerRef} size="sm">
        <div className="flex h-n1-utility-height items-center gap-n1-utility-gap bg-highlight px-4 py-1.5 text-n1-utility text-white max-n1-compact:h-auto max-n1-compact:flex-wrap">
          <div className="flex shrink-0 flex-col items-start md:flex-row md:items-center md:gap-2">
            <Image
              alt=""
              as={NextImage}
              height={13}
              size="custom"
              src="/brand/email-outline.svg"
              width={13}
            />
            <Link href="mailto:office@n1shop.cz">office@n1shop.cz</Link>
          </div>
          {links.map(([slug, label]) => (
            <Link as={NextLink} href={`/${locale}/${slug}`} key={slug}>
              {label}
            </Link>
          ))}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Link aria-label="Čeština" as={NextLink} href="/cs">
              <Image
                alt=""
                as={NextImage}
                height={16}
                size="custom"
                src="/brand/flag-cs.png"
                width={24}
              />
            </Link>
            <Link aria-label="English" as={NextLink} href="/en">
              <Image
                alt=""
                as={NextImage}
                height={16}
                size="custom"
                src="/brand/flag-en.png"
                width={32}
              />
            </Link>
          </div>
        </div>
        <div className="flex h-n1-header items-center gap-1 ps-n1-header-gutter pe-(--dimension-12) md:gap-9 md:pe-n1-header-gutter">
          <div className="w-n1-mobile-logo min-w-0 shrink md:w-n1-logo md:shrink-0">
            <Link aria-label={d.home} as={NextLink} href={`/${locale}`}>
              <Image
                alt="N1 shop"
                as={NextImage}
                height={61}
                priority
                size="full"
                src="/brand/logo.png"
                width={256}
              />
            </Link>
          </div>
          <Header.Actions className="n1-header-actions ml-auto md:order-last">
            <div className="md:hidden">
              <Header.ActionItem className="flex items-center">
                <Button
                  aria-controls="n1-mobile-navigation"
                  aria-expanded={mobileMenuOpen}
                  aria-haspopup="dialog"
                  aria-label={mobileMenuOpen ? d.closeMenu : d.menu}
                  className="n1-header-touch-target"
                  data-ownedby="n1-mobile-navigation"
                  data-part="trigger"
                  data-scope="dialog"
                  icon={mobileMenuOpen ? "token-icon-close" : "token-icon-menu"}
                  iconSize="xl"
                  onClick={() =>
                    setHeaderPanel((current) =>
                      changeHeaderPanel(current, "navigation", current !== "navigation"),
                    )
                  }
                  severity="tertiary"
                  size="current"
                  unstyled
                />
              </Header.ActionItem>
            </div>
            <Header.ActionItem className="flex items-center">
              <Link
                aria-label={d.favorites}
                as={NextLink}
                className="n1-header-touch-target flex items-center"
                href={`/${locale}/oblibene`}
              >
                <Image
                  alt=""
                  as={NextImage}
                  height={28}
                  size="custom"
                  src="/brand/heart.svg"
                  width={28}
                />
              </Link>
            </Header.ActionItem>
            <Header.ActionItem className="flex items-center">
              <MiniLogin
                dictionary={d}
                inlineAuth={inlineAuth}
                locale={locale}
                onOpenChange={(open) =>
                  setHeaderPanel((previous) => changeHeaderPanel(previous, "login", open))
                }
                open={headerPanel === "login"}
              />
            </Header.ActionItem>
            <Header.ActionItem className="flex items-center">
              <MiniCart
                dictionary={d}
                locale={locale}
                onOpenChange={(open) =>
                  setHeaderPanel((previous) => changeHeaderPanel(previous, "cart", open))
                }
                open={headerPanel === "cart"}
              />
            </Header.ActionItem>
          </Header.Actions>
          <div className="hidden w-full min-w-0 max-w-n1-search md:block">
            <StorefrontSearch dictionary={d} locale={locale} />
          </div>
        </div>
        <DesktopCategoryNavigation
          categories={categories}
          dictionary={d}
          locale={locale}
          onOpenChange={(open) =>
            setHeaderPanel((current) => changeHeaderPanel(current, "categories", open))
          }
          open={headerPanel === "categories"}
        />
      </Header>
      <MobileNavigation
        categories={categories}
        dictionary={d}
        headerRef={headerRef}
        locale={locale}
        onOpenChange={(open) =>
          setHeaderPanel((current) => changeHeaderPanel(current, "navigation", open))
        }
        open={mobileMenuOpen}
      />
      <main className={compactContent ? undefined : "min-h-[50dvh]"} id="main">
        <ShellCategories value={categories}>{children}</ShellCategories>
      </main>
      <StorefrontFooter dictionary={d} locale={locale} />
      <Toaster
        closeLabel={d.notifications.close}
        label={d.notifications.label}
        loadingLabel={d.notifications.loading}
      />
    </div>
  );
};
