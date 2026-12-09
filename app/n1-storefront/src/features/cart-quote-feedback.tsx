"use client";

import type { Dictionary } from "@/i18n";
import { Button } from "@techsio/ui-kit/atoms/button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import type { CartQuoteFeedbackState } from "./cart-quote-state";
import { cartIssueText, globalCartIssues } from "./cart-validation";

const quoteNotice = (quote: CartQuoteFeedbackState, invalid: boolean, d: Dictionary) => {
  if (invalid) {
    return null;
  }
  if (quote.state === "scope-mismatch") {
    return d.shopping.marketChanged;
  }
  if (quote.state === "unavailable") {
    return d.shopping.quoteUnavailable;
  }
  if (quote.state === "ready" && quote.result?.outcome === "REJECTED") {
    return d.shopping.rejected;
  }
  return null;
};

export const CartQuoteFeedback = ({
  dictionary,
  invalid,
  onRetry: handleRetry,
  quote,
  retryDisabled = false,
}: {
  dictionary: Dictionary;
  invalid: boolean;
  onRetry?: (() => void) | undefined;
  quote: CartQuoteFeedbackState;
  retryDisabled?: boolean;
}) => {
  const notice = quoteNotice(quote, invalid, dictionary);
  const issues =
    !invalid && quote.state === "ready"
      ? globalCartIssues(quote.result?.issues ?? []).map((issue) =>
          cartIssueText(issue.code, dictionary.shopping.issues, dictionary.shopping.rejected),
        )
      : [];
  const messages = [...new Set([...(notice === null ? [] : [notice]), ...issues])];
  return (
    <>
      {messages.map((message) => (
        <StatusText key={message} status="error">
          {message}
        </StatusText>
      ))}
      {!invalid && quote.state === "unavailable" && handleRetry !== undefined && (
        <Button
          appearance="outline"
          disabled={retryDisabled}
          onClick={handleRetry}
          severity="secondary"
          size="sm"
          type="button"
        >
          {dictionary.shopping.retryQuote}
        </Button>
      )}
    </>
  );
};
