import { useCallback, useEffect, useState } from 'react';
import { Briefcase, Clock, FileCheck2, Menu, RefreshCw, ShieldCheck, Users } from 'lucide-react';
import { useConfigUI } from '../../../configStore';
import { useLegalStore } from '../../../legalStore';
import {
  legalApi,
  type CrmContact,
  type CrmEngagementKyc,
  type CrmLead,
  type CrmOrganization,
  type CrmRecheckItem,
} from '../../../lib/legalApi';
import { useStore } from '../../../store';
import { CrmContactsTab } from './CrmContactsTab';
import { CrmEngagementsKycTab } from './CrmEngagementsKycTab';
import { CrmPipelineTab } from './CrmPipelineTab';
import { CrmRechecksTab } from './CrmRechecksTab';

type CrmTab = 'pipeline' | 'contacts' | 'engagements' | 'rechecks';

/**
 * Native Agent-Ready Legal CRM View (`#/crm`).
 * 100% SQLite local-first (strict_local safe):
 * - 2-Stage Conflict-First Intake Pipeline + Firm-Wide Blind Conflict Screening
 * - Contacts & Corporate Affiliate Trees (Verified vs Probable evidence bands)
 * - Bilingual Canadian Legal Letters (.docx/.pdf) + Vault-Encrypted LSO By-Law 7.1 KYC
 * - Offline Self-Scheduling Agent Recheck Queue (14d anti-ghosting, limitation & retainer sweeps)
 */
export function LegalCrmView() {
  const [tab, setTab] = useState<CrmTab>('pipeline');
  const [organizations, setOrganizations] = useState<CrmOrganization[]>([]);
  const [contacts, setContacts] = useState<CrmContact[]>([]);
  const [leads, setLeads] = useState<CrmLead[]>([]);
  const [engagements, setEngagements] = useState<CrmEngagementKyc[]>([]);
  const [rechecks, setRechecks] = useState<CrmRecheckItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const matters = useLegalStore((s) => s.matters);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [o, c, l, e, r] = await Promise.all([
        legalApi.listCrmOrganizations(),
        legalApi.listCrmContacts(),
        legalApi.listCrmLeads(),
        legalApi.listCrmEngagements(),
        legalApi.listCrmRechecks(),
      ]);
      setOrganizations(o.organizations);
      setContacts(c.contacts);
      setLeads(l.leads);
      setEngagements(e.engagements);
      setRechecks(r.rechecks);
      setError(null);
      useConfigUI.getState().bump('crm');
    } catch (err) {
      setError((err as Error).message || 'Failed to load Legal CRM data.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const uncheckedCount = leads.filter((l) => l.conflictStatus === 'unchecked' && l.stage !== 'declined').length;
  const dueRechecksCount = rechecks.filter((r) => r.status === 'pending' && r.runAfterMs <= Date.now()).length;

  return (
    <main className="main flex flex-col min-w-0 overflow-hidden" data-testid="legal-crm-view">
      <header className="shrink-0 border-b border-[var(--wb-border)] bg-[var(--wb-panel)] px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              className="mobile-menu-btn cfg-icon-btn"
              aria-label="Open sidebar"
              onClick={() => useStore.getState().set({ mobileSidebarOpen: true })}
            >
              <Menu size={16} />
            </button>
            <Briefcase size={18} className="shrink-0 text-[var(--wb-ink)]" />
            <div className="min-w-0">
              <h1 className="text-sm font-semibold text-[var(--wb-ink)] truncate">
                Clients, Intake &amp; Conflict CRM
              </h1>
              <p className="text-[11px] text-[var(--wb-ink-subtle)] truncate">
                2-Stage Conflict-First Intake · Vault-Encrypted LSO By-Law 7.1 KYC · Local-First SQLite
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {uncheckedCount > 0 && (
              <span className="wb-pill wb-pill--warn text-[11px]">
                {uncheckedCount} unchecked conflict{uncheckedCount === 1 ? '' : 's'}
              </span>
            )}
            {dueRechecksCount > 0 && (
              <span className="wb-pill wb-pill--warn text-[11px]">
                {dueRechecksCount} due recheck{dueRechecksCount === 1 ? '' : 's'}
              </span>
            )}
            <button
              type="button"
              className="cfg-btn cfg-btn--secondary text-xs"
              onClick={loadAll}
              disabled={loading}
            >
              <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        <nav className="mt-3 flex flex-wrap gap-1.5" aria-label="Legal CRM sections">
          <button
            type="button"
            data-testid="crm-tab-pipeline"
            className={`cfg-btn text-xs ${tab === 'pipeline' ? 'cfg-btn--primary' : 'cfg-btn--secondary'}`}
            onClick={() => setTab('pipeline')}
          >
            <ShieldCheck size={13} />
            <span>Intake Pipeline ({leads.length})</span>
          </button>
          <button
            type="button"
            data-testid="crm-tab-contacts"
            className={`cfg-btn text-xs ${tab === 'contacts' ? 'cfg-btn--primary' : 'cfg-btn--secondary'}`}
            onClick={() => setTab('contacts')}
          >
            <Users size={13} />
            <span>Contacts &amp; Orgs ({contacts.length})</span>
          </button>
          <button
            type="button"
            data-testid="crm-tab-engagements"
            className={`cfg-btn text-xs ${tab === 'engagements' ? 'cfg-btn--primary' : 'cfg-btn--secondary'}`}
            onClick={() => setTab('engagements')}
          >
            <FileCheck2 size={13} />
            <span>Engagements &amp; KYC ({engagements.length})</span>
          </button>
          <button
            type="button"
            data-testid="crm-tab-rechecks"
            className={`cfg-btn text-xs ${tab === 'rechecks' ? 'cfg-btn--primary' : 'cfg-btn--secondary'}`}
            onClick={() => setTab('rechecks')}
          >
            <Clock size={13} />
            <span>Agent Rechecks ({rechecks.filter((r) => r.status === 'pending').length})</span>
          </button>
        </nav>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-4 space-y-3">
        {error && (
          <div
            role="alert"
            className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
          >
            {error}
          </div>
        )}
        {notice && (
          <div
            role="status"
            className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-300"
          >
            {notice}
          </div>
        )}

        {tab === 'pipeline' && (
          <CrmPipelineTab
            leads={leads}
            contacts={contacts}
            organizations={organizations}
            onChanged={loadAll}
            onNotice={setNotice}
            onError={setError}
          />
        )}
        {tab === 'contacts' && (
          <CrmContactsTab
            contacts={contacts}
            organizations={organizations}
            onChanged={loadAll}
            onNotice={setNotice}
            onError={setError}
          />
        )}
        {tab === 'engagements' && (
          <CrmEngagementsKycTab
            engagements={engagements}
            leads={leads}
            contacts={contacts}
            matters={matters}
            onChanged={loadAll}
            onNotice={setNotice}
            onError={setError}
          />
        )}
        {tab === 'rechecks' && (
          <CrmRechecksTab
            rechecks={rechecks}
            leads={leads}
            matters={matters}
            onChanged={loadAll}
            onNotice={setNotice}
            onError={setError}
          />
        )}
      </div>
    </main>
  );
}
