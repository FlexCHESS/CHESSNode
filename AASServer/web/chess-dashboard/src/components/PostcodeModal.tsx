import { useState } from "react";

export function PostcodeModal({
  initialValue,
  onSave,
  onClose,
}: {
  initialValue: string;
  onSave: (postcode: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(initialValue);

  function save() {
    const area = draft.trim().toUpperCase();
    if (!area) return;
    onSave(area);
    onClose();
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>Carbon forecast postcode</h3>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <div className="field">
          <label htmlFor="postcode-area">Postcode area</label>
          <input
            id="postcode-area"
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && save()}
            placeholder="e.g. RG10, SW1A, EH1"
            maxLength={4}
            autoFocus
          />
          <span className="hint">
            First part of the postcode only (the "outward code", before the space) - used to fetch tomorrow's
            regional day-ahead carbon intensity forecast from the National Grid ESO Carbon Intensity API.
          </span>
        </div>

        <div className="btn-row" style={{ justifyContent: "flex-end" }}>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={!draft.trim()}>
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
