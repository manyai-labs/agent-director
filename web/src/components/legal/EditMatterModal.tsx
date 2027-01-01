import { useEffect, useState } from 'react';
import { Pencil, Plus, ShieldAlert, Trash2, Users, X } from 'lucide-react';
import {
  DEFAULT_JURISDICTIONS,
  legalApi,
  type Matter,
  type MatterParty,
} from '../../lib/legalApi';
import { Modal } from '../modals/Modal';

export interface EditMatterModalProps {
  matter: Matter;
  onClose: () => void;
  onUpdated: (matter: Matter) => void;
  onDeleted: (matterId: string) => void;
}

const PARTY_ROLES = [
  'client',
  'plaintiff',
  'defendant',
  'applicant',
  'respondent',
  'opposing_party',
  'opposing_counsel',
  'witness',
  'third_party',
];

export function EditMatterModal({
  matter,
  onClose,
  onUpdated,
  onDeleted,
}: EditMatterModalProps) {
  const [title, setTitle] = useState(matter.title);
  const [jurisdiction, setJurisdiction] = useState(matter.jurisdiction);
  const [courtName, setCourtName] = useState(matter.courtName || '');
  const [courtFileNumber, setCourtFileNumber] = useState(matter.courtFileNumber || '');
  const [practiceArea, setPracticeArea] = useState(matter.practiceArea || '');
  const [legalHold, setLegalHold] = useState(Boolean(matter.legalHold));
  const [parties, setParties] = useState<MatterParty[]>([]);
  const [partyName, setPartyName] = useState('');
  const [partyRole, setPartyRole] = useState('opposing_party');
  const [partyIsMinor, setPartyIsMinor] = useState(false);
  const [partyRedact, setPartyRedact] = useState(false);
  const [saving, setSaving] = useState(false);
  const [addingParty, setAddingParty] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    legalApi
      .listParties(matter.id)
      .then((res) => {
        if (alive) setParties(res.parties ?? []);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [matter.id]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await legalApi.updateMatter(matter.id, {
        title: title.trim(),
        jurisdiction,
        courtName: courtName.trim(),
        courtFileNumber: courtFileNumber.trim(),
        practiceArea: practiceArea.trim(),
        legalHold,
      });
      onUpdated(res.matter);
      onClose();
    } catch (err) {
      setError((err as Error).message || 'Could not update matter.');
    } finally {
      setSaving(false);
    }
  };

  const handleAddParty = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!partyName.trim() || addingParty) return;
    setAddingParty(true);
    setError(null);
    try {
      const res = await legalApi.addParty(matter.id, {
        fullName: partyName.trim(),
        role: partyRole,
        isMinor: partyIsMinor,
        redactInFilings: partyRedact || partyIsMinor,
      });
      setParties((prev) => [...prev, res.party]);
      setPartyName('');
      setPartyIsMinor(false);
      setPartyRedact(false);
    } catch (err) {
      setError((err as Error).message || 'Could not add party.');
    } finally {
      setAddingParty(false);
    }
  };

  const handleDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    setError(null);
    try {
      await legalApi.deleteMatter(matter.id);
      onDeleted(matter.id);
      onClose();
    } catch (err) {
      setError((err as Error).message || 'Could not delete matter (check Legal Hold).');
      setDeleting(false);
    }
  };

  return (
    <Modal onClose={onClose} label="Edit Legal Matter & Parties" className="w-[560px] max-w-full">
      <div className="modal__header">
        <div className="flex items-center gap-2">
          <Pencil size={14} />
          <span className="modal__title">Edit Matter &amp; Parties</span>
        </div>
        <button type="button" className="modal__close" onClick={onClose} aria-label="Close">
          <X size={14} />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 text-xs" data-testid="edit-matter-modal">
        <form id="edit-matter-form" onSubmit={handleSave} className="space-y-3">
          <div className="cfg-field">
            <label className="cfg-field__label" htmlFor="em-title">Matter Title *</label>
            <input
              id="em-title"
              className="text-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="em-jur">Jurisdiction Rulepack</label>
              <select
                id="em-jur"
                className="text-input"
                value={jurisdiction}
                onChange={(e) => setJurisdiction(e.target.value)}
              >
                {DEFAULT_JURISDICTIONS.map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.shortName} — {j.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="em-file">Court File Number</label>
              <input
                id="em-file"
                className="text-input font-mono"
                value={courtFileNumber}
                onChange={(e) => setCourtFileNumber(e.target.value)}
                placeholder="e.g., CV-26-00123456-0000"
              />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="em-court">Court / Tribunal Name</label>
              <input
                id="em-court"
                className="text-input"
                value={courtName}
                onChange={(e) => setCourtName(e.target.value)}
              />
            </div>
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="em-area">Practice Area</label>
              <input
                id="em-area"
                className="text-input"
                value={practiceArea}
                onChange={(e) => setPracticeArea(e.target.value)}
              />
            </div>
          </div>
          <label className="inline-flex items-center gap-2 cursor-pointer text-[var(--wb-ink)]">
            <input
              type="checkbox"
              checked={legalHold}
              onChange={(e) => setLegalHold(e.target.checked)}
            />
            <span>Legal Hold active (blocks deletion &amp; retention purging)</span>
          </label>
        </form>

        <div className="border-t border-[var(--wb-border)] pt-3 space-y-2">
          <div className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
            <Users size={13} />
            <span>Parties ({parties.length})</span>
          </div>
          {parties.length > 0 && (
            <div className="panel-card divide-y divide-[var(--wb-border)] max-h-36 overflow-y-auto">
              {parties.map((p) => (
                <div key={p.id} className="px-2.5 py-1.5 flex items-center justify-between gap-2">
                  <span className="font-medium text-[var(--wb-ink)] truncate">{p.fullName}</span>
                  <div className="flex items-center gap-1 shrink-0">
                    <span className="wb-pill">{p.role}</span>
                    {p.isMinor && <span className="wb-pill wb-pill--warn">Minor (Redact)</span>}
                    {!p.isMinor && p.redactInFilings && <span className="wb-pill wb-pill--warn">Redact</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
          <form onSubmit={handleAddParty} className="panel-card p-2.5 space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                className="text-input sm:col-span-2"
                placeholder="Add party full legal name…"
                value={partyName}
                onChange={(e) => setPartyName(e.target.value)}
              />
              <select
                className="text-input"
                value={partyRole}
                onChange={(e) => setPartyRole(e.target.value)}
              >
                {PARTY_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {r.replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-3 text-[11px]">
                <label className="inline-flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={partyIsMinor}
                    onChange={(e) => setPartyIsMinor(e.target.checked)}
                  />
                  <span>Minor (auto-initials)</span>
                </label>
                <label className="inline-flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={partyRedact}
                    onChange={(e) => setPartyRedact(e.target.checked)}
                  />
                  <span>Redact in filings</span>
                </label>
              </div>
              <button
                type="submit"
                className="btn btn--secondary btn--sm text-xs"
                disabled={addingParty || !partyName.trim()}
              >
                <Plus size={11} />
                <span>{addingParty ? 'Adding…' : 'Add Party'}</span>
              </button>
            </div>
          </form>
        </div>

        <div className="border-t border-[var(--wb-border)] pt-3">
          {!confirmDelete ? (
            <button
              type="button"
              className="link-btn link-btn--small text-[var(--wb-danger-ink)] inline-flex items-center gap-1"
              disabled={legalHold}
              title={legalHold ? 'Disable Legal Hold before deleting' : 'Permanently delete this matter'}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={12} />
              <span>{legalHold ? 'Delete disabled (Legal Hold active)' : 'Delete Matter…'}</span>
            </button>
          ) : (
            <div className="rounded-lg border border-[var(--wb-danger-ink)]/40 bg-[var(--wb-danger-bg)] p-2.5 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[var(--wb-danger-ink)]">
                <ShieldAlert size={13} />
                <span>Permanently delete "{matter.title}"?</span>
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  className="btn btn--secondary btn--sm text-[11px]"
                  onClick={() => setConfirmDelete(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn--danger btn--sm text-[11px]"
                  disabled={deleting}
                  onClick={() => void handleDelete()}
                >
                  {deleting ? 'Deleting…' : 'Confirm Delete'}
                </button>
              </div>
            </div>
          )}
        </div>

        {error && <div className="cfg-error text-xs">{error}</div>}
      </div>

      <div className="modal__footer">
        <button type="button" className="btn btn--secondary btn--sm" onClick={onClose}>
          Cancel
        </button>
        <button
          type="submit"
          form="edit-matter-form"
          className="btn btn--primary btn--sm"
          disabled={saving || !title.trim()}
        >
          {saving ? 'Saving…' : 'Save Changes'}
        </button>
      </div>
    </Modal>
  );
}
