import { useState } from "react";
import { GB_REGIONS } from "../api/utilityPrices";

export function RegionModal({
  initialValue,
  onSave,
  onClose,
}: {
  initialValue: string;
  onSave: (slug: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(initialValue || GB_REGIONS[0].slug);

  function save() {
    onSave(draft);
    onClose();
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>Electricity price cap region</h3>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <div className="field">
          <label htmlFor="region-select">GB price-cap region</label>
          <select id="region-select" value={draft} onChange={(e) => setDraft(e.target.value)}>
            {GB_REGIONS.map((r) => (
              <option key={r.slug} value={r.slug}>
                {r.label}
              </option>
            ))}
          </select>
          <span className="hint">
            Used to fetch the current Ofgem price cap unit rate (Direct Debit, single rate) from the
            UtilityPrices.co.uk API for the "Minimise cost" objective.
          </span>
        </div>

        <div className="btn-row" style={{ justifyContent: "flex-end" }}>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save}>
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
