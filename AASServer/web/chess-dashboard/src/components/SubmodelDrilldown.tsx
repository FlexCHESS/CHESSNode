import { useState } from "react";
import type { SubmodelElementRow } from "../types";
import { useSettings } from "../state/SettingsContext";
import { fetchSubmodelElements } from "../api/client";

interface Props {
  chessId: string;
  submodel: string;
}

// One expandable row in AssetDetail's "Submodels" field - fetches
// GET {baseUrl}/aas/3.0/aas/submodels/{chessId}{submodel}/submodel-elements/$value on first
// expand and caches the result for the lifetime of this component, so toggling closed/open again
// doesn't re-fetch.
export function SubmodelDrilldown({ chessId, submodel }: Props) {
  const { settings } = useSettings();
  const [open, setOpen] = useState(false);
  const [elements, setElements] = useState<SubmodelElementRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    const next = !open;
    setOpen(next);
    if (!next || elements !== null || busy) return;
    setBusy(true);
    setError(null);
    try {
      setElements(await fetchSubmodelElements(settings, chessId, submodel));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <button className="btn" onClick={toggle} style={{ fontSize: 12.5, padding: "4px 10px" }}>
        {open ? "▾" : "▸"} {submodel}
      </button>
      {open && (
        <div style={{ marginTop: 6 }}>
          {busy ? (
            <span className="hint">Fetching submodel-elements…</span>
          ) : error ? (
            <span className="status-line error">{error}</span>
          ) : elements && elements.length ? (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Id</th>
                    <th>Value</th>
                    <th>Unit</th>
                    <th>Data type</th>
                    <th>Symbol</th>
                  </tr>
                </thead>
                <tbody>
                  {elements.map((el, i) => (
                    <tr key={el.id ?? i}>
                      <td>{el.id ?? "—"}</td>
                      <td>{el.value ?? "—"}</td>
                      <td>{el.unit ?? "—"}</td>
                      <td>{el.dataType ?? "—"}</td>
                      <td>{el.symbol ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <span className="hint">No submodel elements returned.</span>
          )}
        </div>
      )}
    </div>
  );
}
