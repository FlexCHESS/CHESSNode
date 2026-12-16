// In-browser stand-in for a TI Energy Supplier's endpoint, used by
// tariffInteroperability.ts while TI Phase 1a has no suppliers live (go-live
// is 18 February 2027) and no public sandbox exists to call instead. Shapes
// and field names match the real "Supplier Tariffs" OpenAPI spec exactly, so
// swapping a `TiSupplierSource.baseUrl` from "mock" to a real supplier's URL
// once one is registered requires no changes to calling code.
//
// The dynamic rate values are a synthetic half-hourly day-ahead curve (cheap
// overnight, two demand peaks) - illustrative only, not a real tariff.

import type { TariffListFilters, TiTariffDetail, TiTariffSummary } from "./tariffInteroperability";
import { TariffInteroperabilityApiError } from "./tariffInteroperability";

const MOCK_TARIFF_ID = "mock-day-ahead-tracker";

// `windowStart` is when the rolling 24h window begins (see fetchMockTariffDetail) - `hour` below
// is each slot's actual UTC wall-clock hour (not elapsed time since windowStart), so the morning
// and evening peaks always land around 09:00/17:00 UTC regardless of what time the window happens
// to start, same as a real time-of-use tariff would - not wherever "8h/18h from now" lands.
function syntheticHalfHourlyRates(windowStart: Date): { valid_from: string; valid_to: string; unit_price: number }[] {
  const rates: { valid_from: string; valid_to: string; unit_price: number }[] = [];
  for (let slot = 0; slot < 48; slot++) {
    const from = new Date(windowStart.getTime() + slot * 30 * 60 * 1000);
    const hour = from.getUTCHours() + from.getUTCMinutes() / 60;
    // Base rate with morning and evening demand peaks, same illustrative shape as
    // the demand curves in ../lib/dayAheadPresets.ts, loosely modelling a cost-reflective
    // dynamic tariff without claiming to be any real supplier's pricing.
    const base = 0.14;
    const morningPeak = 0.08 * Math.exp(-((hour - 9) ** 2) / 8);
    const eveningPeak = 0.18 * Math.exp(-((hour - 17) ** 2) / 6);
    const unitPrice = Math.round((base + morningPeak + eveningPeak) * 10000) / 10000;

    const to = new Date(from.getTime() + 30 * 60 * 1000);
    rates.push({ valid_from: from.toISOString(), valid_to: to.toISOString(), unit_price: unitPrice });
  }
  return rates;
}

export async function fetchMockTariffList(filters: TariffListFilters): Promise<TiTariffSummary[]> {
  if (filters.fuelType && filters.fuelType !== "E") return [];

  const summary: TiTariffSummary = {
    tariff_id: MOCK_TARIFF_ID,
    name: "Mock Day-Ahead Tracker (TI Phase 1a preview)",
    last_modified: new Date().toISOString(),
    tariff_type: "dynamic",
    fuel_type: "E",
    payment_method: "direct_debit",
    metering_point_energy_flow: "I",
  };
  return [summary];
}

export async function fetchMockTariffDetail(tariffId: string): Promise<TiTariffDetail> {
  if (tariffId !== MOCK_TARIFF_ID) {
    throw new TariffInteroperabilityApiError(`No mock tariff with id "${tariffId}".`);
  }

  const now = new Date();
  // Generates a rolling next-24h window starting right now, same as the real fetch
  // (fetchDayAheadTiTariff) requests - not a fixed calendar day.
  const windowStart = now;

  return {
    name: "Mock Day-Ahead Tracker (TI Phase 1a preview)",
    description:
      "Synthetic half-hourly dynamic tariff standing in for a real TI Energy Supplier endpoint - " +
      "no supplier is live on the Tariff Interoperability API yet (Phase 1a go-live: 18 Feb 2027).",
    last_modified: now.toISOString(),
    valid_from: windowStart.toISOString(),
    sellable_from: windowStart.toISOString(),
    tariff_type: "dynamic",
    fuel_type: "E",
    standing_charge: 0.45,
    percentage_green: 0,
    rates: syntheticHalfHourlyRates(windowStart).map((r) => ({
      type_of_use: "general",
      valid_from: r.valid_from,
      valid_to: r.valid_to,
      unit_price: r.unit_price,
    })),
  };
}
