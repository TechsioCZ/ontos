import { readyForShoppers } from "@/ontos/readiness";

// Zerops' readiness probe (zerops.yaml deploy.readinessCheck, every 10 s for at most 3 min). A container whose landing
// never rendered must not replace one that serves, so the deploy then fails and the old container stays. The search
// memory is waited for only up to a minute (readiness.ts).
export const dynamic = "force-dynamic";

export const GET = () => {
  const ready = readyForShoppers(process.uptime());
  return new Response(ready ? "ready" : "warming", {
    headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
    status: ready ? 200 : 503,
  });
};
