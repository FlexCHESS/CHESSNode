/*
*   FlexCHESS - day-ahead cost-minimising scheduler request/response models
*   tim@toshiba-bril.com
*/
using System;
using IoT.Services;

namespace IO.Swagger.Controllers
{
    // Request to compute (and optionally dispatch) a day-ahead schedule that keeps
    // predicted grid import at or below a maximum power limit while minimising predicted cost.
    public class DayAheadRequest
    {
        // Expects one entry named "maxpower" (unit "W") giving the demand limit to respect
        public Limit[] Limits { get; set; }

        // Reused from the /run contract so callers can label the run - Objective/Option are
        // echoed back in the result. Status is ignored: the discharge/charge query windows
        // used to ask the EMS adapter for available flexibility are built internally.
        public OptionIn[] Options { get; set; }

        // Forecast net demand (before any flexibility is applied), one value per period, in W
        public Double[] Demand { get; set; }

        // Day-ahead price forecast, one value per period, in currency/kWh, aligned with Demand
        public Double[] Tariff { get; set; }

        // Duration represented by each Demand/Tariff entry, in hours (default: 1 = hourly)
        public Double PeriodHours { get; set; } = 1;

        // Recurrence label applied to the generated schedule entries (default: "daily")
        public String Recurrence { get; set; } = "daily";

        // CHESS ids to exclude entirely from the available discharge/charge capacity for this run -
        // lets a caller ask "what would this day look like if these assets were offline?" (e.g. the
        // Day-ahead tab's "Minimise risk" re-run-excluding-selected option) by actually
        // re-optimising without them, rather than approximating the impact client-side. Null/empty
        // means every asset the EMS adapter reports is available, as before.
        public String[] UnavailableChessIds { get; set; }

        // If true, each asset's net charge and net discharge over the day are constrained to be
        // equal - whatever an asset discharges, only that same asset's own charge capacity may
        // recharge it, rather than any charge capacity across the fleet. Default false: only the
        // aggregate total discharged across every asset is guaranteed to be recharged.
        public Boolean BalanceAssets { get; set; } = false;

        // If true (default), POST the resulting schedule to each affected CHESS via the EMS
        // adapter's /status/{id} operation. If false, only the computed plan is returned.
        public Boolean Dispatch { get; set; } = true;

        // The real-world instant period 0 corresponds to - defaults to now (UTC) if not
        // supplied, so by default the schedule starts from the current time rather than always
        // midnight of the current day. Later periods roll forward from this anchor and, once the
        // horizon crosses midnight, the generated windows' starttime/endtime (still a bare
        // "HH:mm" time-of-day, same wire format as always) wrap past "00:00" rather than clamping
        // at "23:59" - e.g. a window spanning 23:30-01:30.
        public DateTime? PlanStart { get; set; }
    }

    public class DayAheadPeriod
    {
        public Int32 Period { get; set; }
        public Double Demand { get; set; }
        public Double GridImport { get; set; }
        public Double Unserved { get; set; }
        public Double Tariff { get; set; }
        public Double Cost { get; set; }
    }

    public class DayAheadResult
    {
        public String Objective { get; set; }
        public Double Limit { get; set; }
        public Double PredictedCost { get; set; }
        public Double BaselineCost { get; set; }
        public Double UnservedEnergy { get; set; }
        public Double UnreplenishedEnergy { get; set; }

        // Duration represented by each entry in Periods, in hours - carried over from the
        // request so downstream consumers (e.g. the Piclo bid submission endpoint) can map
        // a period index back to a time-of-day window without recomputing it.
        public Double PeriodHours { get; set; }
        public DayAheadPeriod[] Periods { get; set; }
        public CHESSStatus[] Schedules { get; set; }

        // Echoes the anchor actually used for period 0 (see DayAheadRequest.PlanStart) - lets a
        // caller confirm which real-world instant period 0 corresponds to without its own clock
        // needing to agree with the server's.
        public DateTime PlanStart { get; set; }
    }
}
