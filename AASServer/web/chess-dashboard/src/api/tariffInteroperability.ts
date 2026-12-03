// Client for the Retail Energy Code's Tariff Interoperability (TI) API - the
// standardised, multi-supplier replacement for ad-hoc tariff APIs like
// Octopus's now-retired Agile endpoint.
// Spec: REC Developer Portal, "Supplier Tariffs" API v0.1.11 -
// https://d4c64908e821.eu.kongportals.com/apis/tariff-interoperability-supplier-api-0/versions/b71b2717-606e-4708-ad81-178f38003634
//
// IMPORTANT - this is not live yet. TI Phase 1a (public tariff pricing data,
// which is what this file talks to) is mandatory for GB electricity suppliers
// from 18 February 2027; suppliers are in their implementation/testing window
// until then, and as of December 2026 none have a registered, reachable
// endpoint. There is also no public sandbox/mock server to call - the
// `proof-of-concept.io` hostnames shown in REC's documentation are
// illustrative examples, not a running service (confirmed: every path on
// those hosts 404s at the gateway with "no Route matched with those values").
// So `fetchDayAheadTiTariff` below talks to `mockTariffServer.ts` until a real
// supplier endpoint is configured via `TiSupplierSource.baseUrl` - at which
// point real HTTP calls flow through the same request-shaping/parsing code
// path unchanged.

import { fetchMockTariffList, fetchMockTariffDetail } from "./mockTariffServer";

export class TariffInteroperabilityApiError extends Error {}

export type TiFuelType = "E" | "G";
export type TiTariffType = "static" | "dynamic";
export type TiPaymentMethod = "direct_debit" | "prepayment" | "monthly_cash" | "quarterly_cash" | "other";
export type TiEnergyFlow = "I" | "E";

export interface TiTariffSummary {
  tariff_id: string;
  name: string;
  last_modified: string;
  tariff_type: TiTariffType;
  fuel_type: TiFuelType;
  ldz_region?: string;
  payment_method?: TiPaymentMethod;
  metering_point_energy_flow?: TiEnergyFlow;
  gsp_group_id?: string;
  meter_type?: string[];
}

export interface TiRateStatic {
  type_of_use: string;
  tariff_days: string;
  time_from: string;
  time_to: string;
  unit_price: number;
  min_kWh?: number;
  max_kWh?: number;
}

export interface TiRateDynamic {
  type_of_use: string;
  valid_from: string;
  valid_to: string;
  unit_price: number;
  min_kWh?: number;
  max_kWh?: number;
}

export interface TiTariffDetail {
  name: string;
  description: string;
  last_modified: string;
  valid_from: string;
  sellable_from: string;
  valid_to?: string;
  sellable_to?: string;
  tariff_type: TiTariffType;
  fuel_type: TiFuelType;
  standing_charge: number;
  comments?: string;
  percentage_green?: number;
  ldz_region?: string;
  gsp_group_id?: string;
  meter_type?: string[];
  rates: (TiRateStatic | TiRateDynamic)[];
}

export function isDynamicRate(rate: TiRateStatic | TiRateDynamic): rate is TiRateDynamic {
  return "valid_from" in rate;
}

// Identifies which supplier's TI endpoint to call. Once the TI Central
// Register is live, `baseUrl` should instead be resolved at runtime from a
// supplier's MPID via that register, rather than configured by hand - but
// there's no register to query yet either (see module comment above).
export interface TiSupplierSource {
  supplierMpid: string;
  baseUrl: string;
}

export interface TariffListFilters {
  paymentMethod?: TiPaymentMethod;
  fuelType?: TiFuelType;
  ldzRegion?: string;
  gspGroupId?: string;
  meteringPointEnergyFlow?: TiEnergyFlow;
}

function buildQuery(filters: TariffListFilters): string {
  const params = new URLSearchParams();
  if (filters.paymentMethod) params.set("payment_method", filters.paymentMethod);
  if (filters.fuelType) params.set("fuel_type", filters.fuelType);
  if (filters.ldzRegion) params.set("ldz_region", filters.ldzRegion);
  if (filters.gspGroupId) params.set("gsp_group_id", filters.gspGroupId);
  if (filters.meteringPointEnergyFlow) params.set("metering_point_energy_flow", filters.meteringPointEnergyFlow);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

// GET /tariffs/{supplier_mpid} on the supplier's own TI endpoint.
export async function fetchTariffsList(
  source: TiSupplierSource,
  filters: TariffListFilters = {}
): Promise<TiTariffSummary[]> {
  if (source.baseUrl === "mock") return fetchMockTariffList(filters);

  const url = `${source.baseUrl.replace(/\/$/, "")}/tariffs/${encodeURIComponent(source.supplierMpid)}${buildQuery(filters)}`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    throw new TariffInteroperabilityApiError(
      `TI tariff list lookup for supplier "${source.supplierMpid}" failed: ${res.status} ${res.statusText}`
    );
  }
  return res.json();
}

// GET /tariff/{supplier_mpid}/{tariff_id} on the supplier's own TI endpoint.
export async function fetchTariffDetail(source: TiSupplierSource, tariffId: string): Promise<TiTariffDetail> {
  if (source.baseUrl === "mock") return fetchMockTariffDetail(tariffId);

  const url = `${source.baseUrl.replace(/\/$/, "")}/tariff/${encodeURIComponent(source.supplierMpid)}/${encodeURIComponent(tariffId)}`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    throw new TariffInteroperabilityApiError(
      `TI tariff detail lookup for "${tariffId}" (supplier "${source.supplierMpid}") failed: ${res.status} ${res.statusText}`
    );
  }
  return res.json();
}

export interface TiTariffPeriod {
  from: string;
  to: string;
  unitRateGbpPerKwh: number;
}

// Finds a dynamic electricity import tariff for the given source and returns
// tomorrow's published rate segments. Picks the first dynamic tariff in the
// supplier's list - real integrations would let the user choose among several.
export async function fetchDayAheadTiTariff(source: TiSupplierSource): Promise<TiTariffPeriod[]> {
  const summaries = await fetchTariffsList(source, { fuelType: "E", meteringPointEnergyFlow: "I" });
  const dynamicSummary = summaries.find((s) => s.tariff_type === "dynamic");
  if (!dynamicSummary) {
    throw new TariffInteroperabilityApiError(
      `Supplier "${source.supplierMpid}" does not currently list a dynamic electricity import tariff over the TI API.`
    );
  }

  const detail = await fetchTariffDetail(source, dynamicSummary.tariff_id);
  const dynamicRates = detail.rates.filter(isDynamicRate);

  const now = new Date();
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

  const tomorrow = dynamicRates.filter((r) => {
    const from = new Date(r.valid_from).getTime();
    return from >= dayStart.getTime() && from < dayEnd.getTime();
  });
  if (tomorrow.length === 0) {
    throw new TariffInteroperabilityApiError(
      `Tomorrow's rates for "${detail.name}" aren't published yet over the TI API.`
    );
  }

  return tomorrow
    .map((r) => ({ from: r.valid_from, to: r.valid_to, unitRateGbpPerKwh: r.unit_price }))
    .sort((a, b) => a.from.localeCompare(b.from));
}

// Collapses half-hourly (or other sub-hourly) rate periods into 24 hourly
// values, matching the Day-ahead tab's one-period-per-hour model.
export function hourlyTiTariff(periods: TiTariffPeriod[]): number[] {
  const totals = new Array<number>(24).fill(0);
  const counts = new Array<number>(24).fill(0);
  for (const p of periods) {
    const hour = new Date(p.from).getUTCHours();
    totals[hour] += p.unitRateGbpPerKwh;
    counts[hour] += 1;
  }
  return totals.map((sum, h) => (counts[h] > 0 ? sum / counts[h] : 0));
}
