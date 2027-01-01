import { act, cleanup, render, screen } from "@testing-library/react";
import { ErrorBoundary } from "next/dist/client/components/error-boundary";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { startTransition, use, useMemo, useState } from "react";
import { afterEach, expect, it, rstest } from "@rstest/core";
import CategoryError from "@/app/kategorie/[slug]/error";
import { StorefrontProviders } from "../support/storefront";

afterEach(() => {
  cleanup();
  rstest.restoreAllMocks();
});

const ignore = () => {};
/** The server's answer as the browser holds it: a failed one stays failed until the router reads the page again. */
const List = ({ answer }: { answer: Promise<string> }) => <p>{use(answer)}</p>;
const Category = ({ first, read }: { first: Promise<string>; read: () => Promise<string> }) => {
  const [answer, setAnswer] = useState(first);
  const router = useMemo(
    () => ({
      back: ignore,
      bfcacheId: "0",
      forward: ignore,
      prefetch: ignore,
      push: ignore,
      refresh: () => startTransition(() => setAnswer(read())),
      replace: ignore,
    }),
    [read],
  );
  return (
    <AppRouterContext.Provider value={router}>
      <StorefrontProviders>
        <ErrorBoundary errorComponent={CategoryError}>
          <List answer={answer} />
        </ErrorBoundary>
      </StorefrontProviders>
    </AppRouterContext.Provider>
  );
};
const again = () => screen.getByRole("button", { name: "Zkusit znovu" });
const click = async () => {
  await act(async () => {
    again().click();
    await Promise.resolve();
  });
};
const waits = () => again().getAttribute("aria-disabled") === "true";

it("reads a failed category again once however often its button is clicked meanwhile", async () => {
  rstest.spyOn(console, "error").mockImplementation(ignore);
  const answers = [Promise.withResolvers<string>(), Promise.withResolvers<string>()] as const;
  const read = rstest.fn<() => Promise<string>>();
  read.mockReturnValueOnce(answers[0].promise).mockReturnValueOnce(answers[1].promise);
  const failed = Promise.reject<string>(new Error("The list could not be read"));
  await act(async () => {
    render(<Category first={failed} read={read} />);
    await Promise.allSettled([failed]);
  });
  expect(waits()).toBe(false);
  expect(read).not.toHaveBeenCalled();

  await click();
  await click();
  await click();
  expect(waits()).toBe(true);
  expect(screen.getByRole("status").textContent).toBe("Probíhá…");
  expect(read).toHaveBeenCalledTimes(1);

  // Still down: the button is free again, and nothing is asked until it is clicked.
  await act(async () => {
    answers[0].reject(new Error("Still down"));
    await Promise.allSettled([answers[0].promise]);
  });
  expect(waits()).toBe(false);
  expect(screen.queryByRole("status")).toBeNull();
  expect(read).toHaveBeenCalledTimes(1);

  await click();
  await click();
  await act(async () => {
    answers[1].resolve("0,61 Kč");
    await answers[1].promise;
  });
  expect(screen.getByText("0,61 Kč")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Zkusit znovu" })).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});
