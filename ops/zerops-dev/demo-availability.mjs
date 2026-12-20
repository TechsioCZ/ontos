import demo from './demo-availability.json' with { type: 'json' };

export const availabilityKey = 'ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;

// Inventory identifiers are bounded strings (e.g. "akros"), not necessarily UUIDs.
export function validateAvailability(value) {
  const invalid = () => { throw new Error(`Invalid or conflicting ${availabilityKey}`); };
  if (typeof value !== 'string') invalid();
  let entries;
  try { entries = JSON.parse(value); } catch { invalid(); }
  if (!Array.isArray(entries) || demo.tenantId !== '3f3bacd0-8dc8-4228-820a-5b245f15c8c0' ||
      !uuid.test(demo.customerConfigurationId)) invalid();
  const tenants = new Set();
  for (const entry of entries) {
    const { tenantId, customerConfigurationId: id } = entry ?? {};
    if (typeof tenantId !== 'string' || !uuid.test(tenantId) || Object.keys(entry).length !== 2 ||
        typeof id !== 'string' || !id.trim() || id.length > 300 || tenants.has(tenantId.toLowerCase())) invalid();
    tenants.add(tenantId.toLowerCase());
    if (tenantId.toLowerCase() === demo.tenantId) {
      if (tenantId !== demo.tenantId || id !== demo.customerConfigurationId) invalid();
    } else if (id.toLowerCase() === demo.customerConfigurationId) invalid();
  }
  return JSON.stringify(entries);
}

export function demoAvailability(value) {
  const entries = JSON.parse(validateAvailability(value));
  if (!entries.some(entry => entry.tenantId === demo.tenantId)) entries.push(demo);
  return JSON.stringify(entries);
}
