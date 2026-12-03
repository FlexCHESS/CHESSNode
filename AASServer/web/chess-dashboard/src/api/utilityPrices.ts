// Client for the UtilityPrices.co.uk Ofgem price cap API, used by the
// Day-ahead tab's "Minimise cost" objective instead of a generated tariff
// curve: https://utilityprices.co.uk/developers/api

const UTILITY_PRICES_API_BASE = "https://utilityprices.co.uk/api/v1";

export class UtilityPricesApiError extends Error {}

export interface GbRegion {
  slug: string;
  label: string;
}

// The 14 GB electricity price-cap regions UtilityPrices (and Ofgem) publish
// rates for - a fixed, long-standing DNO-region split, not something that
// needs a live lookup of its own.
export const GB_REGIONS: GbRegion[] = [
  { slug: "east-midlands", label: "East Midlands" },
  { slug: "eastern-england", label: "Eastern England" },
  { slug: "london", label: "London" },
  { slug: "merseyside-and-northern-wales", label: "Merseyside and Northern Wales" },
  { slug: "north-eastern-england", label: "North Eastern England" },
  { slug: "north-western-england", label: "North Western England" },
  { slug: "northern-scotland", label: "Northern Scotland" },
  { slug: "south-eastern-england", label: "South Eastern England" },
  { slug: "south-western-england", label: "South Western England" },
  { slug: "southern-england", label: "Southern England" },
  { slug: "southern-scotland", label: "Southern Scotland" },
  { slug: "southern-wales", label: "Southern Wales" },
  { slug: "west-midlands", label: "West Midlands" },
  { slug: "yorkshire", label: "Yorkshire" },
];

export function regionLabel(slug: string): string {
  return GB_REGIONS.find((r) => r.slug === slug)?.label ?? slug;
}

export interface RegionElectricityTariff {
  region: string;
  slug: string;
  unitRateGbpPerKwh: number; // converted from the API's pence/kWh
  standingChargeGbpPerDay: number; // converted from the API's pence/day
  periodLabel: string;
}

export async function fetchRegionElectricityTariff(slug: string): Promise<RegionElectricityTariff> {
  const url = `${UTILITY_PRICES_API_BASE}/price-cap/regions/${encodeURIComponent(slug)}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new UtilityPricesApiError(`Price cap lookup for "${slug}" failed: ${res.status} ${res.statusText}`);
  }

  const json = await res.json();
  const electricity = json?.data?.electricity;
  if (!electricity || typeof electricity.unitRatePencePerKwh !== "number") {
    throw new UtilityPricesApiError(`No electricity price cap data returned for region "${slug}".`);
  }

  return {
    region: json.data.region ?? regionLabel(slug),
    slug: json.data.slug ?? slug,
    unitRateGbpPerKwh: electricity.unitRatePencePerKwh / 100,
    standingChargeGbpPerDay: (electricity.standingChargePencePerDay ?? 0) / 100,
    periodLabel: json?.period?.label ?? "",
  };
}

// The published price cap is a single flat Direct Debit unit rate (no
// time-of-use shape), so the Day-ahead tab applies it evenly across all 24
// hourly periods.
export function flatTariffCurve(unitRateGbpPerKwh: number): number[] {
  return new Array(24).fill(unitRateGbpPerKwh);
}
