import { useCallback, useState } from 'react';
import { AlertTriangle, ExternalLink, Scale, ShieldAlert } from 'lucide-react';
import { legalApi, SRL_DISCLAIMER_VERSION, type UserLegalProfile } from '../../lib/legalApi';
import { Icon } from '../Icon';
import { Modal } from './Modal';

export interface SrlOnboardingModalProps {
  onAccepted: (profile: UserLegalProfile) => void;
  onCancel?: () => void;
  /** When true and no onCancel is provided, Escape/scrim cannot dismiss until acknowledged. */
  required?: boolean;
}

const REFERRAL_LINKS = [
  { label: 'Legal Aid Ontario', href: 'https://www.legalaid.on.ca' },
  { label: 'Pro Bono Ontario', href: 'https://www.probonoontario.org' },
  { label: 'Steps to Justice (CLEO)', href: 'https://stepstojustice.ca' },
  { label: 'Legal Aid BC', href: 'https://legalaid.bc.ca' },
  { label: 'Legal Aid Alberta', href: 'https://www.legalaid.ab.ca' },
  { label: 'Éducaloi (Québec)', href: 'https://educaloi.qc.ca' },
  { label: 'Aide juridique Québec', href: 'https://www.csj.qc.ca' },
  { label: 'Federal Court SRL Guide', href: 'https://www.fct-cf.gc.ca/en/pages/representing-yourself' },
];

export function SrlOnboardingModal({ onAccepted, onCancel, required = false }: SrlOnboardingModalProps) {
  const [ackNotAdvice, setAckNotAdvice] = useState(false);
  const [ackNoPrivilege, setAckNoPrivilege] = useState(false);
  const [ackDeadlinesAndAid, setAckDeadlinesAndAid] = useState(false);
  const [ackHumanVerification, setAckHumanVerification] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const checkedCount =
    Number(ackNotAdvice) +
    Number(ackNoPrivilege) +
    Number(ackDeadlinesAndAid) +
    Number(ackHumanVerification);
  const allChecked = checkedCount === 4;

  const handleClose = useCallback(() => {
    if (onCancel) onCancel();
    else if (!required) return;
  }, [onCancel, required]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!allChecked || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { profile } = await legalApi.updateProfile({
        workspaceMode: 'srl',
        acknowledgeSrlDisclaimer: true,
        srlDisclaimerVersion: SRL_DISCLAIMER_VERSION,
      });
      onAccepted(profile);
    } catch (err) {
      setError((err as Error).message || 'Could not record acknowledgement. Please try again.');
      setBusy(false);
    }
  };

  return (
    <Modal
      onClose={handleClose}
      className="w-[580px] max-w-full"
      label="Self-Represented Litigant Mode Notice and Acknowledgement"
    >
      <form onSubmit={handleSubmit} className="flex flex-col min-h-0">
        <div className="modal__header">
          <div className="flex items-center gap-2.5 pr-8">
            <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)]">
              <Scale size={15} />
            </span>
            <div>
              <div className="modal__title">Self-Represented Litigant (SRL) Mode</div>
              <div className="text-[11.5px] text-[var(--wb-ink-subtle)]">
                Mandatory acknowledgement required before using SRL Mode
              </div>
            </div>
          </div>
          {onCancel && (
            <button
              type="button"
              className="modal__close"
              onClick={onCancel}
              aria-label="Close"
            >
              <Icon name="close" size={14} opacity={0.68} />
            </button>
          )}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3 text-xs">
          <div className="flex items-start gap-2.5 rounded-xl border border-[var(--wb-border)] bg-[var(--wb-warn-bg)] p-3 text-[var(--wb-warn-ink)]">
            <ShieldAlert size={16} className="shrink-0 mt-0.5" />
            <div className="leading-relaxed">
              <strong className="font-semibold">Read carefully before continuing.</strong>{' '}
              This workbench is an organizational and court-formatting aid for self-represented
              litigants. It is <strong>not</strong> a law firm, lawyer, or substitute for
              independent legal advice. Please confirm all four statements below.
            </div>
          </div>

          {/* (a) Not legal advice */}
          <label className="flex items-start gap-3 rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 cursor-pointer hover:border-[var(--wb-border-strong)] transition-colors">
            <input
              type="checkbox"
              data-autofocus
              checked={ackNotAdvice}
              onChange={(e) => setAckNotAdvice(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--wb-accent)]"
            />
            <div className="space-y-0.5">
              <div className="font-semibold text-[var(--wb-ink)]">
                1. Legal Information &amp; Document Organization Only — Not Legal Advice
              </div>
              <div className="text-[var(--wb-ink-muted)] leading-relaxed">
                I understand this tool provides general legal information, procedural checklists,
                and user-directed document organization only. It does <strong>not</strong> provide
                legal advice, represent me in court, predict case outcomes, or create a
                lawyer-client relationship.
              </div>
            </div>
          </label>

          {/* (b) Zero solicitor-client privilege (Heppner) */}
          <label className="flex items-start gap-3 rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 cursor-pointer hover:border-[var(--wb-border-strong)] transition-colors">
            <input
              type="checkbox"
              checked={ackNoPrivilege}
              onChange={(e) => setAckNoPrivilege(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--wb-accent)]"
            />
            <div className="space-y-0.5">
              <div className="font-semibold text-[var(--wb-ink)] flex items-center gap-1.5 flex-wrap">
                <span>2. Zero Solicitor-Client Privilege</span>
                <span className="wb-pill wb-pill--danger">May Be Discoverable</span>
              </div>
              <div className="text-[var(--wb-ink-muted)] leading-relaxed">
                I understand that AI prompts, chats, notes, and drafts created in Self-Represented
                Mode have <strong>zero solicitor-client privilege</strong> and may be discoverable
                or ordered disclosed to the opposing party in litigation (<em>United States v.
                Heppner</em>, S.D.N.Y. 2026). Use <code>Strict Local</code> mode for sensitive
                facts and do not assume confidentiality protection.
              </div>
            </div>
          </label>

          {/* (c) Limitation periods & Legal Aid / Duty Counsel */}
          <label className="flex items-start gap-3 rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 cursor-pointer hover:border-[var(--wb-border-strong)] transition-colors">
            <input
              type="checkbox"
              checked={ackDeadlinesAndAid}
              onChange={(e) => setAckDeadlinesAndAid(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--wb-accent)]"
            />
            <div className="space-y-1.5">
              <div className="font-semibold text-[var(--wb-ink)]">
                3. Strict Limitation Periods &amp; Legal Aid / Duty Counsel Resources
              </div>
              <div className="text-[var(--wb-ink-muted)] leading-relaxed">
                I understand limitation periods, appeal deadlines, and service rules are strictly
                enforced and missing a deadline can permanently end my claim or defence. I will
                verify all deadlines independently and seek free duty counsel, legal aid, or a
                licensed lawyer where available:
              </div>
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {REFERRAL_LINKS.map((link) => (
                  <a
                    key={link.href}
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => e.stopPropagation()}
                    className="wb-pill hover:border-[var(--wb-ink)] text-[var(--wb-ink)] no-underline"
                  >
                    <span>{link.label}</span>
                    <ExternalLink size={10} />
                  </a>
                ))}
              </div>
            </div>
          </label>

          {/* (d) Human verification, Rule 4.06.1, commissioning & filing */}
          <label className="flex items-start gap-3 rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 cursor-pointer hover:border-[var(--wb-border-strong)] transition-colors">
            <input
              type="checkbox"
              checked={ackHumanVerification}
              onChange={(e) => setAckHumanVerification(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--wb-accent)]"
            />
            <div className="space-y-0.5">
              <div className="font-semibold text-[var(--wb-ink)]">
                4. Mandatory Human Verification, Swearing &amp; Personal Filing (Ontario Rule 4.06.1)
              </div>
              <div className="text-[var(--wb-ink-muted)] leading-relaxed">
                I understand I must personally read and verify every cited case, statute, and
                verbatim quotation against official sources (including Ontario Rule 4.06.1 / O.
                Reg. 275/26 authenticity certificates), confirm every affidavit fact from my own
                personal knowledge, swear or affirm all affidavits before an authorized
                commissioner or notary, and personally serve and file every document with the court.
              </div>
            </div>
          </label>

          {error && (
            <div className="cfg-error flex items-center gap-2" role="alert">
              <AlertTriangle size={14} className="shrink-0" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <div className="modal__footer">
          <span className="mr-auto text-[11.5px] text-[var(--wb-ink-subtle)]">
            {checkedCount} of 4 acknowledgements confirmed
          </span>
          {onCancel && (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={onCancel}
              disabled={busy}
            >
              Cancel
            </button>
          )}
          <button
            type="submit"
            className="btn btn--primary btn--sm"
            disabled={!allChecked || busy}
          >
            {busy ? 'Saving…' : 'I Acknowledge & Enter Self-Rep Mode'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
