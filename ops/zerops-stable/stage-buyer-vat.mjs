import { isDeepStrictEqual } from 'node:util';

export const VAT_SETTING = 'ONTOS_TAX_BUYER_VAT_STATUS_SOURCES';
const tenantId = 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9';
const binding = {
  source: 'ERP_VIA_SYMMY',
  issuerId: 'symmy-akros',
  sourceNamespace: 'akros-erp',
  routeId: '5158ef08-7315-57e1-a9ed-b0fef8cd9ac1',
};

// The release runner has no application dependencies. Reject invalid histories before writing the owner map.
const uuid =
  /^(?:[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
/**
 * @typedef {{ tenantId: string, handovers: Array<{ source: string, since: string } & Record<string, unknown>> }} VatHistory
 * @typedef {Record<string, Record<string, string>>} OwnerMap
 */
/** @param {string} text @returns {VatHistory[]} */
function history(text) {
  const rows = JSON.parse(text);
  if (!Array.isArray(rows) || rows.length > 1024 || new Set(rows.map((row) => row.tenantId)).size !== rows.length)
    throw new Error();
  for (const row of rows) {
    if (
      typeof row.tenantId !== 'string' ||
      !uuid.test(row.tenantId) ||
      !Array.isArray(row.handovers) ||
      row.handovers.length === 0 ||
      row.handovers.length > 64
    )
      throw new Error();
    let previous = -Infinity;
    let source = 'ONTOS_MANUAL';
    for (const change of row.handovers) {
      source = source === 'ONTOS_MANUAL' ? 'ERP_VIA_SYMMY' : 'ONTOS_MANUAL';
      if (change.source !== source || typeof change.since !== 'string' || !(Date.parse(change.since) > previous))
        throw new Error();
      previous = Date.parse(change.since);
      for (const field of ['issuerId', 'routeId', 'sourceNamespace']) {
        const id = change[field];
        if (id !== undefined && (typeof id !== 'string' || id === '' || id.length > 512 || id.trim() !== id))
          throw new Error();
      }
    }
  }
  return rows;
}

// Freeze the first sync instant in the installed map, not the build, preflight or each container boot.
/**
 * @param {readonly { key: string, content: string }[]} entries
 * @param {OwnerMap} current
 * @param {OwnerMap} next
 */
export function stageBuyerVat(entries, current, next, now = new Date()) {
  for (const map of [current, next]) {
    if (Object.entries(map).some(([owner, settings]) => owner !== 'tax' && VAT_SETTING in settings)) throw new Error();
  }
  const direct = entries.filter((entry) => entry.key === VAT_SETTING);
  if (direct.length > 1 || direct.some((entry) => typeof entry.content !== 'string')) throw new Error();
  // A stale release bundle may contain a prefix of the installed history, never a divergent branch.
  /** @type {VatHistory[]} */
  const rows = [];
  for (const text of [current['tax']?.[VAT_SETTING], direct[0]?.content, next['tax']?.[VAT_SETTING]]) {
    if (text === undefined) continue;
    for (const row of history(text)) {
      const existing = rows.find((item) => item.tenantId === row.tenantId);
      if (existing === undefined) rows.push(row);
      else {
        const length = Math.min(existing.handovers.length, row.handovers.length);
        if (!isDeepStrictEqual(existing.handovers.slice(0, length), row.handovers.slice(0, length))) throw new Error();
        if (row.handovers.length > length) existing.handovers = row.handovers;
      }
    }
  }
  let akros = rows.find((row) => row.tenantId === tenantId);
  if (akros === undefined) {
    akros = { tenantId, handovers: [] };
    rows.push(akros);
  }
  const last = akros.handovers.at(-1);
  if (last !== undefined && Date.parse(last.since) > now.getTime()) throw new Error();
  if (last?.source === binding.source) {
    if (Object.entries(binding).some(([key, value]) => last[key] !== value)) throw new Error();
  } else akros.handovers.push({ ...binding, since: now.toISOString() });
  const encoded = JSON.stringify(rows);
  history(encoded);
  next['tax'] = { ...next['tax'], [VAT_SETTING]: encoded };
}
