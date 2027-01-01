"use client";
import type { Dictionary } from "@/i18n";
import { useDictionary } from "./market-context";

// The global error view can render without the storefront stylesheet.
const retryButtonStyle = {
  background: "var(--color-button-bg-primary-base,#b70e15)",
  border: 0,
  borderRadius: 6,
  color: "#111",
  cursor: "pointer",
  fontSize: 16,
  fontWeight: 600,
  padding: "12px 24px",
};

/**
 * `storeName`: the brand's name, absent when the root layout itself failed (global error, no brand chrome).
 * `pending`: what `reset` started is still on its way; the button keeps its focus and takes no second click.
 * `dictionary`: the chrome language when no market provider is mounted (global error); else the market's.
 */
export const Unavailable = ({
  dictionary,
  pending = false,
  reset,
  storeName,
}: {
  dictionary?: Dictionary;
  pending?: boolean;
  reset: () => void;
  storeName?: string;
}) => {
  const marketDictionary = useDictionary();
  const { errorPages: copy, notifications } = dictionary ?? marketDictionary;
  return (
    <main
      style={{
        background: "var(--color-base,#f3f4f6)",
        display: "grid",
        fontFamily: "var(--font-sf-ext),var(--font-sf,Arial),sans-serif",
        minHeight: "100vh",
        padding: 24,
        placeItems: "center",
      }}
    >
      <section
        aria-labelledby="unavailable-title"
        style={{
          background: "white",
          border: "1px solid #e5e7eb",
          borderRadius: 12,
          boxShadow: "0 8px 32px #00000008",
          maxWidth: 620,
          padding: "40px 32px",
        }}
      >
        <p style={{ fontSize: 14, fontWeight: 800, letterSpacing: 2, marginBottom: 24 }}>
          {storeName === undefined ? (
            "DEMO"
          ) : (
            <>
              {storeName} <span style={{ fontWeight: 400, letterSpacing: 0 }}>· DEMO</span>
            </>
          )}
        </p>
        <h1
          id="unavailable-title"
          style={{ fontSize: 28, fontWeight: 700, lineHeight: 1.25, marginBottom: 16 }}
        >
          {copy.unavailableTitle}
        </h1>
        <p style={{ color: "#4b5563", fontSize: 16, lineHeight: 1.6, marginBottom: 24 }}>
          {copy.unavailableText}
        </p>
        <button
          aria-disabled={pending || undefined}
          onClick={pending ? undefined : reset}
          style={retryButtonStyle}
          type="button"
        >
          {copy.retry}
        </button>
        {pending && <output style={{ marginLeft: 16 }}>{notifications.loading}</output>}
        <p style={{ color: "#6b7280", fontSize: 13, marginTop: 24 }}>{copy.demoNote}</p>
      </section>
    </main>
  );
};
