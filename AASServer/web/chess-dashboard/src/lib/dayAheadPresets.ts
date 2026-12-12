// Sample demand forecasts, hourly (24 periods, index 0 = 00:00 UTC), for
// populating the Day-ahead tab's demand input. DayAheadPanel re-anchors this
// to the current hour before use (see rotateToCurrentHour in ../lib/time.ts),
// same as it does for the real per-asset fleet forecast - these are just
// illustrative shapes, not tied to any particular real calendar day. Neither
// the cost nor the carbon profile is generated here any more: "Minimise cost"
// fetches the current Ofgem price cap unit rate from the UtilityPrices.co.uk
// API (see ../api/utilityPrices.ts) for the GB region the user picks, and any
// other objective fetches a real carbon intensity forecast from the National
// Grid ESO Carbon Intensity API (see ../api/carbonIntensity.ts) for the
// postcode area the user enters.

import type { ChessStatusProfile } from "../types";

export function demandCurve(base: number, morningPeak: number, eveningPeak: number): number[] {
  return Array.from({ length: 24 }, (_, h) => {
    let v = base;
    v += morningPeak * Math.exp(-((h - 8) ** 2) / 8);
    v += eveningPeak * Math.exp(-((h - 18) ** 2) / 6);
    return Math.round(v);
  });
}

export interface DayAheadPreset {
  label: string;
  demand: number[];
}

export const DAY_AHEAD_PRESETS: Record<string, DayAheadPreset> = {
  weekday: {
    label: "Typical weekday",
    demand: demandCurve(1200, 1800, 3200),
  },
  weekend: {
    label: "Weekend (flatter)",
    demand: demandCurve(1400, 900, 1800),
  },
};

export const DEFAULT_MAX_POWER_W = 500000;

// Each CHESS asset's status profile can carry its own hourly `dayahead`
// forecast (that asset's anticipated contribution to site demand, in W, one
// entry per period). The network-wide demand profile for the Day-ahead tab
// is the elementwise sum of those per-asset forecasts, so flexibility
// windows are weighed against what the fleet actually expects to draw rather
// than an illustrative preset. Returns null when no profile supplies a
// `dayahead` array, so callers can fall back to a preset curve instead.
export function sumDayAheadDemand(profiles: ChessStatusProfile[]): number[] | null {
  const withForecast = profiles.filter((p) => p.dayahead && p.dayahead.length > 0);
  if (withForecast.length === 0) return null;

  const periods = Math.max(...withForecast.map((p) => p.dayahead!.length));
  const total = new Array<number>(periods).fill(0);
  for (const p of withForecast) {
    p.dayahead!.forEach((value, i) => {
      total[i] += value;
    });
  }
  return total;
}
