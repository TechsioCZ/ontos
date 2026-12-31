const escapedLessThan = String.raw`\u003c`;

/** Catalog text must remain data even when it contains a closing script tag. */
export const StructuredData = ({
  data,
}: {
  data: { "@context": string; "@graph": readonly { "@type": string }[] };
}) => (
  <script type="application/ld+json">
    {JSON.stringify(data).replaceAll("<", escapedLessThan)}
  </script>
);
