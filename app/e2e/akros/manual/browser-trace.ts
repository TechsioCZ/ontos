/**
 * A W3C trace of its own for every request the guard lets through, and the join back to the record of that request.
 * The IDs are random: nothing in them comes from the guest, the page or this machine. Pure rules, no browser.
 */
import { randomBytes } from 'node:crypto';

/** What the shop's own timing calls `traceId`, and the header that carries it there. */
export function newTrace(): { traceId: string; traceparent: string } {
  const traceId = randomBytes(16).toString('hex');
  return { traceId, traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01` };
}

/** CDP replaces all headers or none, so the others are handed back as they came. */
export function withTrace(headers: Readonly<Record<string, string>>, traceparent: string) {
  const others = Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'traceparent');
  return [...others, ['traceparent', traceparent] as const].map(([name, value]) => ({ name, value }));
}

export interface Hop {
  method: string;
  url: string;
}
interface Traced {
  traceId?: string;
}

/**
 * The guard and the network log tell of a request separately and in no promised order. All hops of a redirect share one
 * network ID, so a trace is joined to the hop with the same method and address. Addresses stay in here.
 */
export class Traces {
  private readonly hops = new Map<string, { hop: Hop; record: Traced }>();
  private readonly early = new Map<string, { hop: Hop; traceId: string }[]>();

  /** The guard let this hop go with this trace. */
  paused(id: string, hop: Hop, traceId: string): void {
    const known = this.hops.get(id);
    if (known && known.record.traceId === undefined && isSame(known.hop, hop)) known.record.traceId = traceId;
    else this.early.set(id, [...(this.early.get(id) ?? []), { hop, traceId }]);
  }

  /** The network log opened a record for this hop. */
  sent(id: string, hop: Hop, record: Traced): void {
    this.hops.set(id, { hop, record });
    const early = this.early.get(id) ?? [];
    const index = early.findIndex((entry) => isSame(entry.hop, hop));
    if (index === -1) return;
    record.traceId = early[index]?.traceId;
    this.early.set(id, early.slice(index + 1));
  }

  /** The last hop is over. */
  end(id: string): void {
    this.hops.delete(id);
    this.early.delete(id);
  }

  clear(): void {
    this.hops.clear();
    this.early.clear();
  }
}

const isSame = (one: Hop, other: Hop) => one.method === other.method && one.url === other.url;
