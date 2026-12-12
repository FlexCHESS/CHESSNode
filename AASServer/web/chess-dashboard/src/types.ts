// Mirrors the C# digital-twin models in src/IO.Swagger/flexchess/*.cs and
// CHESSNetworkController.cs. Kept as plain data shapes (no class behaviour).

export type FlexStatusKind =
  | "Idle"
  | "Available"
  | "Charge"
  | "Discharge"
  | "ForceCharge"
  | "ForceDischarge"
  | "Curtail";

export type Recurrence = "daily" | "weekdays" | "weekends";

// One scheduled/available flexibility window for a CHESS asset.
// Mirrors IoT.Services.ChessStatus.
export interface ChessStatusWindow {
  id?: string;
  status: FlexStatusKind | string;
  service: string;
  starttime: string; // "HH:mm"
  endtime: string; // "HH:mm"
  capacity: string; // Wh, kept as string to match the wire format
  recurrence: Recurrence | string;
  efficiency: number;
  priority: number; // 0 (highest) .. 9 (lowest / excluded from KPI aggregation)
  probability: number;
  capacityStart: number;
  capacityEnd: number;
  capacityMax: number;
  powerMax: number; // W; the asset's own rated power limit for this window (0/unset = unconstrained)
  cycleCost: number;
  cycleCarbon: number;
  cycleCostUnit: string;
  cycleCarbonUnit: string;
}

// The capability record for a registered CHESS asset. Mirrors IoT.Services.Chess
// plus the "submodels" / "status" fields the controller adds to Contents.
export interface ChessCapability {
  id: string;
  identifier: string;
  location: string;
  standard: string;
  version: string;
  submodels?: string;
  assetType?: string; // not on the wire model; inferred client-side for iconography
}

// One row of the Network & capabilities tab's per-submodel drill-down - normalised client-side
// (see api/client.ts normalizeSubmodelElement) from the AAS "ValueOnly" representation that
// GET {baseUrl}/aas/3.0/aas/submodels/{chessId}{submodel}/submodel-elements/$value actually
// returns. That representation has no idShort/displayName/semanticId - just each submodel
// element twin's own id plus its IEC61360 value/unit/data-type metadata.
export interface SubmodelElementRow {
  id?: string;
  value?: string;
  unit?: string;
  dataType?: string;
  symbol?: string;
  levelType?: string;
  valueFormat?: string;
}

// Per-asset flexibility status profile. Mirrors CHESSNetworkController.CHESSStatus.
export interface ChessStatusProfile {
  identifier: string;
  location: string;
  id: string;
  currentStatus?: string;
  status: ChessStatusWindow[];
  dayahead?: number[];
}

export type Objective = "cost" | "carbon" | "risk";

// Mirrors IoT.Services.OptionIn - one asset's proposed set of windows, submitted
// to the optimiser or used to persist a new schedule.
export interface OptionIn {
  objective: Objective | string;
  option: string; // CHESS id
  status: ChessStatusWindow[];
}

export interface Limit {
  Name: string;
  Unit: string;
  Value: number;
}

export interface OptimiserRequest {
  Limits: Limit[];
  Options: OptionIn[];
}

// The /opt/1.0.0/run response is hand-built JSON in the controller (see
// CHESSNetworkController.runPost): six named KPI series of 10 values (one per
// priority level 0..9), plus the CHESS status profiles that were considered.
export interface KpiSeries {
  name: "costin" | "carbonin" | "capacityin" | "riskin" | "costout" | "carbonout" | "capacityout" | "riskout";
  unit: string;
  value: number[];
}

export interface OptimiserResultOption {
  Objective: string;
  Option: string;
  KPI: KpiSeries[];
  CHESS: ChessStatusProfile[];
}

export type OptimiserResponse = OptimiserResultOption[];

// Mirrors DayAheadRequest/DayAheadPeriod/DayAheadResult in
// IO.Swagger.Controllers.DayAheadModels.cs - the request/response for
// POST /run/dayahead.
export interface DayAheadRequest {
  Limits: Limit[]; // expects one entry named "maxpower" (Unit "W")
  // Options[0].objective/option are echoed back. Status is NOT inert in live mode - the EMS
  // adapter's /current POST handler uses each entry as an active matching filter (status must
  // substring-match the real asset's own status; capacity gets clipped to the overlap between the
  // entry's time window and the asset's own) - see DayAheadPanel.DAY_AHEAD_STATUS_TEMPLATE for the
  // full explanation and why every entry there spans the whole day.
  Options: OptionIn[];
  Demand: number[]; // forecast net demand before flexibility, one per period, in W
  // Day-ahead price/intensity forecast, one per period. The Day-ahead tab feeds this with the
  // current Ofgem price cap unit rate (currency/kWh, flat across all periods) from the
  // UtilityPrices.co.uk API when "Minimise cost" is selected, the regional carbon intensity
  // forecast (gCO2/kWh) from the National Grid ESO Carbon Intensity API when "Minimise carbon" is
  // selected, or a flat/neutral series for "Minimise risk" - risk doesn't optimise against cost or
  // carbon at all (see DayAheadPanel's neutralTariff/riskPeriods), it only needs the shave phase's
  // unconditional demand-above-limit coverage, which runs regardless of tariff.
  Tariff: number[];
  PeriodHours: number;
  Recurrence: Recurrence | string;
  Dispatch: boolean;
  // CHESS ids to exclude entirely from the available discharge/charge capacity for this run - lets
  // the Day-ahead tab's "Minimise risk" re-run-excluding-selected option actually re-optimise
  // without the selected assets, rather than approximating the impact client-side.
  UnavailableChessIds?: string[];
  // If true, each asset's net charge and net discharge over the day are constrained to be equal -
  // whatever an asset discharges, only that same asset's own charge capacity may recharge it,
  // rather than any charge capacity across the fleet. Default false: only the aggregate total
  // discharged across every asset is guaranteed to be recharged.
  BalanceAssets?: boolean;
  // The real-world instant period 0 corresponds to - ISO 8601, defaults server-side to now (UTC)
  // if omitted, so by default the schedule starts from the current time rather than always
  // midnight. Later periods roll forward from this anchor and, once the horizon crosses midnight,
  // the generated windows' starttime/endtime wrap past "00:00" rather than clamping at "23:59".
  PlanStart?: string;
}

// NOTE: DayAheadPeriod/DayAheadResult are plain POCOs (unlike OptimiserResultOption,
// which the controller hand-builds as literal-cased JSON) - CHESSNetworkController
// returns them via `Json(resultOut)`, which goes through the app's globally
// configured Newtonsoft CamelCasePropertyNamesContractResolver (see Startup.cs).
// So on the wire these come back camelCased, not matching the C# PascalCase
// property names - these fields must stay lowercase-first to match the live API.
export interface DayAheadPeriod {
  period: number;
  demand: number; // W
  gridImport: number; // W, after flexibility is applied
  unserved: number; // W, demand above the limit that no resource could cover
  tariff: number; // echoes the request's Tariff[t] - currency/kWh or gCO2/kWh, see DayAheadRequest.Tariff
  cost: number; // currency or gCO2, for this period's grid import (see DayAheadRequest.Tariff)
}

export interface DayAheadResult {
  objective: string;
  limit: number;
  predictedCost: number; // currency or gCO2 - see DayAheadRequest.Tariff
  baselineCost: number; // currency or gCO2 - see DayAheadRequest.Tariff
  unservedEnergy: number; // Wh
  unreplenishedEnergy: number; // Wh
  periodHours: number;
  periods: DayAheadPeriod[];
  schedules: ChessStatusProfile[];
  // Echoes the anchor actually used for period 0 (see DayAheadRequest.PlanStart), ISO 8601.
  planStart: string;
}

export interface ConnectionSettings {
  mode: "demo" | "live";
  baseUrl: string;
  token: string;
  // The real API has no "list all capabilities" route (only /status does) -
  // live mode needs to know which CHESS ids to ask for individually.
  knownIds: string[];
  // UK postcode area ("outward code" only, e.g. "RG10") used to look up the
  // day-ahead regional carbon intensity forecast for the Day-ahead tab.
  postcode: string;
  // GB price-cap region slug (e.g. "london") used to look up the current
  // Ofgem electricity price cap unit rate for the Day-ahead tab's
  // "Minimise cost" objective.
  region: string;
}
