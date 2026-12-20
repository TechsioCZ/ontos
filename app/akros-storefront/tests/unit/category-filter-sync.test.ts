import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";

import {
  CATEGORY_FILTER_DEBOUNCE_MS,
  categoryFilterHref,
  createCategoryFilterSync,
} from "@/lib/category-filter-sync";

const setup = (initialQuery = "") => {
  const navigate = rstest.fn<(query: string) => void>();
  const drafts: string[] = [];
  const sync = createCategoryFilterSync({ initialQuery, navigate, pathname: "/kategorie/srouby" });
  sync.subscribe(() => {
    drafts.push(sync.getDraft());
  });
  return { drafts, navigate, sync };
};

beforeEach(() => {
  rstest.useFakeTimers();
});

afterEach(() => {
  rstest.useRealTimers();
});

describe("category filter URL", () => {
  it("keeps only a non-empty trimmed q and starts on page 1", () => {
    expect(categoryFilterHref("/kategorie/srouby", "  DIN 933 ")).toBe(
      "/kategorie/srouby?q=DIN+933",
    );
    expect(categoryFilterHref("/kategorie/srouby", "   ")).toBe("/kategorie/srouby");
  });
});

describe("category filter debounce", () => {
  it("shows the typed text at once and asks for the list once, after the pause", () => {
    const { drafts, navigate, sync } = setup();
    sync.input("d");
    rstest.advanceTimersByTime(CATEGORY_FILTER_DEBOUNCE_MS - 1);
    sync.input("di");
    rstest.advanceTimersByTime(CATEGORY_FILTER_DEBOUNCE_MS - 1);
    sync.input("din");
    expect(drafts).toEqual(["d", "di", "din"]);
    expect(navigate).not.toHaveBeenCalled();
    rstest.advanceTimersByTime(CATEGORY_FILTER_DEBOUNCE_MS);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("din");
  });

  it("flushes at once on Enter and does not ask again when the text is unchanged", () => {
    const { navigate, sync } = setup("din");
    sync.input("din ");
    sync.flush();
    expect(navigate).not.toHaveBeenCalled();
    sync.input("din 933");
    sync.flush();
    expect(navigate).toHaveBeenCalledWith("din 933");
    rstest.advanceTimersByTime(CATEGORY_FILTER_DEBOUNCE_MS * 2);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("clears instantly, dropping a pending debounced query", () => {
    const { drafts, navigate, sync } = setup("din");
    sync.input("din 9");
    sync.clear();
    expect(drafts.at(-1)).toBe("");
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("");
    rstest.advanceTimersByTime(CATEGORY_FILTER_DEBOUNCE_MS * 2);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("does nothing after dispose", () => {
    const { navigate, sync } = setup();
    sync.input("din");
    sync.dispose();
    rstest.advanceTimersByTime(CATEGORY_FILTER_DEBOUNCE_MS * 2);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("category filter answers", () => {
  it("never lets a stale answer overwrite what the shopper typed", () => {
    const { drafts, navigate, sync } = setup();
    sync.input("di");
    rstest.advanceTimersByTime(CATEGORY_FILTER_DEBOUNCE_MS);
    sync.input("din");
    rstest.advanceTimersByTime(CATEGORY_FILTER_DEBOUNCE_MS);
    expect(navigate.mock.calls).toEqual([["di"], ["din"]]);
    // The answer for "di" arrives after "din" was requested, then the answer for "din".
    sync.received("di");
    expect(drafts).toEqual(["di", "din"]);
    sync.received("din");
    expect(drafts).toEqual(["di", "din"]);
  });

  it("ignores an answer for text the shopper is still typing past", () => {
    const { drafts, sync } = setup();
    sync.input("di");
    rstest.advanceTimersByTime(CATEGORY_FILTER_DEBOUNCE_MS);
    sync.input("din");
    sync.received("di");
    expect(drafts).toEqual(["di", "din"]);
  });

  it("follows the URL on back/forward once no request is waiting", () => {
    const { drafts, navigate, sync } = setup("din");
    sync.received("din");
    expect(drafts).toEqual([]);
    sync.received("šrouby");
    expect(drafts).toEqual(["šrouby"]);
    // The adopted URL is now the baseline: re-typing it asks for nothing.
    sync.input("šrouby ");
    sync.flush();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("settles after its own answer, so a later URL change is adopted", () => {
    const { drafts, sync } = setup();
    sync.input("din");
    rstest.advanceTimersByTime(CATEGORY_FILTER_DEBOUNCE_MS);
    sync.received("din");
    sync.received("");
    expect(drafts).toEqual(["din", ""]);
  });
});
