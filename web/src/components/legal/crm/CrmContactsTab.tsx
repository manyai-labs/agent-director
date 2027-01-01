import { useState } from 'react';
import { Building2, UserPlus } from 'lucide-react';
import {
  legalApi,
  type CrmContact,
  type CrmContactRole,
  type CrmOrganization,
  type CrmOrgType,
} from '../../../lib/legalApi';

export interface CrmContactsTabProps {
  contacts: CrmContact[];
  organizations: CrmOrganization[];
  onChanged: () => Promise<void>;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
}

export function CrmContactsTab({
  contacts,
  organizations,
  onChanged,
  onNotice,
  onError,
}: CrmContactsTabProps) {
  const [orgName, setOrgName] = useState('');
  const [orgType, setOrgType] = useState<CrmOrgType>('corporate_client');
  const [parentOrgId, setParentOrgId] = useState('');
  const [incNumber, setIncNumber] = useState('');

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [occupation, setOccupation] = useState('');
  const [contactRole, setContactRole] = useState<CrmContactRole>('prospect');
  const [preferredLanguage, setPreferredLanguage] = useState<'en' | 'fr'>('en');
  const [organizationId, setOrganizationId] = useState('');
  const [qcLaw25Consent, setQcLaw25Consent] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const createOrg = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!orgName.trim() || busy) return;
    setBusy('org');
    onError(null);
    onNotice(null);
    try {
      await legalApi.createCrmOrganization({
        name: orgName.trim(),
        orgType,
        parentOrgId: parentOrgId || null,
        incorporationNumber: incNumber.trim() || undefined,
      });
      setOrgName('');
      setParentOrgId('');
      setIncNumber('');
      onNotice('Corporate organization saved and indexed for 3-hop affiliate conflict screening.');
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Could not create organization.');
    } finally {
      setBusy(null);
    }
  };

  const createContact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fullName.trim() || busy) return;
    setBusy('contact');
    onError(null);
    onNotice(null);
    try {
      await legalApi.upsertCrmContact({
        fullName: fullName.trim(),
        email: email.trim() || undefined,
        phone: phone.trim() || undefined,
        address: address.trim() || undefined,
        occupation: occupation.trim() || undefined,
        contactRole,
        preferredLanguage,
        organizationId: organizationId || null,
        qcLaw25Consent,
      });
      setFullName('');
      setEmail('');
      setPhone('');
      setAddress('');
      setOccupation('');
      setQcLaw25Consent(false);
      onNotice('Contact saved as VERIFIED (protected from silent AI agent overwrites).');
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Could not save contact.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="cfg-card p-4 space-y-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--wb-ink)]">
            <Building2 size={14} />
            <span>Add Corporate Organization / Affiliate</span>
          </div>
          <form onSubmit={createOrg} className="space-y-2" data-testid="crm-create-org-form">
            <input
              className="text-input w-full"
              placeholder="Corporate name (e.g. Borealis Holdings Inc.)"
              aria-label="Organization name"
              value={orgName}
              onChange={(e) => setOrgName(e.target.value)}
              required
            />
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <select
                className="text-input"
                aria-label="Organization type"
                value={orgType}
                onChange={(e) => setOrgType(e.target.value as CrmOrgType)}
              >
                <option value="corporate_client">Corporate Client</option>
                <option value="opposing_corp">Opposing Corporation</option>
                <option value="law_firm">Law Firm</option>
                <option value="referral_partner">Referral Partner</option>
                <option value="government">Government / Crown</option>
              </select>
              <select
                className="text-input"
                aria-label="Parent corporation"
                value={parentOrgId}
                onChange={(e) => setParentOrgId(e.target.value)}
              >
                <option value="">Parent Corp (optional)</option>
                {organizations.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-2">
              <input
                className="text-input flex-1 min-w-0"
                placeholder="Incorporation # (By-Law 7.1)"
                aria-label="Incorporation number"
                value={incNumber}
                onChange={(e) => setIncNumber(e.target.value)}
              />
              <button
                type="submit"
                className="cfg-btn cfg-btn--primary shrink-0"
                disabled={busy !== null || !orgName.trim()}
              >
                {busy === 'org' ? 'Saving…' : 'Add Org'}
              </button>
            </div>
          </form>
        </section>

        <section className="cfg-card p-4 space-y-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--wb-ink)]">
            <UserPlus size={14} />
            <span>Add Client / Opposing Counsel / Referral Contact</span>
          </div>
          <form onSubmit={createContact} className="space-y-2" data-testid="crm-create-contact-form">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                className="text-input"
                placeholder="Full legal name"
                aria-label="Contact full name"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                required
              />
              <input
                type="email"
                className="text-input"
                placeholder="Email"
                aria-label="Contact email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <input
                className="text-input"
                placeholder="Phone"
                aria-label="Contact phone"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
              />
              <input
                className="text-input"
                placeholder="Occupation (By-Law 7.1)"
                aria-label="Contact occupation"
                value={occupation}
                onChange={(e) => setOccupation(e.target.value)}
              />
              <input
                className="text-input sm:col-span-2"
                placeholder="Home / Business Address (By-Law 7.1)"
                aria-label="Contact address"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
              />
              <select
                className="text-input"
                aria-label="Contact role"
                value={contactRole}
                onChange={(e) => setContactRole(e.target.value as CrmContactRole)}
              >
                <option value="prospect">Prospect</option>
                <option value="client">Client</option>
                <option value="opposing_counsel">Opposing Counsel</option>
                <option value="opposing_party">Opposing Party</option>
                <option value="referral">Referral Partner</option>
                <option value="witness">Witness</option>
              </select>
              <select
                className="text-input"
                aria-label="Preferred language"
                value={preferredLanguage}
                onChange={(e) => setPreferredLanguage(e.target.value as 'en' | 'fr')}
              >
                <option value="en">English (EN)</option>
                <option value="fr">Français (FR — QC)</option>
              </select>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <select
                className="text-input flex-1 min-w-[160px]"
                aria-label="Contact organization"
                value={organizationId}
                onChange={(e) => setOrganizationId(e.target.value)}
              >
                <option value="">Organization (optional)</option>
                {organizations.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
              <label className="inline-flex items-center gap-1.5 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={qcLaw25Consent}
                  onChange={(e) => setQcLaw25Consent(e.target.checked)}
                />
                <span>QC Law 25 consent</span>
              </label>
              <button
                type="submit"
                className="cfg-btn cfg-btn--primary"
                disabled={busy !== null || !fullName.trim()}
              >
                {busy === 'contact' ? 'Saving…' : 'Save Contact'}
              </button>
            </div>
          </form>
        </section>
      </div>

      <section className="cfg-card divide-y divide-[var(--wb-border)]">
        <div className="px-3.5 py-2 text-xs font-semibold text-[var(--wb-ink)]">
          Directory ({contacts.length} contacts · {organizations.length} organizations)
        </div>
        {contacts.length === 0 ? (
          <div className="p-4 text-xs text-[var(--wb-ink-subtle)]">No contacts recorded yet.</div>
        ) : (
          contacts.map((c) => (
            <div key={c.id} className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-[var(--wb-ink)]">{c.fullName}</span>
                  <span className="wb-pill text-[10px]">{c.contactRole}</span>
                  <span className={`wb-pill text-[10px] ${c.evidenceBand === 'verified' ? 'wb-pill--ok' : 'wb-pill--warn'}`}>
                    {c.evidenceBand.toUpperCase()}
                  </span>
                  <span className="wb-pill text-[10px] font-mono">{c.preferredLanguage.toUpperCase()}</span>
                </div>
                <div className="text-[11px] text-[var(--wb-ink-subtle)] break-words">
                  {[c.email, c.phone, c.occupation, c.address].filter(Boolean).join(' · ') || 'No contact details yet'}
                </div>
              </div>
              {c.qcLaw25ConsentAt && <span className="wb-pill wb-pill--ok text-[10px]">Law 25 Consent</span>}
            </div>
          ))
        )}
      </section>
    </div>
  );
}
