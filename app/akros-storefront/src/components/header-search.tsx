"use client";

import { MarketCurrencySchema } from "@app/merchandise-storefront-contracts/market-offers";
import { SEARCH_QUERY_MAX_LENGTH } from "@app/merchandise-storefront-contracts/search-text";
import { Predicate, Result, Schema, Struct } from "effect";
import Image from "next/image";
import { needsMediaSession } from "@/ontos/media-path";
import StoreLink from "@/components/store-link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";
import type { KeyboardEvent } from "react";
import { Link } from "@techsio/ui-kit/atoms/link";
import { Label } from "@techsio/ui-kit/atoms/label";
import { Icon } from "@techsio/ui-kit/atoms/icon";
import { SearchForm } from "@techsio/ui-kit/molecules/search-form";
import { SearchSuggestions } from "@techsio/ui-kit/templates/search-suggestions";
import type {
  SearchSuggestionGroup,
  SearchSuggestionsProps,
} from "@techsio/ui-kit/templates/search-suggestions";

import { useCheckoutAccount, useHeaderSession } from "@/features/account/header-session";
import type { StoreCurrency } from "@/lib/format";
import { describeCatalogPrice } from "@/lib/product-price";
import { useDictionary, useMarket, useMoney, useStoreHref } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { SEARCH_QUERY_MIN_LENGTH } from "@/ontos/search-query";
import { searchHitPath } from "@/ontos/search-suggestions";
import type { RemoteCategorySuggestion, RemoteSearchResponse } from "@/ontos/search-suggestions";
import { startNavigationProgress } from "@/components/navigation-start";

/** Runs while the HTML parses: text typed before hydration (even before this script is parsed) reaches the hidden q field, a pre-hydration native submit carries it, and it survives the streamed loading-shell swap and hydration. */
const EARLY_QUERY_SCRIPT = `(function(){var w=window,d=document;function hq(g){return g&&g.querySelector('input[type="hidden"][name="q"]')}function vis(g){return g.querySelector('input:not([type="hidden"])')}function fill(g,v){if(g.hasAttribute("data-sf-hydrated"))return;var q=hq(g);if(!q)return;q.value=v;g.setAttribute("data-sf-early-query",v);var t=vis(g);if(t&&t.value!==v)t.value=v;}function all(v){w.__sfEarlyQuery=v;var a=d.querySelectorAll("form");for(var i=0;i<a.length;i++)fill(a[i],v);}if(!w.__sfEarlyQueryInit){w.__sfEarlyQueryInit=1;d.addEventListener("input",function(e){var t=e.target,g=t&&t.form;if(!g||t.type==="hidden"||typeof t.value!=="string"||g.hasAttribute("data-sf-hydrated")||!hq(g))return;all(t.value);},true);d.addEventListener("submit",function(e){var g=e.target;if(!g||!g.hasAttribute||g.hasAttribute("data-sf-hydrated")||!hq(g))return;var t=vis(g);if(t&&t.value.trim())hq(g).value=t.value;},true);}var a=d.querySelectorAll("form");for(var i=0;i<a.length;i++){var g=a[i];if(g.hasAttribute("data-sf-hydrated")||!hq(g))continue;var t=vis(g);if(t&&t.value){all(t.value);break;}}if(w.__sfEarlyQuery)all(w.__sfEarlyQuery);})();`;

const responseSchema = Schema.Struct({
  categories: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        slug: Schema.String,
        trail: Schema.String,
      }),
    ),
  ),
  content: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["article", "page"]),
        name: Schema.String,
        path: Schema.String,
      }),
    ),
  ),
  items: Schema.Array(
    Schema.Struct({
      currency: MarketCurrencySchema,
      hasVariants: Schema.Boolean,
      imageSrc: Schema.String,
      name: Schema.String,
      onOrder: Schema.optionalKey(Schema.Literal(true)),
      path: Schema.optionalKey(Schema.String),
      priceExcludesVat: Schema.optionalKey(Schema.Literal(true)),
      priceIsFrom: Schema.Boolean,
      priceMinor: Schema.Number,
      priceUnavailableReason: Schema.optionalKey(Schema.String),
      priceWithheld: Schema.optionalKey(Schema.Literal(true)),
      productId: Schema.String,
      slug: Schema.String,
      stockLabel: Schema.optionalKey(Schema.String),
      stockTone: Schema.optionalKey(Schema.Literals(["in-stock", "limited-stock", "out-of-stock"])),
      variantLabel: Schema.optionalKey(Schema.String),
      variantSku: Schema.optionalKey(Schema.String),
    }),
  ),
  pricesPending: Schema.optionalKey(Schema.Literal(true)),
  total: Schema.optionalKey(Schema.Number),
});
const failureSchema = Schema.Struct({ message: Schema.String });

type SuggestionData =
  | { kind: "category" | "article" | "page" | "recent"; trail: string }
  | {
      currency: StoreCurrency;
      imageSrc: string;
      kind: "product";
      onOrder?: boolean;
      priceExcludesVat?: boolean;
      priceIsFrom: boolean;
      priceMinor: number;
      priceUnavailableReason?: string;
      priceWithheld?: boolean;
      stockLabel?: string;
      stockTone?: RemoteSearchResponse["items"][number]["stockTone"];
    };

/** One width for „loading“, the price and „unavailable“: the name beside it does not wrap anew when the price comes. */
const PRICE_SLOT = "min-w-28 shrink-0 whitespace-nowrap text-end sm:min-w-36";
const SuggestionPrice = (data: Extract<SuggestionData, { kind: "product" }>) => {
  const dictionary = useDictionary();
  const price = describeCatalogPrice(data, dictionary, useMoney());
  if (data.onOrder === true) {
    return null;
  }
  if (data.priceWithheld === true) {
    return (
      <span
        className={`${PRICE_SLOT} text-xs text-(--color-fg-secondary)`}
        data-sf-search-price-loading=""
      >
        {dictionary.product.priceLoading}
      </span>
    );
  }
  return price.kind === "unavailable" ? (
    <span
      aria-label={`${price.label}. ${price.reason}`}
      className={`${PRICE_SLOT} text-xs text-(--color-fg-secondary)`}
      data-sf-search-price-unavailable=""
      role="note"
    >
      {price.label}
    </span>
  ) : (
    <strong className={`${PRICE_SLOT} text-sm`}>
      {data.priceExcludesVat === true
        ? `${price.label} ${dictionary.product.excludingVat}`
        : price.label}
    </strong>
  );
};

const suggestionIcons = {
  article: "icon-[mdi--file-document-outline]",
  category: "icon-[mdi--folder-outline]",
  page: "icon-[mdi--file-document-outline]",
  recent: "icon-[mdi--history]",
} as const;

type SuggestionSlot = NonNullable<SearchSuggestionsProps<SuggestionData>["resultSlot"]>;
const renderSuggestion = (item: Parameters<SuggestionSlot>[0], business = false) =>
  item.data !== undefined && (
    <span
      className="flex w-full min-w-0 items-center gap-(--dimension-12)"
      data-sf-search-result=""
    >
      {item.data.kind === "product" ? (
        <Image
          alt=""
          className="size-(--dimension-48) shrink-0 rounded-sm bg-base object-contain"
          height={48}
          src={item.data.imageSrc}
          unoptimized={needsMediaSession(item.data.imageSrc, business)}
          width={48}
        />
      ) : (
        <span className="flex size-(--dimension-32) shrink-0 items-center justify-center rounded-sm bg-(--color-fill-surface)">
          <Icon icon={suggestionIcons[item.data.kind]} size="lg" />
        </span>
      )}
      <span className="grid min-w-0 flex-1 gap-(--dimension-4)" data-sf-search-result-label="">
        <span className="line-clamp-2 whitespace-normal text-sm leading-tight">{item.label}</span>
        {item.data.kind === "category" && item.data.trail.length > 0 && (
          <span className="truncate text-xs text-(--color-fg-secondary)">{item.data.trail}</span>
        )}
        {item.data.kind === "product" && (item.data.stockLabel ?? "").length > 0 && (
          <span
            className="truncate text-xs data-[stock=in-stock]:text-product-card-stock-fg-in-stock data-[stock=limited-stock]:text-product-card-stock-fg-limited-stock data-[stock=out-of-stock]:text-product-card-stock-fg-out-of-stock"
            data-sf-search-stock=""
            data-stock={item.data.stockTone}
          >
            {item.data.stockLabel}
          </span>
        )}
      </span>
      {item.data.kind === "product" ? (
        <SuggestionPrice {...item.data} />
      ) : (
        <Icon className="shrink-0" icon="token-icon-chevron-right" size="sm" />
      )}
    </span>
  );

/** A short pause in typing: the server answers from memory, so waiting longer only delays the hits. */
const TYPING_PAUSE_MS = 120;
interface SuggestionRequest {
  attempt: number;
  query: string;
  /** Changes when the box is emptied: the hits of the search before it are not shown again. */
  search: number;
}

type AnsweredItem = (typeof responseSchema.Type)["items"][number];
/** The price a hit was waiting for is not coming. */
const withoutPendingPrice = (item: AnsweredItem): AnsweredItem =>
  item.priceWithheld === true
    ? { ...Struct.omit(item, ["priceWithheld"]), priceUnavailableReason: "missing-price" }
    : item;

const withoutPendingPrices = <Shown extends { items: readonly AnsweredItem[] }>(shown: Shown) => ({
  ...shown,
  items: shown.items.map(withoutPendingPrice),
});

const useRemoteSuggestions = (request: SuggestionRequest, idle: boolean, market: string) => {
  const cs = useDictionary();
  const admission = useCheckoutAccount();
  // The browser only holds featured products and navigation, so all suggestions come from the BFF.
  const [remote, setRemote] = useState<
    Omit<typeof responseSchema.Type, "categories" | "content" | "pricesPending" | "total"> & {
      admission: typeof admission;
      categories: RemoteCategorySuggestion[];
      content: NonNullable<typeof responseSchema.Type.content>;
      /** Set when the OntOS search failed: shown as an error with „Zkusit znovu“, never as 0 results. */
      error?: string;
      market: string;
      query: string;
      request: typeof request;
      total: number;
    }
  >({
    admission,
    categories: [],
    content: [],
    items: [],
    market,
    query: "",
    request,
    total: 0,
  });
  useEffect((): (() => void) | undefined => {
    const trimmedQuery = request.query.trim();
    if (trimmedQuery.length < 2 || idle) {
      return undefined;
    }
    const controller = new AbortController();
    const search = async (prices: boolean) => {
      const fail = (error: string) => {
        if (controller.signal.aborted) {
          return;
        }
        if (prices) {
          // The hits stand; only the prices they were waiting for are not coming.
          setRemote(withoutPendingPrices);
        } else {
          setRemote({
            admission,
            categories: [],
            content: [],
            error,
            items: [],
            market,
            query: trimmedQuery,
            request,
            total: 0,
          });
        }
      };
      try {
        const response = await fetch("/api/ontos/search", {
          body: JSON.stringify(prices ? { prices, q: trimmedQuery } : { q: trimmedQuery }),
          headers: { "content-type": "application/json", ...marketRequestHeaders() },
          method: "POST",
          signal: controller.signal,
        });
        const body: unknown = await response.json();
        const parsed = Schema.decodeUnknownResult(responseSchema)(body);
        if (!response.ok || Result.isFailure(parsed)) {
          const failure = Schema.decodeUnknownResult(failureSchema)(body);
          fail(
            Result.isSuccess(failure) && failure.success.message.length > 0
              ? failure.success.message
              : cs.search.unavailable,
          );
          return;
        }
        const answer = parsed.success;
        if (controller.signal.aborted) {
          return;
        }
        setRemote({
          admission,
          categories: answer.categories === undefined ? [] : [...answer.categories],
          content: answer.content ?? [],
          items: [...answer.items],
          market,
          query: trimmedQuery,
          request,
          total: answer.total ?? 0,
        });
        if (answer.pricesPending === true && !prices) {
          await search(true);
        }
      } catch (error) {
        fail(
          Predicate.isError(error) && error.name === "Error" && error.message.length > 0
            ? error.message
            : cs.search.unavailable,
        );
      }
    };
    const timer = window.setTimeout(() => {
      void search(false);
    }, TYPING_PAUSE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [request, idle, cs, admission, market]);
  const known =
    remote.admission === admission &&
    remote.market === market &&
    remote.request.search === request.search &&
    remote.query !== "";
  const current = known && remote.request === request && remote.query === request.query.trim();
  // While the next word loads, the hits of the word before it stay in place.
  const shown =
    known &&
    (current || remote.items.length + remote.categories.length + remote.content.length > 0);
  return {
    categories: shown ? remote.categories : [],
    content: shown ? remote.content : [],
    current,
    error: current ? remote.error : undefined,
    items: shown ? remote.items : [],
    loading: !shown,
    total: current ? remote.total : 0,
  };
};

// An admission is replaced on every session publication, including authenticated → authenticated.
// Keep only submitted text in this document, never prices, account identifiers or browser storage.
interface RecentTerms {
  market: string;
  terms: string[];
}
const recentTerms = new WeakMap<object, RecentTerms>();

const useRecentSearches = (query: string, market: string) => {
  const admission = useCheckoutAccount();
  const session = useHeaderSession();
  const scope = session === "anonymous" || session === "authenticated" ? admission : null;
  const [recent, setRecent] = useState<RecentTerms & { scope: typeof scope }>();
  const savedTerms = () => {
    const saved = scope && recentTerms.get(scope);
    return saved && saved.market === market ? saved.terms : [];
  };
  const remember = (term: string) => {
    if (scope && term.length >= SEARCH_QUERY_MIN_LENGTH && term.length <= SEARCH_QUERY_MAX_LENGTH) {
      recentTerms.set(scope, {
        market,
        terms: [term, ...savedTerms().filter((entry) => entry !== term)].slice(0, 5),
      });
    }
  };
  const history =
    query === "" && recent?.scope === scope && recent.market === market ? recent.terms : [];
  const recall = () => {
    const terms = savedTerms();
    setRecent({ market, scope, terms });
    return terms.length > 0 && query === "";
  };
  return { history, recall, remember };
};

/** `initialQuery` is the results page's own q: the server renders it into the box before any script runs. */
export const HeaderSearch = ({ initialQuery = "" }: { initialQuery?: string }) => {
  const router = useRouter();
  const cs = useDictionary();
  const href = useStoreHref();
  const market = useMarket();
  // A refresh can replace the provider object. Channel and market, not object identity or language alone, scope results.
  const searchMarket = JSON.stringify([
    market?.brand,
    market?.business,
    market?.marketCode,
    market?.locale,
    market?.currency,
    market?.configured,
  ]);
  const id = useId();
  const [request, setRequest] = useState<SuggestionRequest>({
    attempt: 0,
    query: initialQuery,
    search: 0,
  });
  const { query } = request;
  const serverQuery = useRef(initialQuery);
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const form = formRef.current;
    if (form === null) {
      return;
    }
    const storedQuery = "__sfEarlyQuery" in window ? window.__sfEarlyQuery : "";
    const early = (
      form.dataset.sfEarlyQuery ??
      Result.getOrElse(Schema.decodeUnknownResult(Schema.String)(storedQuery), () => "")
    ).trim();
    if ("__sfEarlyQuery" in window) {
      delete window.__sfEarlyQuery;
    }
    form.dataset.sfHydrated = "";
    // Text typed before hydration wins over the server's query, but never over text typed since.
    if (early.length > 0) {
      setRequest((current) =>
        current.query.trim().length > 0 && current.query !== serverQuery.current
          ? current
          : { ...current, query: early },
      );
    }
  }, []);
  const trimmedQuery = query.trim();
  const ready = trimmedQuery.length >= 2;
  // The results page's own query is already answered by the page: suggestions load once the shopper edits it.
  const {
    categories: remoteCategories,
    content,
    current: answered,
    error: searchError,
    items: remoteItems,
    loading,
    total: remoteTotal,
  } = useRemoteSuggestions(request, !open, searchMarket);
  const searchLoading = ready && loading;
  const { history, recall, remember } = useRecentSearches(trimmedQuery, searchMarket);
  const groups: SearchSuggestionGroup<SuggestionData>[] = [
    {
      id: "recent",
      items: history.map((term) => ({
        data: { kind: "recent" as const, trail: "" },
        href: href(`/vyhledavani?q=${encodeURIComponent(term)}`),
        label: term,
        value: `recent:${term}`,
      })),
    },
    {
      id: "categories",
      items: remoteCategories.map((category) => ({
        data: { kind: "category" as const, trail: category.trail },
        href: href(`/kategorie/${category.slug}`),
        label: category.name,
        value: `category:${category.id}`,
      })),
      label: cs.search.categories,
    },
    {
      id: "products",
      items: remoteItems.map((item) => {
        // The BFF routes an exact variant hit to that variant and several hits to the filtered table.
        const path = item.path ?? searchHitPath(item.slug, trimmedQuery, item.hasVariants);
        return {
          data: {
            currency: item.currency,
            imageSrc: item.imageSrc,
            kind: "product",
            onOrder: item.onOrder,
            priceExcludesVat: item.priceExcludesVat,
            priceIsFrom: item.priceIsFrom,
            priceMinor: item.priceMinor,
            priceUnavailableReason: item.priceUnavailableReason,
            priceWithheld: item.priceWithheld,
            stockLabel: item.stockLabel,
            stockTone: item.stockTone,
          },
          href: href(path),
          label: [item.name, item.variantLabel, item.variantSku].filter(Boolean).join(" – "),
          value: `product:${item.productId}`,
        };
      }),
      label: cs.search.suggestions,
    },
  ];
  for (const kind of ["article", "page"] as const) {
    groups.push({
      id: kind,
      items: content.flatMap((entry) =>
        entry.kind === kind
          ? [
              {
                data: { kind, trail: "" },
                href: href(entry.path),
                label: entry.name,
                value: `${kind}:${entry.path}`,
              },
            ]
          : [],
      ),
      label: kind === "article" ? cs.header.blog : cs.header.information,
    });
  }
  const resultsHref = href(`/vyhledavani?q=${encodeURIComponent(trimmedQuery)}`);

  const submit = () => {
    const input = formRef.current?.querySelector<HTMLInputElement>('input:not([type="hidden"])');
    const term = trimmedQuery || input?.value.trim();
    if ((term ?? "").length === 0) {
      input?.focus();
      return;
    }
    setOpen(false);
    remember(term ?? "");
    const [hit] = remoteItems;
    const exact =
      answered &&
      remoteTotal === 1 &&
      remoteItems.length === 1 &&
      hit.variantSku?.trim() === term &&
      hit.path?.includes("?variantIds=") === true;
    const target =
      exact && hit.path !== undefined
        ? href(hit.path)
        : href(`/vyhledavani?q=${encodeURIComponent(term ?? "")}`);
    startNavigationProgress(target);
    startTransition(() => router.push(target));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (
      event.key === "Enter" &&
      Schema.is(Schema.instanceOf(HTMLInputElement))(event.target) &&
      !event.nativeEvent.isComposing &&
      (event.target.getAttribute("aria-activedescendant") ?? "").length === 0
    ) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <>
      {/* Before the form: shoppers type and submit before a script parsed after the form would run. */}
      <script>{EARLY_QUERY_SCRIPT}</script>
      <SearchForm
        action={href("/vyhledavani")}
        className="whitespace-normal"
        method="get"
        onKeyDown={handleKeyDown}
        onSubmit={submit}
        ref={formRef}
        size="md"
      >
        <Label className="sr-only" htmlFor={`${id}-input`}>
          {cs.search.label}
        </Label>
        <input name="q" type="hidden" value={query} />
        <SearchForm.Control>
          {/* SearchSuggestions has no trigger-visibility prop; the existing submit button owns this action. */}
          <div className="min-w-0 flex-1 [&_[data-part=trigger]]:hidden [&_[data-part=content]]:max-h-[min(70vh,var(--dimension-container-xl),var(--available-height))]">
            <SearchSuggestions
              allResultsLink={
                !ready || (searchError ?? "").length > 0 || !answered ? null : (
                  <Link
                    as={StoreLink}
                    href={resultsHref}
                    onClick={() => {
                      remember(trimmedQuery);
                      setOpen(false);
                    }}
                    size="current"
                  >
                    {cs.search.allResults(remoteTotal)}
                  </Link>
                )
              }
              clearable={false}
              error={
                (searchError ?? "").length > 0 ? (
                  <span data-sf-search-error="">
                    <strong>{cs.search.failed}</strong> {searchError}
                  </span>
                ) : null
              }
              groups={groups}
              id={id}
              inputProps={{
                onFocus: () => {
                  if (recall()) {
                    setOpen(true);
                  }
                },
              }}
              inputValue={query}
              loading={searchLoading}
              loadingMessage={cs.search.loading}
              navigate={({ href: destinationHref }) => {
                remember(trimmedQuery);
                setOpen(false);
                const destination = new URL(destinationHref, window.location.origin);
                const target = `${destination.pathname}${destination.search}${destination.hash}`;
                startNavigationProgress(target);
                startTransition(() => router.push(target));
              }}
              noResultsMessage={cs.search.noSuggestions}
              onInputValueChange={(value) => {
                const searched = value.trim().length >= 2;
                setRequest((current) => ({
                  ...current,
                  query: value,
                  search: searched ? current.search : current.search + 1,
                }));
                setOpen(searched);
              }}
              onOpenChange={setOpen}
              onRetry={() => {
                setRequest((current) => ({ ...current, attempt: current.attempt + 1 }));
              }}
              open={open && (ready || history.length > 0)}
              openOnClick={history.length > 0}
              placeholder={cs.search.placeholder}
              resultSlot={(item) => renderSuggestion(item, market?.business)}
              retryLabel={cs.search.retry}
              size="md"
            />
          </div>
          <SearchForm.Button
            aria-label={cs.actions.search}
            iconSize="lg"
            isLoading={pending}
            showSearchIcon
          />
        </SearchForm.Control>
      </SearchForm>
    </>
  );
};
