// Client for Octopus Energy's public Agile Octopus tariff - a genuine
// half-hourly day-ahead dynamic electricity tariff, as an alternative to the
// flat Ofgem price cap in ../api/utilityPrices.ts.
// https://developer.octopus.energy/

const OCTOPUS_API_BASE = "https://api.octopus.energy/v1";

export class OctopusAgileApiError extends Error {}

// GSP (Grid Supply Point) group boundaries don't line up neatly with named
// regions (e.g. Leeds and Leicester postcodes resolve to the same group), so
// rather than guess at a group-letter-to-region-name table, resolve the
// user's own postcode straight to its group via Octopus's industry lookup -
// the same postcode already entered for the carbon intensity forecast.
export async function fetchGspGroup(postcode: string): Promise<string> {
  const area = postcode.trim().toUpperCase();
  if (!area) throw new OctopusAgileApiError("A postcode area is required.");

  const url = `${OCTOPUS_API_BASE}/industry/grid-supply-points/?postcode=${encodeURIComponent(area)}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new OctopusAgileApiError(`GSP group lookup for "${area}" failed: ${res.status} ${res.statusText}`);
  }

  const json = await res.json();
  const groupId: string | undefined = json?.results?.[0]?.group_id;
  if (!groupId) {
    throw new OctopusAgileApiError(`No grid supply point group found for postcode "${area}".`);
  }
  return groupId.replace(/^_/, "");
}

// Agile product codes are periodically superseded (e.g. "AGILE-24-10-01") -
// look up the currently open one each time rather than hardcoding it, so
// this keeps working after Octopus rolls a new version.
async function fetchCurrentAgileProductCode(): Promise<string> {
  const url = `${OCTOPUS_API_BASE}/products/?brand=OCTOPUS_ENERGY&is_variable=true`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new OctopusAgileApiError(`Octopus product lookup failed: ${res.status} ${res.statusText}`);
  }

  const json = await res.json();
  const results: { code?: string; available_to?: string | null }[] = json?.results ?? [];
  const product = results.find((p) => p.code?.startsWith("AGILE-") && !p.code.includes("OUTGOING") && !p.available_to);
  if (!product?.code) throw new OctopusAgileApiError("No active Agile Octopus product found.");
  return product.code;
}

export interface AgileTariffPeriod {
  from: string;
  to: string;
  unitRateGbpPerKwh: number;
}

// Fetches tomorrow's half-hourly Agile rates for a GSP group letter (e.g.
// "C"). Octopus typically publishes the next day's rates from ~4pm UK time
// the day before, so this throws until they're actually available.
export async function fetchDayAheadAgileTariff(gspGroup: string): Promise<AgileTariffPeriod[]> {
  const productCode = await fetchCurrentAgileProductCode();
  const tariffCode = `E-1R-${productCode}-${gspGroup.toUpperCase().replace(/^_/, "")}`;

  const now = new Date();
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

  const url =
    `${OCTOPUS_API_BASE}/products/${productCode}/electricity-tariffs/${tariffCode}/standard-unit-rates/` +
    `?period_from=${dayStart.toISOString()}&period_to=${dayEnd.toISOString()}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new OctopusAgileApiError(`Agile rate lookup for GSP group "${gspGroup}" failed: ${res.status} ${res.statusText}`);
  }

  const json = await res.json();
  const results: { value_inc_vat: number; valid_from: string; valid_to: string }[] = json?.results ?? [];
  if (results.length === 0) {
    throw new OctopusAgileApiError(
      "Tomorrow's Agile rates aren't published yet - Octopus typically releases them from around 4pm today."
    );
  }

  return results
    .map((r) => ({ from: r.valid_from, to: r.valid_to, unitRateGbpPerKwh: r.value_inc_vat / 100 }))
    .sort((a, b) => a.from.localeCompare(b.from));
}

// Collapses the 48 half-hour rates into 24 hourly values (mean of each pair)
// to match the Day-ahead tab's one-period-per-hour model. Buckets by the
// period's own UTC hour rather than array position, since the response isn't
// guaranteed to start exactly at hour 0.
export function hourlyAgileTariff(periods: AgileTariffPeriod[]): number[] {
  const totals = new Array<number>(24).fill(0);
  const counts = new Array<number>(24).fill(0);
  for (const p of periods) {
    const hour = new Date(p.from).getUTCHours();
    totals[hour] += p.unitRateGbpPerKwh;
    counts[hour] += 1;
  }
  return totals.map((sum, h) => (counts[h] > 0 ? sum / counts[h] : 0));
}
