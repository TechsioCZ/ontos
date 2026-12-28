"use client";

import { MarketCurrencySchema } from "@app/merchandise-storefront-contracts/market-offers";
import { Predicate, Result, Schema } from "effect";
import Image from "next/image";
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

import type { StoreCurrency } from "@/lib/format";
import { describeCatalogPrice } from "@/lib/product-price";
import { useDictionary, useMoney, useStoreHref } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";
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
      productId: Schema.String,
      slug: Schema.String,
      stockLabel: Schema.optionalKey(Schema.String),
      stockTone: Schema.optionalKey(Schema.Literals(["in-stock", "limited-stock", "out-of-stock"])),
      variantLabel: Schema.optionalKey(Schema.String),
      variantSku: Schema.optionalKey(Schema.String),
    }),
  ),
  partial: Schema.optionalKey(Schema.Literal(true)),
  total: Schema.optionalKey(Schema.Number),
});
const failureSchema = Schema.Struct({ message: Schema.String });

type SuggestionData =
  | { kind: "category"; trail: string }
  | {
      currency: StoreCurrency;
      imageSrc: string;
      kind: "product";
      onOrder?: boolean;
      priceExcludesVat?: boolean;
      priceIsFrom: boolean;
      priceMinor: number;
      priceUnavailableReason?: string;
      stockLabel?: string;
      stockTone?: RemoteSearchResponse["items"][number]["stockTone"];
    };

const SuggestionPrice = (data: Extract<SuggestionData, { kind: "product" }>) => {
  const dictionary = useDictionary();
  const price = describeCatalogPrice(data, dictionary, useMoney());
  if (data.onOrder === true) {
    return null;
  }
  return price.kind === "unavailable" ? (
    <span
      aria-label={price.reason}
      className="shrink-0 whitespace-nowrap text-xs text-(--color-fg-secondary)"
      data-sf-search-price-unavailable=""
      role="note"
    >
      {price.label}
    </span>
  ) : (
    <strong className="shrink-0 whitespace-nowrap text-sm">
      {data.priceExcludesVat === true
        ? `${price.label} ${dictionary.product.excludingVat}`
        : price.label}
    </strong>
  );
};

const renderSuggestion: NonNullable<SearchSuggestionsProps<SuggestionData>["resultSlot"]> = (
  item,
) =>
  item.data !== undefined && (
    <span
      className="flex w-full min-w-0 items-center gap-(--dimension-12)"
      data-sf-search-result=""
    >
      {item.data.kind === "category" ? (
        <span className="flex size-(--dimension-32) shrink-0 items-center justify-center rounded-sm bg-(--color-fill-surface)">
          <Icon icon="icon-[mdi--folder-outline]" size="lg" />
        </span>
      ) : (
        <Image
          alt=""
          className="size-(--dimension-48) shrink-0 rounded-sm bg-base object-contain"
          height={48}
          src={item.data.imageSrc}
          width={48}
        />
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

const useRemoteSuggestions = (request: { attempt: number; query: string }, idle: boolean) => {
  const cs = useDictionary();
  // The browser only holds featured products and navigation, so all suggestions come from the BFF.
  const [remote, setRemote] = useState<
    Omit<typeof responseSchema.Type, "categories" | "partial" | "total"> & {
      categories: RemoteCategorySuggestion[];
      /** Set when the OntOS search failed: shown as an error with „Zkusit znovu“, never as 0 results. */
      error?: string;
      partial?: true;
      query: string;
      total: number;
    }
  >({
    categories: [],
    items: [],
    query: "",
    total: 0,
  });
  const seen = useRef(new Map<string, typeof remote>());
  const askedAgain = useRef(new Map<string, number>());
  const [partialRequest, setPartialRequest] = useState({ attempt: 0 });
  useEffect((): (() => void) | undefined => {
    const trimmedQuery = request.query.trim();
    if (trimmedQuery.length < 2 || idle) {
      return undefined;
    }
    const held = seen.current.get(trimmedQuery);
    if (held !== undefined) {
      setRemote(held);
      return undefined;
    }
    const controller = new AbortController();
    let again: number | undefined;
    const search = async () => {
      try {
        const response = await fetch("/api/ontos/search", {
          body: JSON.stringify({ q: trimmedQuery }),
          headers: { "content-type": "application/json", ...marketRequestHeaders() },
          method: "POST",
          signal: controller.signal,
        });
        const body: unknown = await response.json();
        const parsed = Schema.decodeUnknownResult(responseSchema)(body);
        if (!response.ok || Result.isFailure(parsed)) {
          const failure = Schema.decodeUnknownResult(failureSchema)(body);
          if (!controller.signal.aborted) {
            setRemote({
              categories: [],
              error:
                Result.isSuccess(failure) && failure.success.message.length > 0
                  ? failure.success.message
                  : cs.search.unavailable,
              items: [],
              query: trimmedQuery,
              total: 0,
            });
          }
          return;
        }
        const answer = parsed.success;
        if (controller.signal.aborted) {
          return;
        }
        const asked = askedAgain.current.get(trimmedQuery) ?? 0;
        const next: typeof remote = {
          categories: answer.categories === undefined ? [] : [...answer.categories],
          items: [...answer.items],
          query: trimmedQuery,
          total: answer.total ?? 0,
        };
        if (answer.partial === true) {
          // A partial answer is never shown as the whole answer: it stays loading (or its hits stay without the
          // „all results“ total) while the header asks again, and an answer still partial after the last ask is
          // an outage with „Zkusit znovu“, not „nothing found“.
          if (asked < 8) {
            askedAgain.current.set(trimmedQuery, asked + 1);
            again = window.setTimeout(
              () => setPartialRequest({ attempt: partialRequest.attempt + 1 }),
              0,
            );
          }
          if (asked >= 8 && next.items.length === 0 && next.categories.length === 0) {
            next.error = cs.search.unavailable;
          } else {
            next.partial = true;
          }
        } else {
          seen.current.set(trimmedQuery, next);
        }
        setRemote(next);
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        setRemote({
          categories: [],
          error:
            Predicate.isError(error) && error.name === "Error" && error.message.length > 0
              ? error.message
              : cs.search.unavailable,
          items: [],
          query: trimmedQuery,
          total: 0,
        });
      }
    };
    const timer = window.setTimeout(() => {
      void search();
    }, 300);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(again);
      controller.abort();
    };
  }, [request, idle, cs, partialRequest]);
  return {
    remote,
    retry: () => {
      askedAgain.current.clear();
      setRemote((current) => ({ ...current, error: "", query: "" }));
    },
  };
};

/** `initialQuery` is the results page's own q: the server renders it into the box before any script runs. */
export const HeaderSearch = ({ initialQuery = "" }: { initialQuery?: string }) => {
  const router = useRouter();
  const cs = useDictionary();
  const href = useStoreHref();
  const id = useId();
  const [request, setRequest] = useState({ attempt: 0, query: initialQuery });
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
  const idle = !open && trimmedQuery === initialQuery.trim();
  const { remote, retry } = useRemoteSuggestions(request, idle);
  const remoteCurrent = remote.query === trimmedQuery;
  const searchError = remoteCurrent ? remote.error : undefined;
  // A partial answer with nothing to show yet still reads as loading, never as „nothing found“.
  const remotePending = remoteCurrent && remote.partial === true;
  const searchLoading =
    ready &&
    (!remoteCurrent ||
      (remotePending && remote.items.length === 0 && remote.categories.length === 0));
  const remoteItems = remoteCurrent ? remote.items : [];
  const remoteTotal = remoteCurrent ? remote.total : 0;
  const remoteCategories = remoteCurrent ? remote.categories : [];
  const groups: SearchSuggestionGroup<SuggestionData>[] = [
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
            stockLabel: item.stockLabel,
            stockTone: item.stockTone,
          },
          href: href(path),
          label:
            (item.variantLabel ?? "").length > 0
              ? `${item.name} – ${item.variantLabel}`
              : item.name,
          value: `product:${item.productId}`,
        };
      }),
      label: cs.search.suggestions,
    },
  ];
  const resultsHref = href(`/vyhledavani?q=${encodeURIComponent(trimmedQuery)}`);

  const submit = () => {
    const input = formRef.current?.querySelector<HTMLInputElement>('input:not([type="hidden"])');
    const term = trimmedQuery || input?.value.trim();
    if ((term ?? "").length === 0) {
      input?.focus();
      return;
    }
    setOpen(false);
    const target = href(`/vyhledavani?q=${encodeURIComponent(term ?? "")}`);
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
                (searchError ?? "").length > 0 || searchLoading || remotePending ? null : (
                  <Link
                    as={StoreLink}
                    href={resultsHref}
                    onClick={() => setOpen(false)}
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
              inputValue={query}
              loading={searchLoading}
              loadingMessage={cs.search.loading}
              navigate={({ href: destinationHref }) => {
                setOpen(false);
                const destination = new URL(destinationHref, window.location.origin);
                const target = `${destination.pathname}${destination.search}${destination.hash}`;
                startNavigationProgress(target);
                startTransition(() => router.push(target));
              }}
              noResultsMessage={cs.search.noSuggestions}
              onInputValueChange={(value) => {
                setRequest((current) => ({ ...current, query: value }));
                setOpen(value.trim().length >= 2);
              }}
              onOpenChange={setOpen}
              onRetry={() => {
                retry();
                setRequest((current) => ({ ...current, attempt: current.attempt + 1 }));
              }}
              open={open && ready}
              placeholder={cs.search.placeholder}
              resultSlot={renderSuggestion}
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
