import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Briefcase,
  ChevronDown,
  Lock,
  Pencil,
  Plus,
  Scale,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
} from 'lucide-react';
import { useLegalStore } from '../../legalStore';
import { tLegal, useUiLang } from '../../lib/i18n';
import {
  formatJurisdictionLabel,
  type JurisdictionSummary,
  type Matter,
  type WorkspaceMode,
} from '../../lib/legalApi';
import { EditMatterModal } from './EditMatterModal';

export interface MatterBannerProps {
  matters: Matter[];
  activeMatterId: string | null;
  workspaceMode: WorkspaceMode;
  jurisdictions?: JurisdictionSummary[];
  activeBotProvider?: string | null;
  activeBotModel?: string | null;
  onSelectMatter: (matterId: string | null) => void;
  onCreateMatter: () => void;
  onSwitchMode: (mode: WorkspaceMode) => void;
  onOpenSrlNotice?: () => void;
}

function parseSmallLocalModelB(modelId: string | null | undefined): number | null {
  if (!modelId) return null;
  const m = modelId.match(/(?:^|[:/_-\s])(\d+(?:\.\d+)?)\s*b(?=$|[:/_-\s])/i);
  if (!m) return null;
  const b = Number(m[1]);
  return Number.isFinite(b) && b > 0 ? b : null;
}

export function MatterBanner({
  matters,
  activeMatterId,
  workspaceMode,
  jurisdictions,
  activeBotProvider,
  activeBotModel,
  onSelectMatter,
  onCreateMatter,
  onSwitchMode,
  onOpenSrlNotice,
}: MatterBannerProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const lang = useUiLang((s) => s.lang);
  const toggleLang = useUiLang((s) => s.toggleLang);
  const menuRef = useRef<HTMLDivElement>(null);

  const activeMatter = useMemo(
    () => matters.find((m) => m.id === activeMatterId) ?? null,
    [matters, activeMatterId],
  );

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const privacyBadge = useMemo(() => {
    if (!activeMatter) return null;
    if (activeMatter.privacyTier === 'strict_local') {
      return {
        label: 'Strict Local',
        cls: 'wb-pill wb-pill--ok',
        icon: <Lock size={11} />,
        title: 'Strict Local tier: loopback local models only; cloud APIs, web grounding, and spooling blocked',
      };
    }
    if (activeMatter.privacyTier === 'zero_retention_cloud') {
      return {
        label: 'ZDR Cloud',
        cls: 'wb-pill wb-pill--warn',
        icon: <ShieldCheck size={11} />,
        title: 'Zero-Data-Retention cloud API tier: ZDR-verified provider required; prompt caching disabled unless DPA-verified',
      };
    }
    return {
      label: 'Standard Cloud',
      cls: 'wb-pill wb-pill--danger',
      icon: <AlertTriangle size={11} />,
      title: 'Standard cloud tier — avoid for confidential client matters',
    };
  }, [activeMatter]);

  const smallLocalModelParams = useMemo(() => {
    if (activeMatter?.privacyTier !== 'strict_local') return null;
    if (activeBotProvider && activeBotProvider !== 'custom' && activeBotProvider !== 'ollama') return null;
    const b = parseSmallLocalModelB(activeBotModel);
    return b !== null && b < 14 ? b : null;
  }, [activeMatter?.privacyTier, activeBotProvider, activeBotModel]);

  return (
    <div className="shrink-0 z-10">
      {/* Compact Legal Matter & Mode Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--wb-border)] bg-[var(--wb-surface)] text-xs">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          {/* Active Matter Selector Pill */}
          <div ref={menuRef} className="relative min-w-0">
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              className="inline-flex items-center gap-1.5 max-w-full rounded-full border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2.5 py-1 text-xs text-[var(--wb-ink)] hover:bg-[var(--wb-panel-muted)] transition-colors"
            >
              <Scale size={12} className="shrink-0 text-[var(--wb-ink-muted)]" />
              {activeMatter ? (
                <span className="truncate max-w-[320px] sm:max-w-[420px]">
                  <strong className="font-semibold">{activeMatter.title}</strong>
                  <span className="text-[var(--wb-ink-subtle)]">
                    {' · '}
                    {formatJurisdictionLabel(activeMatter.jurisdiction, jurisdictions)}
                    {activeMatter.courtFileNumber ? ` · ${activeMatter.courtFileNumber}` : ''}
                  </span>
                </span>
              ) : (
                <span className="text-[var(--wb-ink-muted)]">No active matter selected</span>
              )}
              <ChevronDown size={12} className="shrink-0 opacity-65" />
            </button>

            {menuOpen && (
              <div className="menu is-below is-left w-72 max-w-[85vw]" role="menu">
                <div className="menu__header">Active Legal Matter (Ethical Wall)</div>
                {matters.length === 0 ? (
                  <div className="px-2.5 py-2 text-xs text-[var(--wb-ink-subtle)]">
                    No matters yet. Create one to isolate evidence, citations, and filings.
                  </div>
                ) : (
                  matters.map((m) => {
                    const selected = m.id === activeMatterId;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="menuitem"
                        className={`menu__item h-auto py-1.5 ${selected ? 'bg-[var(--wb-panel-muted)] font-semibold' : ''}`}
                        onClick={() => {
                          onSelectMatter(m.id);
                          setMenuOpen(false);
                        }}
                      >
                        <div className="min-w-0 text-left">
                          <div className="truncate text-[var(--wb-ink)]">{m.title}</div>
                          <div className="truncate text-[11px] font-normal text-[var(--wb-ink-subtle)]">
                            {formatJurisdictionLabel(m.jurisdiction, jurisdictions)}
                            {m.courtFileNumber ? ` · ${m.courtFileNumber}` : ''}
                            {m.matterNumber ? ` · #${m.matterNumber}` : ''}
                          </div>
                        </div>
                        <span className="menu__hint shrink-0">
                          {m.privacyTier === 'strict_local' ? 'Local' : 'ZDR'}
                        </span>
                      </button>
                    );
                  })
                )}
                {activeMatter && (
                  <button
                    type="button"
                    role="menuitem"
                    className="menu__item text-[var(--wb-ink-subtle)]"
                    onClick={() => {
                      onSelectMatter(null);
                      setMenuOpen(false);
                    }}
                  >
                    <span>Clear active matter</span>
                  </button>
                )}
                <div className="border-t border-[var(--wb-border)] mt-1 pt-1">
                  <button
                    type="button"
                    role="menuitem"
                    className="menu__item font-medium text-[var(--wb-ink)]"
                    onClick={() => {
                      setMenuOpen(false);
                      onCreateMatter();
                    }}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Plus size={13} />
                      <span>New Legal Matter…</span>
                    </span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Privacy Tier & Status Badges */}
          {activeMatter && (
            <button
              type="button"
              className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink-muted)]"
              onClick={() => setEditOpen(true)}
              data-testid="edit-matter-btn"
              title="Edit matter title, court file number, parties, or legal hold"
            >
              <Pencil size={10} />
              <span>Edit</span>
            </button>
          )}
          {privacyBadge && (
            <span className={privacyBadge.cls} title={privacyBadge.title}>
              {privacyBadge.icon}
              <span>{privacyBadge.label}</span>
            </span>
          )}
          {activeMatter?.legalHold && (
            <span className="wb-pill wb-pill--warn" title="Automated retention purging is suspended under legal hold">
              Legal Hold
            </span>
          )}
          {activeMatter?.conflictStatus === 'conflict_detected' && (
            <span className="wb-pill wb-pill--danger" title="Potential party conflict flagged">
              Conflict Flagged
            </span>
          )}
        </div>

        {/* Mode Switcher: Lawyer Mode vs Self-Rep Mode + EN/FR Toggle */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={toggleLang}
            className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[10.5px] font-mono text-[var(--wb-ink-muted)]"
            data-testid="ui-lang-toggle-btn"
            title="Switch interface language between English and Français (Quebec / Federal bilingual)"
          >
            {lang === 'fr' ? 'FR' : 'EN'}
          </button>
          <div className="cfg-seg" role="radiogroup" aria-label="Legal workspace mode">
            <button
              type="button"
              role="radio"
              aria-checked={workspaceMode === 'lawyer'}
              className={workspaceMode === 'lawyer' ? 'is-active' : ''}
              onClick={() => onSwitchMode('lawyer')}
            >
              <span className="inline-flex items-center gap-1 text-xs">
                <Briefcase size={11} />
                <span>{tLegal(lang, 'lawyerMode')}</span>
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={workspaceMode === 'srl'}
              className={workspaceMode === 'srl' ? 'is-active' : ''}
              onClick={() => onSwitchMode('srl')}
            >
              <span className="inline-flex items-center gap-1 text-xs">
                <UserCheck size={11} />
                <span>{tLegal(lang, 'srlMode')}</span>
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* Small Local Model (<14B) Legal Safety Guardrail Banner */}
      {smallLocalModelParams !== null && activeBotModel && (
        <div
          role="status"
          data-testid="small-local-model-warning"
          className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--wb-warn-ink)]/20 bg-[var(--wb-warn-bg)]/80 text-[var(--wb-warn-ink)] text-[11px] leading-snug"
        >
          <div className="flex items-start sm:items-center gap-1.5 min-w-0">
            <AlertTriangle size={13} className="shrink-0 mt-0.5 sm:mt-0" />
            <span>
              <strong>Small local model active</strong> (<code>{activeBotModel}</code> · ~
              {smallLocalModelParams}B) on a <code>strict_local</code> matter. Server-side
              Citation, Redaction &amp; Attestation gates stay enforced, but models under 14B score
              lower on adversarial legal traps — prefer a <strong>14B+</strong> local model (e.g.{' '}
              <code>qwen2.5:14b</code>) or <strong>Venice Private ZDR</strong> for high-stakes
              filings.
            </span>
          </div>
        </div>
      )}

      {/* Persistent Non-Dismissible SRL Non-Legal-Advice & Non-Privilege Banner */}
      {workspaceMode === 'srl' && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--wb-warn-ink)]/25 bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] text-[11.5px] leading-snug"
        >
          <div className="flex items-start sm:items-center gap-1.5 min-w-0">
            <ShieldAlert size={14} className="shrink-0 mt-0.5 sm:mt-0" />
            <span>
              <strong>Self-Rep Mode — Legal Information Only (Not Legal Advice):</strong> AI chats
              and drafts carry <strong>zero solicitor-client privilege</strong> and may be
              discoverable (<em>Heppner</em>). Independently verify all citations, quotes (Rule
              4.06.1), and limitation deadlines, and swear affidavits before an authorized
              commissioner/notary.
            </span>
          </div>
          {onOpenSrlNotice && (
            <button
              type="button"
              onClick={onOpenSrlNotice}
              className="shrink-0 underline font-medium hover:opacity-80"
            >
              Full notice &amp; Legal Aid
            </button>
          )}
        </div>
      )}
      {editOpen && activeMatter && (
        <EditMatterModal
          matter={activeMatter}
          onClose={() => setEditOpen(false)}
          onUpdated={() => {
            void useLegalStore.getState().loadLegalContext();
          }}
          onDeleted={(deletedId) => {
            if (activeMatterId === deletedId) onSelectMatter(null);
            void useLegalStore.getState().loadLegalContext();
          }}
        />
      )}
    </div>
  );
}
