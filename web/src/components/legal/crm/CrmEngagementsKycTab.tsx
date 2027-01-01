import { useState } from 'react';
import { Download, Lock, ShieldCheck, Upload } from 'lucide-react';
import {
  legalApi,
  type CrmContact,
  type CrmEngagementKyc,
  type CrmLead,
  type FeeModel,
  type KycMethod,
  type LetterType,
  type Matter,
  type RetainerStructure,
} from '../../../lib/legalApi';

export interface CrmEngagementsKycTabProps {
  engagements: CrmEngagementKyc[];
  leads: CrmLead[];
  contacts: CrmContact[];
  matters: Matter[];
  onChanged: () => Promise<void>;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
}

export function CrmEngagementsKycTab({
  engagements,
  leads,
  contacts,
  matters,
  onChanged,
  onNotice,
  onError,
}: CrmEngagementsKycTabProps) {
  const [letterType, setLetterType] = useState<LetterType>('engagement');
  const [retainerStructure, setRetainerStructure] = useState<RetainerStructure>('sole');
  const [feeModel, setFeeModel] = useState<FeeModel>('hourly');
  const [hourlyRateCad, setHourlyRateCad] = useState('350');
  const [retainerTargetCad, setRetainerTargetCad] = useState('2500');
  const [evergreenFloorCad, setEvergreenFloorCad] = useState('500');
  const [leadId, setLeadId] = useState('');
  const [matterId, setMatterId] = useState('');
  const [contactId, setContactId] = useState('');
  const [scopeSummary, setScopeSummary] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const createLetter = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy('create');
    onError(null);
    onNotice(null);
    try {
      await legalApi.createCrmEngagement({
        letterType,
        retainerStructure,
        feeModel,
        hourlyRateCad: Number(hourlyRateCad) || 350,
        retainerTargetCad: Number(retainerTargetCad) || 2500,
        evergreenFloorCad: Number(evergreenFloorCad) || 500,
        leadId: leadId || null,
        matterId: matterId || null,
        contactId: contactId || null,
        scopeSummary: scopeSummary.trim() || undefined,
      });
      setScopeSummary('');
      onNotice('Legal letter created. Download bilingual .docx or WinAnsi .pdf below, and record By-Law 7.1 KYC.');
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Could not create engagement letter.');
    } finally {
      setBusy(null);
    }
  };

  const verifyKyc = async (eng: CrmEngagementKyc, method: KycMethod) => {
    setBusy(`kyc:${eng.id}`);
    onError(null);
    onNotice(null);
    try {
      await legalApi.updateCrmEngagement(eng.id, {
        status: eng.status === 'draft' ? 'signed' : eng.status,
        kycIdentificationComplete: true,
        kycMethod: method,
        markKycVerified: method !== 'exempt_legal_fees' && method !== 'not_started',
        sourceOfFundsNote:
          eng.sourceOfFundsNote ||
          (method === 'exempt_legal_fees'
            ? 'Exempt legal fees / disbursements retainer (LSO By-Law 7.1 s. 22(3)(b))'
            : 'Client operating account verified by counsel'),
      });
      onNotice('LSO By-Law 7.1 KYC & 6-year retention metadata updated.');
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Could not update KYC.');
    } finally {
      setBusy(null);
    }
  };

  const uploadIdScan = async (engId: string, file: File | null) => {
    if (!file) return;
    setBusy(`upload:${engId}`);
    onError(null);
    onNotice(null);
    try {
      await legalApi.uploadCrmKycArtifact(engId, file);
      onNotice(`Encrypted "${file.name}" via AuthVault AES-256-GCM inside SQLite (zero plaintext ID on disk).`);
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Encrypted KYC upload failed.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <section className="cfg-card p-4 space-y-3">
        <div className="text-xs font-semibold text-[var(--wb-ink)]">
          Generate Canadian Legal Letter (.docx &amp; .pdf) &amp; By-Law 7.1 KYC Record
        </div>
        <form onSubmit={createLetter} className="grid grid-cols-1 gap-2 sm:grid-cols-3" data-testid="crm-create-engagement-form">
          <select
            className="text-input"
            aria-label="Letter type"
            value={letterType}
            onChange={(e) => setLetterType(e.target.value as LetterType)}
          >
            <option value="engagement">Engagement / Retainer Letter</option>
            <option value="limited_scope">Limited-Scope (Unbundled) Retainer</option>
            <option value="non_engagement">Non-Engagement ("Not Your Lawyer")</option>
            <option value="closing_disengagement">Closing / Disengagement Letter</option>
          </select>
          <select
            className="text-input"
            aria-label="Retainer structure"
            value={retainerStructure}
            onChange={(e) => setRetainerStructure(e.target.value as RetainerStructure)}
          >
            <option value="sole">Sole Client Retainer</option>
            <option value="joint_retainer">Joint Retainer (FLSC r. 3.4-5)</option>
            <option value="limited_scope_unbundled">Limited-Scope (FLSC r. 3.2-1A)</option>
          </select>
          <select
            className="text-input"
            aria-label="Fee model"
            value={feeModel}
            onChange={(e) => setFeeModel(e.target.value as FeeModel)}
          >
            <option value="hourly">Hourly + Trust Retainer</option>
            <option value="flat_fee">Flat Fee</option>
            <option value="contingency">Contingency</option>
            <option value="legal_aid">Legal Aid Certificate</option>
          </select>
          <select
            className="text-input"
            aria-label="Linked contact"
            value={contactId}
            onChange={(e) => setContactId(e.target.value)}
          >
            <option value="">Contact (determines EN / FR)</option>
            {contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.fullName} ({c.preferredLanguage.toUpperCase()})
              </option>
            ))}
          </select>
          <select
            className="text-input"
            aria-label="Linked lead"
            value={leadId}
            onChange={(e) => setLeadId(e.target.value)}
          >
            <option value="">Link Lead (optional)</option>
            {leads.map((l) => (
              <option key={l.id} value={l.id}>
                {l.title}
              </option>
            ))}
          </select>
          <select
            className="text-input"
            aria-label="Linked matter"
            value={matterId}
            onChange={(e) => setMatterId(e.target.value)}
          >
            <option value="">Link Matter (optional)</option>
            {matters.map((m) => (
              <option key={m.id} value={m.id}>
                {m.title}
              </option>
            ))}
          </select>
          <input
            type="number"
            className="text-input font-mono"
            placeholder="Hourly CAD"
            aria-label="Hourly rate CAD"
            value={hourlyRateCad}
            onChange={(e) => setHourlyRateCad(e.target.value)}
          />
          <input
            type="number"
            className="text-input font-mono"
            placeholder="Retainer CAD"
            aria-label="Retainer target CAD"
            value={retainerTargetCad}
            onChange={(e) => setRetainerTargetCad(e.target.value)}
          />
          <input
            type="number"
            className="text-input font-mono"
            placeholder="Evergreen floor CAD"
            aria-label="Evergreen floor CAD"
            value={evergreenFloorCad}
            onChange={(e) => setEvergreenFloorCad(e.target.value)}
          />
          <input
            className="text-input sm:col-span-2"
            placeholder="Scope of representation / exclusions…"
            aria-label="Scope summary"
            value={scopeSummary}
            onChange={(e) => setScopeSummary(e.target.value)}
          />
          <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy !== null}>
            {busy === 'create' ? 'Generating…' : 'Create Letter & KYC'}
          </button>
        </form>
      </section>

      <section className="space-y-2.5">
        {engagements.length === 0 ? (
          <div className="cfg-card p-6 text-center text-xs text-[var(--wb-ink-subtle)]">
            No engagement letters or KYC records yet.
          </div>
        ) : (
          engagements.map((eng) => (
            <div key={eng.id} className="cfg-card p-3.5 space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-[var(--wb-ink)]">{eng.letterType.replace(/_/g, ' ')}</span>
                  <span className="wb-pill text-[11px]">{eng.retainerStructure}</span>
                  <span className={`wb-pill text-[11px] ${eng.status === 'signed' ? 'wb-pill--ok' : 'wb-pill--warn'}`}>
                    {eng.status}
                  </span>
                  <span className={`wb-pill text-[11px] ${eng.kycVerifiedAt ? 'wb-pill--ok' : 'wb-pill--warn'}`}>
                    KYC: {eng.kycVerifiedAt ? `Verified (${eng.kycMethod})` : eng.kycMethod}
                  </span>
                  {eng.retentionUntilIso && (
                    <span className="wb-pill text-[11px] font-mono">Retain until {eng.retentionUntilIso}</span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <a
                    href={legalApi.engagementLetterUrl(eng.id, 'pdf')}
                    download
                    className="cfg-btn cfg-btn--secondary text-xs no-underline"
                  >
                    <Download size={12} />
                    <span>PDF</span>
                  </a>
                  <a
                    href={legalApi.engagementLetterUrl(eng.id, 'docx')}
                    download
                    className="cfg-btn cfg-btn--secondary text-xs no-underline"
                  >
                    <Download size={12} />
                    <span>DOCX</span>
                  </a>
                </div>
              </div>

              {eng.scopeSummary && (
                <div className="text-[11px] text-[var(--wb-ink-muted)] break-words">{eng.scopeSummary}</div>
              )}

              <div className="flex flex-wrap items-center gap-2 border-t border-[var(--wb-border)] pt-2">
                <button
                  type="button"
                  className="cfg-btn cfg-btn--secondary text-xs"
                  disabled={busy !== null}
                  onClick={() => verifyKyc(eng, 'govt_photo_id')}
                >
                  <ShieldCheck size={12} />
                  <span>Mark Signed + Photo ID Verified</span>
                </button>
                <button
                  type="button"
                  className="cfg-btn cfg-btn--secondary text-xs"
                  disabled={busy !== null}
                  onClick={() => verifyKyc(eng, 'exempt_legal_fees')}
                >
                  <span>Legal-Fee Exempt (s. 22(3)(b))</span>
                </button>
                <label className="cfg-btn cfg-btn--secondary text-xs cursor-pointer inline-flex items-center gap-1">
                  <Upload size={12} />
                  <span>{eng.hasEncryptedKycArtifact ? 'Replace Encrypted ID' : 'Upload Encrypted ID Scan'}</span>
                  <input
                    type="file"
                    className="hidden"
                    data-testid="crm-upload-kyc-input"
                    onChange={(e) => uploadIdScan(eng.id, e.target.files?.[0] ?? null)}
                  />
                </label>
                {eng.hasEncryptedKycArtifact && (
                  <a
                    href={legalApi.kycArtifactUrl(eng.id)}
                    download
                    className="wb-pill wb-pill--ok text-[11px] inline-flex items-center gap-1 no-underline"
                  >
                    <Lock size={10} />
                    <span>Vault-Encrypted: {eng.kycArtifactFilename}</span>
                  </a>
                )}
              </div>
            </div>
          ))
        )}
      </section>
    </div>
  );
}
