"use client";

import Image from "next/image";
import StoreLink from "@/components/store-link";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useTransition,
  type KeyboardEvent,
} from "react";
import { Link } from "@techsio/ui-kit/atoms/link";
import { Label } from "@techsio/ui-kit/atoms/label";
import { Icon } from "@techsio/ui-kit/atoms/icon";
import { SearchForm } from "@techsio/ui-kit/molecules/search-form";
import {
  SearchSuggestions,
  type SearchSuggestionGroup,
} from "@techsio/ui-kit/templates/search-suggestions";

import type { StoreCurrency } from "@/lib/format";
import { describeCatalogPrice } from "@/lib/product-price";
import { useDictionary, useMoney, useStoreHref } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";
import {
  searchHitPath,
  type RemoteCategorySuggestion,
  type RemoteSearchResponse,
} from "@/ontos/search-suggestions";
import { startNavigationProgress } from "@/components/navigation-start";

/** Runs while the HTML parses: text typed before hydration (even before this script is parsed) reaches the hidden q field, a pre-hydration native submit carries it, and it survives the streamed loading-shell swap and hydration. */
const EARLY_QUERY_SCRIPT = `(function(){var w=window,d=document;function hq(g){return g&&g.querySelector('input[type="hidden"][name="q"]')}function vis(g){return g.querySelector('input:not([type="hidden"])')}function fill(g,v){if(g.hasAttribute("data-sf-hydrated"))return;var q=hq(g);if(!q)return;q.value=v;g.setAttribute("data-sf-early-query",v);var t=vis(g);if(t&&t.value!==v)t.value=v;}function all(v){w.__sfEarlyQuery=v;var a=d.querySelectorAll("form");for(var i=0;i<a.length;i++)fill(a[i],v);}if(!w.__sfEarlyQueryInit){w.__sfEarlyQueryInit=1;d.addEventListener("input",function(e){var t=e.target,g=t&&t.form;if(!g||t.type==="hidden"||typeof t.value!=="string"||g.hasAttribute("data-sf-hydrated")||!hq(g))return;all(t.value);},true);d.addEventListener("submit",function(e){var g=e.target;if(!g||!g.hasAttribute||g.hasAttribute("data-sf-hydrated")||!hq(g))return;var t=vis(g);if(t&&t.value.trim())hq(g).value=t.value;},true);}var a=d.querySelectorAll("form");for(var i=0;i<a.length;i++){var g=a[i];if(g.hasAttribute("data-sf-hydrated")||!hq(g))continue;var t=vis(g);if(t&&t.value){all(t.value);break;}}if(w.__sfEarlyQuery)all(w.__sfEarlyQuery);})();`;

const isError = (value: unknown): value is Error =>
  value !== null && value !== undefined && Error.prototype.isPrototypeOf(value);
const isInput = (value: EventTarget): value is HTMLInputElement =>
  HTMLInputElement.prototype.isPrototypeOf(value);

type SuggestionData =
  | { kind: "category"; trail: string }
  | {
      kind: "product";
      imageSrc: string;
      priceMinor: number;
      priceIsFrom: boolean;
      priceUnavailableReason?: string;
      priceExcludesVat?: boolean;
      currency: StoreCurrency;
      stockLabel: string;
      stockTone: RemoteSearchResponse["items"][number]["stockTone"];
    };

/** `initialQuery` is the results page's own q: the server renders it into the box before any script runs. */
export function HeaderSearch({ initialQuery = "" }: { initialQuery?: string }) {
  const router = useRouter();
  const cs = useDictionary();
  const href = useStoreHref();
  const id = useId();
  const [query, setQuery] = useState(initialQuery);
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const form = formRef.current;
    if (!form) {
      return;
    }
    const early_ = window as unknown as { __sfEarlyQuery?: string };
    const early = (form.getAttribute("data-sf-early-query") ?? early_.__sfEarlyQuery ?? "").trim();
    // Consumed once: later client-rendered headers must not get this text back.
    early_.__sfEarlyQuery = undefined;
    form.setAttribute("data-sf-hydrated", "");
    // Text typed before hydration wins over the server's query, but never over text typed since.
    if (early) {
      setQuery((current) => (current.trim() && current !== initialQuery ? current : early));
    }
  }, [initialQuery]);
  const trimmedQuery = query.trim();
  const ready = trimmedQuery.length >= 2;
  // The results page's own query is already answered by the page: suggestions load once the shopper edits it.
  const idle = !open && trimmedQuery === initialQuery.trim();
  // The browser only holds featured products and navigation, so all suggestions come from the BFF.
  const [remote, setRemote] = useState<
    RemoteSearchResponse & {
      query: string;
      categories: RemoteCategorySuggestion[];
      /** Set when the OntOS search failed: shown as an error with „Zkusit znovu“, never as 0 results. */
      error?: string;
    }
  >({
    query: "",
    items: [],
    total: 0,
    categories: [],
  });
  const [searchAttempt, setSearchAttempt] = useState(0);
  // Answers already seen in this page: repeated or backspaced queries show at once.
  const seen = useRef(new Map<string, typeof remote>());
  // Terms whose answer came before all its parts were read: each is asked again after the usual pause, a few times at
  // most. The server holds each ask at most 0.6 s, so the missing part shows about when its shared read ends.
  const askedAgain = useRef(new Map<string, number>());
  useEffect(() => {
    if (!ready || idle) {
      return;
    }
    const held = seen.current.get(trimmedQuery);
    if (held !== undefined) {
      setRemote(held);
      return;
    }
    const controller = new AbortController();
    let again: number | undefined;
    // Ask once the shopper pauses: every new term is an owner search, so not one per keystroke while typing.
    const timer = window.setTimeout(() => {
      fetch("/api/ontos/search", {
        method: "POST",
        headers: { "content-type": "application/json", ...marketRequestHeaders() },
        body: JSON.stringify({ q: trimmedQuery }),
        signal: controller.signal,
      })
        .then(async (response) => {
          const body = (await response
            .json()
            .catch(() => ({}))) as Partial<RemoteSearchResponse> & {
            message?: unknown;
          };
          if (!response.ok || !Array.isArray(body.items)) {
            throw new Error(
              typeof body.message === "string" && body.message
                ? body.message
                : cs.search.unavailable,
            );
          }
          return body;
        })
        .then((body) => {
          const asked = askedAgain.current.get(trimmedQuery) ?? 0;
          const next = {
            query: trimmedQuery,
            items: body.items ?? [],
            total: typeof body.total === "number" ? body.total : 0,
            categories: Array.isArray(body.categories) ? body.categories : [],
            ...(body.partial === true && asked < 8 ? { partial: true as const } : {}),
          };
          // A partial answer is shown, never kept: the missing part fills in when it is asked again.
          if (body.partial !== true) {
            seen.current.set(trimmedQuery, next);
          } else if (asked < 8) {
            askedAgain.current.set(trimmedQuery, asked + 1);
            again = window.setTimeout(() => setSearchAttempt((attempt) => attempt + 1), 0);
          }
          setRemote(next);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) {
            return;
          }
          setRemote({
            query: trimmedQuery,
            items: [],
            total: 0,
            categories: [],
            error:
              isError(error) && error.name !== "TypeError" && error.message
                ? error.message
                : cs.search.unavailable,
          });
        });
    }, 300);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(again);
      controller.abort();
    };
  }, [ready, idle, trimmedQuery, searchAttempt, cs]);
  const remoteCurrent = remote.query === trimmedQuery;
  const searchError = remoteCurrent ? remote.error : undefined;
  // A partial answer with nothing to show yet still reads as loading, never as „nothing found“.
  const remotePending = remoteCurrent && remote.partial === true;
  const searchLoading =
    ready &&
    (!remoteCurrent ||
      (remotePending && remote.items.length === 0 && remote.categories.length === 0));
  const remoteItems = useMemo(() => (remoteCurrent ? remote.items : []), [remoteCurrent, remote]);
  const remoteTotal = remoteCurrent ? remote.total : 0;
  const remoteCategories = useMemo(
    () => (remoteCurrent ? remote.categories : []),
    [remoteCurrent, remote],
  );
  const groups = useMemo<SearchSuggestionGroup<SuggestionData>[]>(
    () => [
      {
        id: "categories",
        label: cs.search.categories,
        items: remoteCategories.map((category) => ({
          value: `category:${category.id}`,
          label: category.name,
          href: href(`/kategorie/${category.slug}`),
          data: { kind: "category" as const, trail: category.trail },
        })),
      },
      {
        id: "products",
        label: cs.search.suggestions,
        items: remoteItems.map((item) => {
          // The BFF routes an exact variant hit to that variant and several hits to the filtered table.
          const path = item.path ?? searchHitPath(item.slug, trimmedQuery, item.hasVariants);
          return {
            value: `product:${item.productId}`,
            label: item.variantLabel ? `${item.name} – ${item.variantLabel}` : item.name,
            href: href(path),
            data: {
              kind: "product",
              imageSrc: item.imageSrc,
              priceMinor: item.priceMinor,
              priceIsFrom: item.priceIsFrom,
              priceUnavailableReason: item.priceUnavailableReason,
              priceExcludesVat: item.priceExcludesVat,
              currency: item.currency,
              stockLabel: item.stockLabel,
              stockTone: item.stockTone,
            },
          };
        }),
      },
    ],
    [remoteCategories, remoteItems, trimmedQuery, cs, href],
  );
  const resultsHref = href(`/vyhledavani?q=${encodeURIComponent(trimmedQuery)}`);

  const submit = () => {
    const input = formRef.current?.querySelector<HTMLInputElement>('input:not([type="hidden"])');
    const term = trimmedQuery || input?.value.trim();
    if (!term) {
      input?.focus();
      return;
    }
    setOpen(false);
    const target = href(`/vyhledavani?q=${encodeURIComponent(term)}`);
    startNavigationProgress(target);
    startTransition(() => router.push(target));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (
      event.key === "Enter" &&
      isInput(event.target) &&
      !event.nativeEvent.isComposing &&
      !event.target.getAttribute("aria-activedescendant")
    ) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <>
      {/* Before the form: shoppers type and submit before a script parsed after the form would run. */}
      <script dangerouslySetInnerHTML={{ __html: EARLY_QUERY_SCRIPT }} />
      <SearchForm
        ref={formRef}
        action={href("/vyhledavani")}
        className="whitespace-normal"
        method="get"
        onKeyDown={handleKeyDown}
        onSubmit={submit}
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
              clearable={false}
              groups={groups}
              id={id}
              inputValue={query}
              navigate={({ href }) => {
                setOpen(false);
                const destination = new URL(href, window.location.origin);
                const target = `${destination.pathname}${destination.search}${destination.hash}`;
                startNavigationProgress(target);
                startTransition(() => router.push(target));
              }}
              noResultsMessage={cs.search.noSuggestions}
              loading={searchLoading}
              loadingMessage={cs.search.loading}
              error={
                searchError ? (
                  <span data-sf-search-error="">
                    <strong>{cs.search.failed}</strong> {searchError}
                  </span>
                ) : undefined
              }
              retryLabel={cs.search.retry}
              onRetry={() => {
                setRemote((current) => ({ ...current, query: "", error: undefined }));
                setSearchAttempt((attempt) => attempt + 1);
              }}
              onInputValueChange={(value) => {
                setQuery(value);
                setOpen(value.trim().length >= 2);
              }}
              onOpenChange={setOpen}
              open={open && ready}
              placeholder={cs.search.placeholder}
              size="md"
              allResultsLink={
                searchError || searchLoading || remotePending ? undefined : (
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
              resultSlot={(item) =>
                item.data && (
                  <span
                    data-sf-search-result=""
                    className="flex w-full min-w-0 items-center gap-(--dimension-12)"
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
                    <span
                      data-sf-search-result-label=""
                      className="grid min-w-0 flex-1 gap-(--dimension-4)"
                    >
                      <span className="line-clamp-2 whitespace-normal text-sm leading-tight">
                        {item.label}
                      </span>
                      {item.data.kind === "category" && item.data.trail && (
                        <span className="truncate text-xs text-(--color-fg-secondary)">
                          {item.data.trail}
                        </span>
                      )}
                      {item.data.kind === "product" && item.data.stockLabel && (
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
                )
              }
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
}

function SuggestionPrice(data: Extract<SuggestionData, { kind: "product" }>) {
  const dictionary = useDictionary();
  const price = describeCatalogPrice(data, dictionary, useMoney());
  return price.kind !== "unavailable" ? (
    <strong className="shrink-0 whitespace-nowrap text-sm">
      {data.priceExcludesVat && price.kind === "exact"
        ? `${price.label} ${dictionary.product.excludingVat}`
        : price.label}
    </strong>
  ) : (
    <span
      className="shrink-0 whitespace-nowrap text-xs text-(--color-fg-secondary)"
      data-sf-search-price-unavailable=""
      title={price.reason}
    >
      {price.label}
    </span>
  );
}
