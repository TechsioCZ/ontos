"use client";
import { Button } from "@techsio/ui-kit/atoms/button";
import { useRouter } from "next/navigation";

import { useDictionary } from "@/ontos/market-context";

/** The standard outage message of the storefront, in place of a blog that could not be read, with a retry. */
export const BlogOutage = () => {
  const router = useRouter();
  const copy = useDictionary().errorPages;
  return (
    <section aria-labelledby="blog-outage-title" className="sf-blog-outage">
      <h2 id="blog-outage-title">{copy.unavailableTitle}</h2>
      <p>{copy.unavailableText}</p>
      <Button onClick={() => router.refresh()} size="sm">
        {copy.retry}
      </Button>
    </section>
  );
};
