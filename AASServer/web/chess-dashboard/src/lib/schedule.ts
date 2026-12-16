import type { ChessStatusProfile, ChessStatusWindow } from "../types";
import { toMinutes } from "./time";

// Folds windows that are sequential or overlapping in time *and* share the same status (e.g. two
// ForceDischarge windows contributed by different underlying resources that both cover, say,
// 05:00) into a single window spanning their combined range, summing their Wh. Mirrors
// CHESSNetworkController.MergeSequentialWindows.
export function mergeSequentialWindows(windows: ChessStatusWindow[]): ChessStatusWindow[] {
  const merged: ChessStatusWindow[] = [];
  const byStatus = new Map<string, ChessStatusWindow[]>();
  for (const w of windows) {
    if (!byStatus.has(w.status)) byStatus.set(w.status, []);
    byStatus.get(w.status)!.push(w);
  }

  for (const group of byStatus.values()) {
    const sorted = [...group].sort((a, b) => toMinutes(a.starttime) - toMinutes(b.starttime));
    let current: ChessStatusWindow | null = null;
    let currentEndMinutes = 0;
    let currentWh = 0;
    for (const w of sorted) {
      const startMinutes = toMinutes(w.starttime);
      const endMinutes = toMinutes(w.endtime);
      const wh = Number(w.capacity);
      if (current && startMinutes <= currentEndMinutes) {
        currentEndMinutes = Math.max(currentEndMinutes, endMinutes);
        currentWh += wh;
        current.endtime = currentEndMinutes >= 24 * 60 ? "23:59" : minutesToHhMm(currentEndMinutes);
        current.capacity = String(currentWh);
        current.capacityEnd = currentWh;
      } else {
        if (current) merged.push(current);
        current = { ...w };
        currentEndMinutes = endMinutes;
        currentWh = wh;
      }
    }
    if (current) merged.push(current);
  }

  return merged.sort((a, b) => toMinutes(a.starttime) - toMinutes(b.starttime));
}

function minutesToHhMm(minutes: number): string {
  const hh = Math.floor(minutes / 60);
  const mm = minutes % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

// DayAheadResult.Schedules can contain more than one entry per CHESS id - a single asset can be
// backed by more than one underlying resource (e.g. a charge resource and a discharge resource on
// the same asset). Merge them for display/persistence so each asset appears once, consolidating
// any sequential or overlapping windows of the same status along the way.
export function mergeSchedulesByAsset(
  schedules: ChessStatusProfile[],
  lookup?: (id: string) => { identifier: string; location: string } | undefined
): ChessStatusProfile[] {
  const byId = new Map<string, ChessStatusProfile>();
  const sourceCount = new Map<string, number>();

  for (const s of schedules) {
    const meta = lookup?.(s.id);
    sourceCount.set(s.id, (sourceCount.get(s.id) ?? 0) + 1);
    const existing = byId.get(s.id);
    if (existing) {
      existing.status = [...existing.status, ...s.status];
    } else {
      byId.set(s.id, {
        identifier: meta?.identifier ?? s.identifier ?? s.id,
        location: meta?.location ?? s.location ?? "",
        id: s.id,
        status: [...s.status],
      });
    }
  }

  // Only re-merge an id's windows when they actually came from more than one source schedule
  // entry - the case this function exists for. A single entry's own windows were already built
  // (and, where a run would otherwise cross a day boundary, deliberately split - see
  // CHESSNetworkController.BuildSchedules) by whoever produced this schedule, on a basis that
  // knows which period each window covers. Re-merging by wall-clock-minute adjacency alone can't
  // tell a window ~24h later that merely starts near the same clock time from a genuinely
  // adjacent one, so doing it unconditionally glued an already-correct day-boundary split back
  // into one window - reintroducing "looks like it's using far more than the asset's current SOC
  // allows" for exactly the periods that split was there to keep apart.
  for (const [id, p] of byId) {
    if ((sourceCount.get(id) ?? 0) > 1) {
      p.status = mergeSequentialWindows(p.status);
    }
  }

  return Array.from(byId.values());
}
