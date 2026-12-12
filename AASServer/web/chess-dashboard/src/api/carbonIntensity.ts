// Client for the National Grid ESO Carbon Intensity API's regional day-ahead
// forecast, used by the Day-ahead tab instead of a generated tariff curve:
// https://carbon-intensity.github.io/api-definitions/#get-regional-intensity-from-fw24h-postcode-postcode

const CARBON_API_BASE = "https://api.carbonintensity.org.uk";

export class CarbonApiError extends Error {}

export interface CarbonForecastPeriod {
  from: string;
  to: string;
  forecast: number; // gCO2/kWh
}

// The API takes a datetime path segment and returns the 48 half-hour periods
// starting from it ("fw24h" = forward 24h) - starting from right now gives a
// genuine rolling next-24h forecast, matching the day-ahead scheduler's own
// period 0 (see CHESSNetworkController.BuildWindow's PlanStart), rather than
// always "tomorrow"'s fixed calendar day regardless of when this is called.
function nowUtcIso(): string {
  const now = new Date();
  return `${now.toISOString().slice(0, 16)}Z`; // "YYYY-MM-DDTHH:mmZ"
}

// `postcodeArea` is the outward code only (e.g. "RG10", "SW1", "EH1") - the
// API rejects a full postcode with the inward code attached.
export async function fetchDayAheadCarbonIntensity(postcodeArea: string): Promise<CarbonForecastPeriod[]> {
  const area = postcodeArea.trim().toUpperCase();
  if (!area) throw new CarbonApiError("A postcode area is required.");

  const from = nowUtcIso();
  const url = `${CARBON_API_BASE}/regional/intensity/${from}/fw24h/postcode/${encodeURIComponent(area)}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new CarbonApiError(`Carbon intensity lookup for "${area}" failed: ${res.status} ${res.statusText}`);
  }

  const json = await res.json();
  const periods = json?.data?.data;
  if (!Array.isArray(periods) || periods.length === 0) {
    throw new CarbonApiError(`No carbon intensity forecast returned for postcode area "${area}".`);
  }

  return periods.map((p: { from: string; to: string; intensity?: { forecast?: number } }) => ({
    from: p.from,
    to: p.to,
    forecast: p.intensity?.forecast ?? 0,
  }));
}

// Collapses the API's 48 half-hour periods into 24 hourly values (mean of
// each pair) to match the Day-ahead tab's one-period-per-hour model.
export function hourlyCarbonIntensity(periods: CarbonForecastPeriod[]): number[] {
  const totals = new Array<number>(24).fill(0);
  const counts = new Array<number>(24).fill(0);
  periods.forEach((p, i) => {
    const hour = Math.floor(i / 2) % 24;
    totals[hour] += p.forecast;
    counts[hour] += 1;
  });
  return totals.map((sum, h) => (counts[h] > 0 ? sum / counts[h] : 0));
}
