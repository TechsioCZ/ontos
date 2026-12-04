"use client";

import StoreLink from "@/components/store-link";
import { useRouter } from "next/navigation";
import { useDictionary, useStoreHref } from "@/ontos/market-context";
import { Schema } from "effect";
import type { SubmitEvent } from "react";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { SearchForm } from "@techsio/ui-kit/molecules/search-form";

import { StorefrontWideShell } from "@/components/storefront-shell";
import { startNavigationProgress } from "@/components/navigation-start";

const isSearchQuery = Schema.is(Schema.String);

const NotFoundPage = () => {
  const router = useRouter();
  const storeHref = useStoreHref();
  const { actions, errorPages: copy } = useDictionary();

  const handleSearch = (event: SubmitEvent<HTMLFormElement>) => {
    const query = new FormData(event.currentTarget).get("q");

    if (isSearchQuery(query) && query.trim()) {
      const target = storeHref(`/vyhledavani?q=${encodeURIComponent(query.trim())}`);
      startNavigationProgress(target);
      router.push(target);
    }
  };

  return (
    <StorefrontWideShell fullBleed>
      <section aria-labelledby="not-found-title" className="sf-not-found">
        <div aria-hidden="true" className="sf-not-found__code">
          <span>4</span>
          <span className="sf-not-found__product">
            <span className="inline-block -rotate-[45deg] leading-none">🔩</span>
          </span>
          <span>4</span>
        </div>
        <div className="sf-not-found__copy">
          <h1 id="not-found-title">{copy.notFoundHeading}</h1>
          <p>{copy.notFoundText}</p>
        </div>
        <div className="sf-not-found__search">
          <strong>{copy.searchAgain}</strong>
          <SearchForm
            action={storeHref("/vyhledavani")}
            method="get"
            onSubmit={handleSearch}
            size="sm"
          >
            <SearchForm.Control>
              <SearchForm.Input name="q" placeholder={copy.searchPlaceholder} />
              <SearchForm.Button>{actions.search}</SearchForm.Button>
            </SearchForm.Control>
          </SearchForm>
        </div>
        <div className="sf-not-found__categories">
          <strong>{copy.categoriesIntro}</strong>
          <div>
            <LinkButton
              appearance="outline"
              as={StoreLink}
              href="/kategorie/srouby"
              severity="primary"
              size="sm"
            >
              {copy.screws}
            </LinkButton>
            <LinkButton
              appearance="outline"
              as={StoreLink}
              href="/kategorie/matice"
              severity="primary"
              size="sm"
            >
              {copy.nuts}
            </LinkButton>
            <LinkButton
              appearance="outline"
              as={StoreLink}
              href="/zavitove-tyce"
              severity="primary"
              size="sm"
            >
              {copy.threadedRods}
            </LinkButton>
          </div>
        </div>
        <LinkButton appearance="solid" as={StoreLink} href="/" severity="primary" size="md">
          {copy.backHome}
        </LinkButton>
      </section>
    </StorefrontWideShell>
  );
};

export default NotFoundPage;
