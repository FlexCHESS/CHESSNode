import { useEffect, useMemo, useState } from "react";
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type {
  ChessCapability,
  ChessStatusProfile,
  ChessStatusWindow,
  DayAheadRequest,
  DayAheadResult,
  Objective,
  OptimiserResultOption,
} from "../types";
import { useSettings } from "../state/SettingsContext";
import { runDayAhead, runOptimiser } from "../api/client";
import { fetchDayAheadCarbonIntensity, hourlyCarbonIntensity } from "../api/carbonIntensity";
import { fetchRegionElectricityTariff, flatTariffCurve, regionLabel } from "../api/utilityPrices";
import { fetchDayAheadTiTariff, hourlyTiTariff, type TiSupplierSource } from "../api/tariffInteroperability";
import { aggregateOptimiserResults } from "../lib/kpi";
import { mergeSchedulesByAsset } from "../lib/schedule";
import { formatCarbon, formatMoney, formatW, rotateToCurrentHour } from "../lib/time";
import { DAY_AHEAD_PRESETS, DEFAULT_MAX_POWER_W, sumDayAheadDemand } from "../lib/dayAheadPresets";
import { FlexibilityTimeline } from "./FlexibilityTimeline";
import { KpiBreakdownChart } from "./KpiBreakdownChart";
import { PostcodeModal } from "./PostcodeModal";
import { RegionModal } from "./RegionModal";

interface Props {
  capabilities: ChessCapability[];
  statusProfiles: ChessStatusProfile[];
  onDispatched: () => void;
}

// The REC's Tariff Interoperability API (https://retailenergycode.co.uk/our-programmes/tariff-interoperability-project/)
// is the standardised, multi-supplier successor to one-off APIs like Octopus's now-retired Agile
// endpoint - but TI Phase 1a (public tariff pricing) isn't mandatory for suppliers until 18 Feb
// 2027, and as of writing no supplier has a live, registered endpoint and no public sandbox exists
// either (see ../api/tariffInteroperability.ts). So this points at a local mock shaped exactly like
// the real spec, ready to repoint at a real `TiSupplierSource.baseUrl` once one goes live.
const TI_MOCK_SOURCE: TiSupplierSource = { supplierMpid: "MOCK", baseUrl: "mock" };

// Options[0].status is NOT inert metadata for live /run/dayahead calls, despite what
// DayAheadRequest.Options' doc comment in types.ts says - the EMS adapter's /current POST handler
// (emsadapter's DefaultApi.currentPost) uses each entry's status/time window as an active
// matching filter: it only surfaces a real asset whose own reported status contains (as a
// substring) one of these entries' status strings, and it clips the asset's reported capacity
// down to the overlap between the asset's own window and this entry's [starttime, endtime] - so a
// narrow window here silently hides capacity the asset actually has outside it. Every entry spans
// the full day for exactly that reason: the widest possible window can only ever reveal more of
// an asset's real capacity, never less. One entry per status type the EMS adapter's matching
// logic recognises (ForceCharge/ForceDischarge get the full discharge/charge treatment; Curtail
// is included for forward-compatibility - the adapter's current matching logic only performs its
// capacity lookup for statuses containing "force", so curtailment assets aren't actually
// discoverable via this endpoint yet, but this doesn't hurt once that's fixed). Reused for every
// day-ahead call this panel makes, including the risk scenario comparison and re-run-excluding.
const DAY_AHEAD_STATUS_TEMPLATE: ChessStatusWindow[] = [
  {
    status: "ForceCharge",
    service: "all",
    starttime: "00:00",
    endtime: "23:59",
    capacity: "1",
    recurrence: "daily",
    efficiency: 0,
    priority: 0,
    probability: 1,
    capacityStart: 0,
    capacityEnd: 1,
    capacityMax: 1,
    powerMax: 0,
    cycleCost: 0,
    cycleCarbon: 0,
    cycleCostUnit: "£/kWh",
    cycleCarbonUnit: "g/kWh",
  },
  {
    status: "ForceDischarge",
    service: "all",
    starttime: "00:00",
    endtime: "23:59",
    capacity: "1",
    recurrence: "daily",
    efficiency: 0,
    priority: 0,
    probability: 1,
    capacityStart: 0,
    capacityEnd: 1,
    capacityMax: 1,
    powerMax: 0,
    cycleCost: 0,
    cycleCarbon: 0,
    cycleCostUnit: "£/kWh",
    cycleCarbonUnit: "g/kWh",
  },
  {
    status: "Curtail",
    service: "all",
    starttime: "00:00",
    endtime: "23:59",
    capacity: "1",
    recurrence: "daily",
    efficiency: 0,
    priority: 0,
    probability: 1,
    capacityStart: 0,
    capacityEnd: 1,
    capacityMax: 1,
    powerMax: 0,
    cycleCost: 0,
    cycleCarbon: 0,
    cycleCostUnit: "£/kWh",
    cycleCarbonUnit: "g/kWh",
  },
];

export function DayAheadPanel({ capabilities, statusProfiles, onDispatched }: Props) {
  const { settings, setSettings } = useSettings();
  const [presetKey, setPresetKey] = useState<keyof typeof DAY_AHEAD_PRESETS>("weekday");
  const [maxPower, setMaxPower] = useState(DEFAULT_MAX_POWER_W);
  const [objective, setObjective] = useState<Objective>("cost");
  const [dispatch, setDispatch] = useState(false);
  // When on, each asset's net charge and net discharge over the day are constrained to be equal -
  // an asset only ever recharges from its own capacity, never another asset's. See
  // CHESSNetworkController.AllocateDayAhead for the full rationale.
  const [balanceAssets, setBalanceAssets] = useState(false);
  const [result, setResult] = useState<DayAheadResult | null>(null);
  // Snapshot of the real (un-inflated) demand forecast at the moment `result` was computed - not
  // the live `demand` value, which can drift afterwards (switching presets, the fleet forecast
  // arriving/changing in live mode) and would otherwise desync the chart/impact figures below from
  // what the displayed result was actually run against.
  const [resultDemand, setResultDemand] = useState<number[] | null>(null);
  const [busy, setBusy] = useState<"none" | "run" | "rerun" | "kpi">("none");
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [kpiResult, setKpiResult] = useState<OptimiserResultOption | null>(null);

  const [postcodeModalOpen, setPostcodeModalOpen] = useState(false);
  const [carbonForecast, setCarbonForecast] = useState<number[] | null>(null);
  const [carbonBusy, setCarbonBusy] = useState(false);
  const [carbonError, setCarbonError] = useState<string | null>(null);

  const [regionModalOpen, setRegionModalOpen] = useState(false);
  const [costTariff, setCostTariff] = useState<number[] | null>(null);
  const [costPeriodLabel, setCostPeriodLabel] = useState<string | null>(null);
  const [costBusy, setCostBusy] = useState(false);
  const [costError, setCostError] = useState<string | null>(null);

  // "Minimise cost" can source its tariff from the static Ofgem price cap (above) or from the
  // Tariff Interoperability (TI) API preview below.
  const [costSource, setCostSource] = useState<"static" | "ti">("static");

  const [tiTariff, setTiTariff] = useState<number[] | null>(null);
  const [tiBusy, setTiBusy] = useState(false);
  const [tiError, setTiError] = useState<string | null>(null);

  // "Minimise risk" adds two tools on top of the carbon-forecast-as-proxy-cost series every
  // non-cost objective already uses: a demand scaling factor (multiplies the forecast before
  // scheduling - above 1 hedges against the forecast underestimating real demand, below 1 tests
  // the opposite: what if the forecast overestimates it and less gets scheduled than will
  // actually be needed) and an asset-unavailability impact comparison, computed entirely from the
  // single schedule result already on screen - see `exclusionImpact` below.
  const [overprovisionFactor, setOverprovisionFactor] = useState(1);
  const [excludedAssetIds, setExcludedAssetIds] = useState<Set<string>>(new Set());

  const preset = DAY_AHEAD_PRESETS[presetKey];

  // Prefer the network's own forecast: each asset's status profile can carry
  // a `dayahead` array (its anticipated per-period draw), and summing those
  // across every CHESSStatusProfile gives the fleet's actual expected demand
  // for the day. Fall back to the illustrative preset curve only when none
  // of the fetched profiles supply a forecast yet.
  const fleetDemand = useMemo(() => sumDayAheadDemand(statusProfiles), [statusProfiles]);
  const usingFleetDemand = fleetDemand !== null;
  // Both sources are midnight-indexed (hour 0 = 00:00 UTC) - re-anchor to the current hour so
  // period 0 lines up with the scheduler's own period 0 (see rotateToCurrentHour).
  const demand = useMemo(() => rotateToCurrentHour(fleetDemand ?? preset.demand), [fleetDemand, preset.demand]);

  // "Minimise cost" fetches either the static Ofgem price cap unit rate (currency/kWh, flat across
  // all periods) for the chosen GB region, or a Tariff Interoperability API preview (mocked - see
  // TI_MOCK_SOURCE above); any other objective instead uses the fetched day-ahead carbon intensity
  // forecast (gCO2/kWh) for the chosen postcode.
  const isCostMode = objective === "cost";
  const isTiCost = isCostMode && costSource === "ti";
  const isRiskMode = objective === "risk";
  const isCarbonMode = objective === "carbon";
  // "Minimise risk" doesn't optimise against cost or carbon at all - the shave phase that covers
  // demand above the limit runs unconditionally regardless of tariff, so a flat/neutral series is
  // enough to drive the backend allocation. The risk measure actually shown (unserved demand
  // relative to the overprovision buffer - see riskPeriods below) is computed client-side from the
  // result instead, not sourced from any forecast.
  const neutralTariff = useMemo(() => demand.map(() => 0), [demand]);
  const activeSeries = isCostMode ? (costSource === "ti" ? tiTariff : costTariff) : isRiskMode ? neutralTariff : carbonForecast;
  const seriesName = isCostMode ? "Tariff" : "Carbon intensity";
  const formatSeriesValue = (value: number) =>
    isCostMode ? formatMoney(value, "GBP") : isRiskMode ? `${(value * 100).toFixed(0)}%` : formatCarbon(value);

  // The overprovision factor only applies when minimising risk - every other objective schedules
  // against the raw demand forecast unchanged.
  const effectiveDemand = isRiskMode && overprovisionFactor !== 1 ? demand.map((d) => d * overprovisionFactor) : demand;

  const assetLabel = (id: string) => capabilities.find((c) => c.id === id)?.identifier ?? id;

  function toggleExcludedAsset(id: string) {
    setExcludedAssetIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function loadCarbonForecast(postcode: string) {
    setCarbonBusy(true);
    setCarbonError(null);
    try {
      const periods = await fetchDayAheadCarbonIntensity(postcode);
      setCarbonForecast(hourlyCarbonIntensity(periods));
    } catch (err) {
      setCarbonForecast(null);
      setCarbonError((err as Error).message);
    } finally {
      setCarbonBusy(false);
    }
  }

  async function loadCostTariff(region: string) {
    setCostBusy(true);
    setCostError(null);
    try {
      const tariff = await fetchRegionElectricityTariff(region);
      setCostTariff(flatTariffCurve(tariff.unitRateGbpPerKwh));
      setCostPeriodLabel(tariff.periodLabel);
    } catch (err) {
      setCostTariff(null);
      setCostPeriodLabel(null);
      setCostError((err as Error).message);
    } finally {
      setCostBusy(false);
    }
  }

  async function loadTiTariff() {
    setTiBusy(true);
    setTiError(null);
    try {
      const periods = await fetchDayAheadTiTariff(TI_MOCK_SOURCE);
      setTiTariff(hourlyTiTariff(periods));
    } catch (err) {
      setTiTariff(null);
      setTiError((err as Error).message);
    } finally {
      setTiBusy(false);
    }
  }

  // A result computed under one objective/tariff source reflects that combination's inputs - clear
  // it on switch so a stale number is never shown re-labelled/re-formatted as a different unit, or
  // left looking current when it was actually computed against the other tariff source.
  useEffect(() => {
    setResult(null);
    setResultDemand(null);
    setKpiResult(null);
    setMessage(null);
    setExcludedAssetIds(new Set());
  }, [objective, costSource]);

  // Re-fetch whenever the saved postcode/region changes (including on first mount, if one was
  // already saved from a previous session).
  useEffect(() => {
    if (settings.postcode && isCarbonMode) loadCarbonForecast(settings.postcode);
  }, [settings.postcode, isCarbonMode]);

  useEffect(() => {
    if (settings.region) loadCostTariff(settings.region);
  }, [settings.region]);

  // The TI preview has no postcode/region input - it's a single mocked supplier source - so just
  // fetch it once the user switches to it.
  useEffect(() => {
    if (isTiCost) loadTiTariff();
  }, [isTiCost]);

  function savePostcode(postcode: string) {
    setSettings({ ...settings, postcode });
  }

  function saveRegion(region: string) {
    setSettings({ ...settings, region });
  }

  // Period 0 is no longer always midnight (see DayAheadRequest.PlanStart) - chart hour labels
  // need to be computed relative to whatever anchor the schedule actually ran (or will run)
  // against, not the raw period index, or they'd show "00:00, 01:00, ..." for a plan that
  // actually starts now.
  function periodHourLabel(anchorHour: number, period: number, hoursPerPeriod: number): string {
    const total = anchorHour + period * hoursPerPeriod;
    let hh = Math.floor(total) % 24;
    if (hh < 0) hh += 24;
    const mm = Math.round((total - Math.floor(total)) * 60);
    return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }

  // The pre-run preview has no result yet, so it anchors to "now" - the same default the backend
  // applies when a request omits PlanStart. Computed once (not on every render tick) since it's
  // only a chart label, not a live clock.
  const previewAnchorHour = useMemo(() => {
    const now = new Date();
    return now.getUTCHours() + now.getUTCMinutes() / 60 + now.getUTCSeconds() / 3600;
  }, []);

  const resultAnchorHour = useMemo(() => {
    if (!result) return 0;
    const planStart = new Date(result.planStart);
    return planStart.getUTCHours() + planStart.getUTCMinutes() / 60 + planStart.getUTCSeconds() / 3600;
  }, [result]);

  const showOverprovisionedDemand = isRiskMode && overprovisionFactor !== 1;
  const forecastRows = useMemo(
    () =>
      demand.map((d, h) => ({
        hour: periodHourLabel(previewAnchorHour, h, 1),
        Demand: d,
        ...(showOverprovisionedDemand ? { "Scaled demand": effectiveDemand[h] } : {}),
        ...(isRiskMode ? {} : { [seriesName]: activeSeries ? activeSeries[h] : undefined }),
      })),
    [demand, effectiveDemand, showOverprovisionedDemand, activeSeries, seriesName, isRiskMode, previewAnchorHour]
  );

  const lookup = (id: string) => {
    const cap = capabilities.find((c) => c.id === id);
    return cap ? { identifier: cap.identifier, location: cap.location } : undefined;
  };

  const mergedSchedules: ChessStatusProfile[] = useMemo(
    () => (result ? mergeSchedulesByAsset(result.schedules, lookup) : []),
    [result, capabilities]
  );

  const costSeriesName = isCostMode ? "Cost" : isRiskMode ? "Risk" : "Carbon";

  // "23:59" is how FormatHour/formatHourString render an end-of-day boundary that would
  // otherwise be "24:00" (see CHESSNetworkController.FormatHour and client.ts's
  // formatHourString) - treat it as exactly 24h so period-span arithmetic below doesn't come up
  // one period short for a window that runs to the end of the day.
  function parseHoursString(hhmm: string): number {
    if (hhmm === "23:59") return 24;
    const [h, m] = hhmm.split(":").map(Number);
    return h + m / 60;
  }

  // Recovers a window's hour-of-day as elapsed hours since the schedule's own anchor (see
  // DayAheadRequest.PlanStart) rather than since midnight - needed because a window's
  // starttime/endtime is now anchored to whatever real-world instant period 0 corresponds to, not
  // always "00:00". Doesn't handle a window spanning the entire horizon when anchorHour isn't ~0
  // (see CHESSNetworkController.BuildWindow's "one minute before its own start" convention) - that
  // edge case still falls back to treating it as a short, near-zero-length window.
  function hoursSinceAnchor(hhmm: string, anchorHour: number): number {
    if (hhmm === "23:59") return 24;
    const raw = parseHoursString(hhmm);
    return (raw - anchorHour + 24) % 24;
  }

  // Recomputes the impact of excluding one or more assets' flexibility from an already-computed
  // result, entirely client-side - no extra API calls. The result's own per-period grid
  // import/unserved (result.periods[].gridImport/.unserved, and their sum result.unservedEnergy)
  // is the cumulative total across every asset the allocator used - deliberately NOT
  // re-derived from demand curves or any other indirect reconstruction here, since that's an
  // easy way to introduce a mismatch between "what the backend actually computed" and "what this
  // approximates". Excluding an asset simply means subtracting its own contribution back out of
  // that cumulative total: each excluded schedule window carries the Wh it was allocated
  // (`capacity`, the authoritative wire field - `capacityEnd` is only reliably populated in demo
  // mode), and removing a discharge or curtailment window's Wh means that much energy reverts to
  // grid import (added back on top of what was already imported); removing a charge window's Wh
  // means that much import was never actually needed (subtracted). Recomputing unserved against
  // the same limit the result already used then gives a figure on exactly the same basis as
  // result.unservedEnergy, not a parallel, separately-derived one.
  const exclusionImpact = useMemo(() => {
    if (!result || excludedAssetIds.size === 0) return null;
    const periodHours = result.periodHours || 1;
    const periods = result.periods.length;
    const deltaWh = new Array<number>(periods).fill(0);

    for (const schedule of result.schedules) {
      if (!excludedAssetIds.has(schedule.id)) continue;
      for (const w of schedule.status) {
        const startPeriod = Math.round(hoursSinceAnchor(w.starttime, resultAnchorHour) / periodHours);
        const endPeriodExclusive = Math.round(hoursSinceAnchor(w.endtime, resultAnchorHour) / periodHours);
        const wh = Number(w.capacity) || 0;
        // Discharge and curtailment both reduce grid import while active - discharge by
        // supplying energy, curtailment by cutting the asset's own demand - so removing either
        // means MORE import is needed (sign +1). Only charge increases import while active, so
        // removing it means LESS import is needed (sign -1). Check "charge" first since
        // "ForceDischarge" also contains "charge" as a substring.
        const statusLower = w.status.toLowerCase();
        const sign = statusLower.includes("charge") && !statusLower.includes("discharge") ? -1 : 1;
        // A window whose end wraps back before its start (the legacy wrap-around
        // representation for a window crossing midnight, or the full-horizon "ends one minute
        // before its own start" convention) actually spans two disjoint ranges -
        // [startPeriod, periods) and [0, endPeriodExclusive) - not a single contiguous one. A
        // naive single-range loop's condition is false immediately whenever
        // endPeriodExclusive <= startPeriod, silently contributing nothing for that window -
        // which, since wrapping windows are common, made every exclusion look like a no-op
        // regardless of which or how many assets were selected. Split into both ranges instead,
        // apportioning Wh across them by period count.
        const ranges =
          endPeriodExclusive > startPeriod
            ? [[startPeriod, endPeriodExclusive]]
            : [
                [startPeriod, periods],
                [0, Math.max(0, endPeriodExclusive)],
              ];
        const totalCount = ranges.reduce((sum, [s, e]) => sum + Math.max(0, e - s), 0) || 1;
        const perPeriodWh = wh / totalCount;
        for (const [s, e] of ranges) {
          for (let t = Math.max(0, s); t < e && t < periods; t++) {
            deltaWh[t] += perPeriodWh * sign;
          }
        }
      }
    }

    let unservedEnergy = 0;
    const periods_ = result.periods.map((p) => {
      const gridImportWh = Math.max(0, p.gridImport * periodHours + deltaWh[p.period]);
      const gridImportW = gridImportWh / periodHours;
      const unservedW = Math.max(0, gridImportW - result.limit);
      unservedEnergy += unservedW * periodHours;
      return { ...p, gridImport: gridImportW, unserved: unservedW };
    });

    return { periods: periods_, unservedEnergy };
  }, [result, excludedAssetIds, resultAnchorHour]);

  // "Minimise risk"'s own measure: how much of the deliberately-added overprovision margin still
  // went unserved - not currency or carbon. `p.demand` is the inflated curve the schedule actually
  // ran against (see buildDayAheadRequest), so per-period buffer = p.demand - the real forecast
  // (resultDemand, same snapshot periodRows below reads from). Aggregate predicted/baseline risk
  // sum unserved and buffer across the whole day first, then divide once, rather than averaging
  // per-period ratios - that avoids periods with zero buffer (overprovisionFactor was 1, or the
  // period's own demand needed no margin) blowing up or skewing the average.
  //
  // overprovisionFactor defaults to 1 (no deliberate margin), which makes every period's buffer
  // exactly zero - with no fallback, every risk figure below would read a flat 0 forever,
  // completely independent of anything else going on (including an asset being excluded), which
  // is not "no risk", just "nothing to divide by". Falls back to the real demand itself as the
  // denominator in that case, so risk still means something (fraction of actual demand left
  // unserved) instead of unconditionally reading zero.
  const riskPeriods = useMemo(() => {
    if (!result || !isRiskMode) return null;
    const periodHours = result.periodHours || 1;
    let totalBufferWh = 0;
    let totalRealDemandWh = 0;
    let baselineUnservedWh = 0;
    const bufferByPeriod = result.periods.map((p) => {
      const realDemand = resultDemand?.[p.period] ?? p.demand;
      const bufferWh = Math.max(0, p.demand - realDemand) * periodHours;
      totalBufferWh += bufferWh;
      totalRealDemandWh += realDemand * periodHours;
      // Baseline must be "what would have gone unserved with no flexibility at
      // all, against the SAME (possibly overprovision-scaled) curve the
      // schedule actually ran against" - p.demand, not realDemand - to stay on
      // exactly the same basis as predictedRisk's own numerator
      // (result.unservedEnergy, likewise computed by the backend against
      // p.demand/effectiveDemand, not the real forecast). Using realDemand
      // here instead compared the no-flexibility case against an easier,
      // unscaled profile than the with-flexibility case was ever tested
      // against, so baseline risk read as lower than predicted risk almost by
      // construction whenever overprovisionFactor != 1, independent of
      // whether flexibility actually helped.
      baselineUnservedWh += Math.max(0, p.demand - result.limit) * periodHours;
      return bufferWh;
    });
    const denominator = totalBufferWh > 0 ? totalBufferWh : totalRealDemandWh;
    const periodDenominator = (i: number) => {
      if (bufferByPeriod[i] > 0) return bufferByPeriod[i];
      const realDemand = resultDemand?.[result.periods[i].period] ?? result.periods[i].demand;
      return realDemand * periodHours;
    };
    const perPeriod = result.periods.map((p, i) => {
      const d = periodDenominator(i);
      return d > 0 ? (p.unserved * periodHours) / d : 0;
    });
    const perPeriodExcluded = exclusionImpact
      ? exclusionImpact.periods.map((p, i) => {
          const d = periodDenominator(i);
          return d > 0 ? (p.unserved * periodHours) / d : 0;
        })
      : null;
    return {
      perPeriod,
      perPeriodExcluded,
      totalBufferWh: denominator,
      predictedRisk: denominator > 0 ? result.unservedEnergy / denominator : 0,
      baselineRisk: denominator > 0 ? baselineUnservedWh / denominator : 0,
    };
  }, [result, resultDemand, isRiskMode, exclusionImpact]);

  // `p.demand` echoes back whatever was actually sent as the request's Demand - under "Minimise
  // risk" with an overprovision factor applied, that's the inflated curve, not what will actually
  // be drawn. The chart should show the real forecast, so read it from the snapshot taken when
  // this result was run (`resultDemand`), not the live `demand` value, which may have since drifted.
  const periodRows = useMemo(
    () =>
      result
        ? result.periods.map((p, i) => ({
            hour: periodHourLabel(resultAnchorHour, p.period, result.periodHours || 1),
            Demand: resultDemand?.[p.period] ?? p.demand,
            "Grid import": p.gridImport,
            ...(exclusionImpact ? { "Grid import (selected unavailable)": exclusionImpact.periods[i].gridImport } : {}),
            [costSeriesName]: isRiskMode ? riskPeriods?.perPeriod[i] ?? 0 : p.cost,
            ...(isRiskMode && riskPeriods?.perPeriodExcluded
              ? { [`${costSeriesName} (selected unavailable)`]: riskPeriods.perPeriodExcluded[i] }
              : {}),
          }))
        : [],
    [result, costSeriesName, exclusionImpact, resultDemand, isRiskMode, riskPeriods, resultAnchorHour]
  );

  function buildDayAheadRequest(unavailableChessIds?: string[]): DayAheadRequest {
    return {
      Limits: [{ Name: "maxpower", Unit: "W", Value: maxPower }],
      Options: [{ objective, option: "dayahead", status: DAY_AHEAD_STATUS_TEMPLATE }],
      Demand: effectiveDemand,
      Tariff: activeSeries!,
      PeriodHours: 1,
      Recurrence: "daily",
      Dispatch: dispatch,
      BalanceAssets: balanceAssets,
      UnavailableChessIds: unavailableChessIds,
    };
  }

  async function handleRun() {
    if (!activeSeries) {
      setMessage({
        text: isTiCost
          ? "Click \"Refresh tariff\" to load the mocked TI preview before running."
          : isCostMode
          ? "Set a price-cap region to fetch the current tariff before running."
          : "Set a postcode to fetch the day-ahead carbon forecast before running.",
        error: true,
      });
      return;
    }
    setBusy("run");
    setMessage(null);
    setKpiResult(null);
    try {
      const response = await runDayAhead(settings, buildDayAheadRequest());
      setResult(response);
      setResultDemand(demand);
      setExcludedAssetIds(new Set());
      setMessage({
        text: dispatch
          ? `Day-ahead schedule computed and dispatched to ${mergeSchedulesByAsset(response.schedules).length} asset(s).`
          : "Day-ahead schedule computed (not dispatched).",
      });
      if (dispatch) onDispatched();
    } catch (err) {
      setMessage({ text: (err as Error).message, error: true });
    } finally {
      setBusy("none");
    }
  }

  // Re-runs the full day-ahead optimisation (not just the client-side approximation in
  // `exclusionImpact` above) with the ticked assets' capacity genuinely removed from the resource
  // pool the allocator sees - a real re-optimisation, not an estimate. Replaces the current result
  // outright, since the exclusion is now baked into it rather than hypothetical.
  async function handleRerunExcluding() {
    if (!activeSeries || excludedAssetIds.size === 0) return;
    setBusy("rerun");
    setMessage(null);
    setKpiResult(null);
    try {
      const response = await runDayAhead(settings, buildDayAheadRequest(Array.from(excludedAssetIds)));
      setResult(response);
      setResultDemand(demand);
      setExcludedAssetIds(new Set());
      setMessage({
        text: dispatch
          ? `Day-ahead schedule re-run excluding the selected asset(s) and dispatched to ${mergeSchedulesByAsset(response.schedules).length} asset(s).`
          : "Day-ahead schedule re-run excluding the selected asset(s) (not dispatched).",
      });
      if (dispatch) onDispatched();
    } catch (err) {
      setMessage({ text: (err as Error).message, error: true });
    } finally {
      setBusy("none");
    }
  }

  async function handleRunKpi() {
    if (!result) return;
    setBusy("kpi");
    try {
      const merged = mergeSchedulesByAsset(result.schedules);
      const responses = await Promise.all(
        merged.map((m) =>
          runOptimiser(settings, { Limits: [], Options: [{ objective, option: m.id, status: m.status }] })
        )
      );
      const aggregated = aggregateOptimiserResults(
        responses.map((r) => r[0]).filter(Boolean),
        "dayahead-network"
      );
      setKpiResult(aggregated);
    } catch (err) {
      setMessage({ text: (err as Error).message, error: true });
    } finally {
      setBusy("none");
    }
  }

  const savings = result ? result.baselineCost - result.predictedCost : 0;
  const savingsPct = result && result.baselineCost > 0 ? (savings / result.baselineCost) * 100 : 0;
  // Demand crossed the limit in at least one period but nothing was allocated to shave it -
  // distinct from "the limit was never crossed, so no flexibility was needed" (see empty-state
  // below). In live mode this combination almost always means the AAS server's call to the EMS
  // adapter (http://emsadapter.default.svc/current) returned nothing - it's unreachable, not
  // deployed, or has no assets with spare capacity right now - rather than a dashboard issue.
  const demandExceededLimit = result ? result.periods.some((p) => p.demand > result.limit) : false;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div className="card">
        <div className="form-grid" style={{ gridTemplateColumns: "1fr 1fr 1fr", display: "grid" }}>
          <div className="field">
            <label>Demand forecast</label>
            {settings.mode === "demo" && (
              <div className="radio-row">
                {Object.entries(DAY_AHEAD_PRESETS).map(([key, p]) => (
                  <label key={key}>
                    <input
                      type="radio"
                      checked={presetKey === key}
                      onChange={() => setPresetKey(key as keyof typeof DAY_AHEAD_PRESETS)}
                    />
                    {p.label}
                  </label>
                ))}
              </div>
            )}
            <span className="hint">
              {usingFleetDemand
                ? "Demand forecast: summed from the dayahead profile of every registered CHESS asset."
                : "Demand forecast: preset curve - no asset currently reports a dayahead profile."}
            </span>
          </div>
          <div className="field">
            <label htmlFor="max-power">Max site import (maxpower limit)</label>
            <input
              id="max-power"
              type="range"
              min={1000}
              max={500000}
              step={1000}
              value={maxPower}
              onChange={(e) => setMaxPower(Number(e.target.value))}
            />
            <span className="hint">{formatW(maxPower)}</span>
          </div>
          <div className="field">
            <label>Objective</label>
            <div className="radio-row">
              <label>
                <input type="radio" checked={objective === "cost"} onChange={() => setObjective("cost")} />
                Minimise cost
              </label>
              <label>
                <input type="radio" checked={objective === "carbon"} onChange={() => setObjective("carbon")} />
                Minimise carbon
              </label>
              <label>
                <input type="radio" checked={objective === "risk"} onChange={() => setObjective("risk")} />
                Minimise risk
              </label>
            </div>
          </div>
        </div>

        {isCostMode ? (
          <div className="field" style={{ marginTop: 18 }}>
            <label>Tariff source</label>
            <div className="radio-row">
              <label>
                <input type="radio" checked={costSource === "static"} onChange={() => setCostSource("static")} />
                Static (Ofgem price cap)
              </label>
              <label>
                <input type="radio" checked={costSource === "ti"} onChange={() => setCostSource("ti")} />
                Tariff Interoperability API (preview, mocked)
              </label>
            </div>

            {costSource === "static" ? (
              <>
                <div className="btn-row" style={{ marginTop: 8 }}>
                  <button className="btn" onClick={() => setRegionModalOpen(true)}>
                    {settings.region ? `Region: ${regionLabel(settings.region)}` : "Set region"}
                  </button>
                  {settings.region && (
                    <button className="btn" onClick={() => loadCostTariff(settings.region)} disabled={costBusy}>
                      {costBusy ? "Refreshing…" : "Refresh tariff"}
                    </button>
                  )}
                </div>
                <span className={"hint" + (costError ? " status-line error" : "")} style={{ display: "block", marginTop: 4 }}>
                  {costBusy
                    ? "Fetching the current Ofgem price cap unit rate…"
                    : costError
                    ? costError
                    : costTariff
                    ? `Loaded the UtilityPrices.co.uk price cap for ${regionLabel(settings.region)}${
                        costPeriodLabel ? ` (${costPeriodLabel})` : ""
                      }.`
                    : "Set a GB price-cap region to fetch the current electricity unit rate."}
                </span>
              </>
            ) : (
              <>
                <div className="hint" style={{ display: "block", marginTop: 8 }}>
                  No GB electricity supplier has a live Tariff Interoperability endpoint yet - Phase 1a
                  (public tariff pricing) isn't mandatory until 18 Feb 2027, and suppliers are still in
                  their implementation/testing window. This uses a local mock built to the exact TI
                  "Supplier Tariffs" schema, so it's ready to point at a real supplier endpoint once one
                  goes live (see TI_MOCK_SOURCE in DayAheadPanel.tsx).
                </div>
                <div className="btn-row" style={{ marginTop: 8 }}>
                  <button className="btn" onClick={loadTiTariff} disabled={tiBusy}>
                    {tiBusy ? "Refreshing…" : "Refresh tariff"}
                  </button>
                </div>
                <span className={"hint" + (tiError ? " status-line error" : "")} style={{ display: "block", marginTop: 4 }}>
                  {tiBusy
                    ? "Fetching the next 24h of rates from the mocked TI supplier endpoint…"
                    : tiError
                    ? tiError
                    : tiTariff
                    ? "Loaded the mocked TI dynamic tariff for the next 24h (no real supplier endpoint is live yet)."
                    : "Click \"Refresh tariff\" to load the mocked TI preview."}
                </span>
              </>
            )}
          </div>
        ) : isRiskMode ? (
          <div className="field" style={{ marginTop: 18 }}>
            <label htmlFor="overprovision-factor">Demand scaling factor (over/under-provision test)</label>
            <input
              id="overprovision-factor"
              type="range"
              min={0}
              max={2}
              step={0.05}
              value={overprovisionFactor}
              onChange={(e) => setOverprovisionFactor(Number(e.target.value))}
            />
            <span className="hint">
              {`${(overprovisionFactor * 100).toFixed(0)}% of forecast demand`}
              {overprovisionFactor > 1 &&
                " - scheduling against the inflated curve below to hedge against the forecast underestimating real demand."}
              {overprovisionFactor < 1 &&
                " - scheduling against the deflated curve below to test what happens if the forecast overestimates real demand."}
            </span>
            <span className="hint" style={{ display: "block", marginTop: 8 }}>
              "Minimise risk" doesn't optimise against cost or carbon - the risk measure shown on the
              graphs below is unserved demand as a fraction of this margin's buffer (the extra demand
              it adds above 100%), i.e. how much of the safety margin still wasn't enough. Below 100%
              there's no buffer to measure against, so risk falls back to a fraction of total real
              demand instead.
            </span>
          </div>
        ) : (
          <div className="field" style={{ marginTop: 18 }}>
            <label>Carbon forecast postcode</label>
            <div className="btn-row" style={{ marginTop: 4 }}>
              <button className="btn" onClick={() => setPostcodeModalOpen(true)}>
                {settings.postcode ? `Postcode: ${settings.postcode}` : "Set postcode"}
              </button>
              {settings.postcode && (
                <button className="btn" onClick={() => loadCarbonForecast(settings.postcode)} disabled={carbonBusy}>
                  {carbonBusy ? "Refreshing…" : "Refresh forecast"}
                </button>
              )}
            </div>
            <span className={"hint" + (carbonError ? " status-line error" : "")} style={{ display: "block", marginTop: 4 }}>
              {carbonBusy
                ? "Fetching the next 24h of regional carbon intensity forecast…"
                : carbonError
                ? carbonError
                : carbonForecast
                ? `Loaded the National Grid ESO carbon intensity forecast for the next 24h for ${settings.postcode}.`
                : "Set a UK postcode area to fetch the next 24h's carbon intensity forecast."}
            </span>
          </div>
        )}

        <div className="section-title" style={{ marginTop: 18 }}>
          24h forecast preview
        </div>
        <ResponsiveContainer width="100%" height={140}>
          <ComposedChart data={forecastRows} margin={{ top: 4, right: 12, left: 0, bottom: 0 }}>
            <CartesianGrid stroke="var(--gridline)" vertical={false} />
            <XAxis dataKey="hour" interval={3} tick={{ fill: "var(--text-muted)", fontSize: 11 }} axisLine={{ stroke: "var(--baseline)" }} tickLine={false} />
            <YAxis yAxisId="power" tick={{ fill: "var(--text-muted)", fontSize: 11 }} axisLine={false} tickLine={false} tickFormatter={(v: number) => formatW(v)} width={56} />
            {!isRiskMode && (
              <YAxis
                yAxisId="series"
                orientation="right"
                tick={{ fill: "var(--text-muted)", fontSize: 11 }}
                axisLine={false}
                tickLine={false}
                tickFormatter={(v: number) => (isCostMode ? `${(v * 100).toFixed(0)}p` : v.toFixed(0))}
                width={44}
              />
            )}
            <ReferenceLine yAxisId="power" y={maxPower} stroke="var(--status-critical)" strokeDasharray="4 4" label={{ value: "Limit", position: "right", fill: "var(--status-critical)", fontSize: 11 }} />
            <Tooltip
              contentStyle={{ background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12.5 }}
              formatter={(value, name) =>
                name === seriesName
                  ? [isCostMode ? `${(Number(value) * 100).toFixed(1)}p/kWh` : `${Number(value).toFixed(0)} gCO₂/kWh`, name]
                  : [formatW(Number(value)), name]
              }
            />
            <Area yAxisId="power" type="monotone" dataKey="Demand" stroke="var(--series-1)" fill="var(--series-1)" fillOpacity={0.18} strokeWidth={2} />
            {showOverprovisionedDemand && (
              <Line
                yAxisId="power"
                type="monotone"
                dataKey="Scaled demand"
                stroke="var(--series-3)"
                strokeWidth={2}
                strokeDasharray="4 4"
                dot={false}
              />
            )}
            {!isRiskMode && (
              <Line yAxisId="series" type="monotone" dataKey={seriesName} stroke="var(--series-2)" strokeWidth={2} dot={false} connectNulls />
            )}
          </ComposedChart>
        </ResponsiveContainer>

        <div className="btn-row" style={{ marginTop: 16 }}>
          <button className="btn primary" onClick={handleRun} disabled={busy !== "none" || !activeSeries}>
            {busy === "run" ? "Running…" : "Run day-ahead schedule"}
          </button>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={dispatch} onChange={(e) => setDispatch(e.target.checked)} />
            Dispatch to assets
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }} title="Each asset only ever recharges from its own capacity - whatever it discharges over the day, it must fully recharge itself, rather than relying on another asset's headroom.">
            <input type="checkbox" checked={balanceAssets} onChange={(e) => setBalanceAssets(e.target.checked)} />
            Balance charge/discharge per asset
          </label>
          {message && <span className={"status-line" + (message.error ? " error" : " good")}>{message.text}</span>}
        </div>
      </div>

      {postcodeModalOpen && (
        <PostcodeModal
          initialValue={settings.postcode}
          onSave={savePostcode}
          onClose={() => setPostcodeModalOpen(false)}
        />
      )}

      {regionModalOpen && (
        <RegionModal initialValue={settings.region} onSave={saveRegion} onClose={() => setRegionModalOpen(false)} />
      )}

      {result && (
        <>
          {isRiskMode && result.schedules.length > 0 && (
            <div className="card">
              <div className="section-title">Asset-unavailability impact</div>
              <div className="field">
                <label>Exclude from this result (recomputed instantly, no re-run needed)</label>
                <div className="radio-row">
                  {Array.from(new Set(result.schedules.map((s) => s.id))).map((id) => (
                    <label key={id}>
                      <input
                        type="checkbox"
                        checked={excludedAssetIds.has(id)}
                        onChange={() => toggleExcludedAsset(id)}
                      />
                      {assetLabel(id)}
                    </label>
                  ))}
                </div>
                <span className="hint">
                  Only assets this result actually allocated capacity to can be excluded - their Wh
                  contribution (the "capacity" each window returned) is removed period-by-period and
                  cost/unserved-energy are recomputed from the same formulas the schedule itself uses.
                </span>
              </div>
              {exclusionImpact && riskPeriods && (
                <div className="stat-grid" style={{ marginTop: 12 }}>
                  <div className="stat-tile">
                    <span className="label">Risk if selected unavailable</span>
                    <span className="value">
                      {formatSeriesValue(riskPeriods.totalBufferWh > 0 ? exclusionImpact.unservedEnergy / riskPeriods.totalBufferWh : 0)}
                    </span>
                  </div>
                  <div className="stat-tile">
                    <span className="label">Change vs computed result</span>
                    <span
                      className="value"
                      style={{
                        color:
                          exclusionImpact.unservedEnergy > result.unservedEnergy
                            ? "var(--status-critical)"
                            : undefined,
                      }}
                    >
                      {formatSeriesValue(
                        riskPeriods.totalBufferWh > 0
                          ? (exclusionImpact.unservedEnergy - result.unservedEnergy) / riskPeriods.totalBufferWh
                          : 0
                      )}
                    </span>
                  </div>
                  <div className="stat-tile">
                    <span className="label">Unserved demand if selected unavailable</span>
                    <span className="value" style={{ color: exclusionImpact.unservedEnergy > 0 ? "var(--status-critical)" : undefined }}>
                      {(exclusionImpact.unservedEnergy / 1000).toFixed(2)} kWh
                    </span>
                  </div>
                  <div className="stat-tile">
                    <span className="label">Change vs computed result</span>
                    <span
                      className="value"
                      style={{
                        color:
                          exclusionImpact.unservedEnergy > result.unservedEnergy
                            ? "var(--status-critical)"
                            : undefined,
                      }}
                    >
                      {((exclusionImpact.unservedEnergy - result.unservedEnergy) / 1000).toFixed(2)} kWh
                    </span>
                  </div>
                </div>
              )}
              {excludedAssetIds.size > 0 && (
                <div className="btn-row" style={{ marginTop: 12 }}>
                  <button className="btn" onClick={handleRerunExcluding} disabled={busy !== "none"}>
                    {busy === "rerun" ? "Re-running…" : "Re-run excluding selected"}
                  </button>
                  <span className="field hint" style={{ margin: 0 }}>
                    Actually re-optimises with the selected asset(s)' capacity removed from the
                    pool entirely, instead of the instant estimate above - replaces this result.
                  </span>
                </div>
              )}
            </div>
          )}

          <div className="stat-grid">
            <div className="stat-tile">
              <span className="label">{isCostMode ? "Cost predicted" : isRiskMode ? "Risk predicted" : "Carbon predicted"}</span>
              <span className="value">{formatSeriesValue(isRiskMode ? riskPeriods?.predictedRisk ?? 0 : result.predictedCost)}</span>
            </div>
            <div className="stat-tile">
              <span className="label">{isCostMode ? "Cost baseline" : isRiskMode ? "Risk baseline" : "Carbon baseline"} (no flexibility)</span>
              <span className="value">{formatSeriesValue(isRiskMode ? riskPeriods?.baselineRisk ?? 0 : result.baselineCost)}</span>
            </div>
            <div className="stat-tile">
              <span className="label">Predicted {isCostMode ? "cost" : isRiskMode ? "risk" : "carbon"} savings</span>
              <span className="value good">
                {isRiskMode
                  ? formatSeriesValue((riskPeriods?.baselineRisk ?? 0) - (riskPeriods?.predictedRisk ?? 0))
                  : `${formatSeriesValue(savings)} (${savingsPct.toFixed(0)}%)`}
              </span>
            </div>
            <div className="stat-tile">
              <span className="label">Unserved demand</span>
              <span className="value" style={{ color: result.unservedEnergy > 0 ? "var(--status-critical)" : undefined }}>
                {(result.unservedEnergy / 1000).toFixed(2)} kWh
              </span>
            </div>
            <div
              className="stat-tile"
              title="Energy discharged that the allocator could not recharge within the day - with 'Balance charge/discharge per asset' off, this is a fleet-wide shortfall; with it on, each asset is individually capped to avoid this, so it should stay at zero."
            >
              <span className="label">Unreplenished discharge</span>
              <span className="value" style={{ color: result.unreplenishedEnergy > 0 ? "var(--status-critical)" : undefined }}>
                {(result.unreplenishedEnergy / 1000).toFixed(2)} kWh
              </span>
            </div>
          </div>

          <div className="card">
            <div className="section-title">Demand vs grid import (next 24h)</div>
            <ResponsiveContainer width="100%" height={240}>
              <ComposedChart data={periodRows} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                <CartesianGrid stroke="var(--gridline)" vertical={false} />
                <XAxis dataKey="hour" interval={2} tick={{ fill: "var(--text-muted)", fontSize: 12 }} axisLine={{ stroke: "var(--baseline)" }} tickLine={false} />
                <YAxis tick={{ fill: "var(--text-muted)", fontSize: 12 }} axisLine={false} tickLine={false} tickFormatter={(v: number) => formatW(v)} width={64} />
                <ReferenceLine y={result.limit} stroke="var(--status-critical)" strokeDasharray="4 4" label={{ value: "Limit", position: "right", fill: "var(--status-critical)", fontSize: 11 }} />
                <Tooltip
                  contentStyle={{ background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12.5 }}
                  formatter={(value) => formatW(Number(value))}
                />
                <Legend wrapperStyle={{ fontSize: 12.5, color: "var(--text-secondary)" }} />
                <Area type="monotone" dataKey="Demand" stroke="var(--series-3)" fill="var(--series-3)" fillOpacity={0.12} strokeWidth={1.5} />
                <Line type="monotone" dataKey="Grid import" stroke="var(--series-1)" strokeWidth={2} dot={false} />
                {exclusionImpact && (
                  <Line
                    type="monotone"
                    dataKey="Grid import (selected unavailable)"
                    stroke="var(--status-critical)"
                    strokeWidth={2}
                    strokeDasharray="4 4"
                    dot={false}
                  />
                )}
              </ComposedChart>
            </ResponsiveContainer>
          </div>

          <div className="card">
            <div className="section-title">{isCostMode ? "Cost" : isRiskMode ? "Risk" : "Carbon"} predicted per hour</div>
            <ResponsiveContainer width="100%" height={200}>
              <BarChart data={periodRows} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                <CartesianGrid stroke="var(--gridline)" vertical={false} />
                <XAxis dataKey="hour" interval={2} tick={{ fill: "var(--text-muted)", fontSize: 12 }} axisLine={{ stroke: "var(--baseline)" }} tickLine={false} />
                <YAxis
                  tick={{ fill: "var(--text-muted)", fontSize: 12 }}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={(v: number) => formatSeriesValue(v)}
                  width={80}
                />
                <Tooltip
                  contentStyle={{ background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12.5 }}
                  formatter={(value) => formatSeriesValue(Number(value))}
                />
                {isRiskMode && riskPeriods?.perPeriodExcluded && <Legend wrapperStyle={{ fontSize: 12.5, color: "var(--text-secondary)" }} />}
                <Bar dataKey={costSeriesName} fill="var(--series-1)" radius={[4, 4, 0, 0]} maxBarSize={22} />
                {isRiskMode && riskPeriods?.perPeriodExcluded && (
                  <Bar
                    dataKey={`${costSeriesName} (selected unavailable)`}
                    fill="var(--status-critical)"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={22}
                  />
                )}
              </BarChart>
            </ResponsiveContainer>
          </div>

          <div className="card">
            <div className="section-title">
              Dispatched schedule ({mergedSchedules.length} asset{mergedSchedules.length === 1 ? "" : "s"} allocated)
            </div>
            {mergedSchedules.length ? (
              <FlexibilityTimeline profiles={mergedSchedules} />
            ) : demandExceededLimit ? (
              <div className="empty-state status-line error">
                Demand exceeded the {formatW(result!.limit)} limit in at least one period ({(result!.unservedEnergy / 1000).toFixed(2)} kWh
                unserved), but no flexibility capacity was available to shave it.
                {settings.mode === "live" &&
                  " Check that the EMS adapter (emsadapter.default.svc) is deployed and reachable from the AAS server, and that its registered assets currently have spare capacity."}
              </div>
            ) : (
              <div className="empty-state">No flexibility capacity was needed to stay under the limit.</div>
            )}
          </div>

          {mergedSchedules.length > 0 && (
            <div className="card">
              <div className="btn-row">
                <button className="btn" onClick={handleRunKpi} disabled={busy !== "none"}>
                  {busy === "kpi" ? "Running…" : "Run /opt/1.0.0/run on this schedule"}
                </button>
                <span className="field hint" style={{ margin: 0 }}>
                  Cross-checks the day-ahead plan against the optimiser's per-priority-level KPI breakdown.
                </span>
              </div>
              {kpiResult && (
                <div style={{ marginTop: 16 }}>
                  <KpiBreakdownChart result={kpiResult} />
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
