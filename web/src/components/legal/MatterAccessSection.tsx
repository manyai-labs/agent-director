import { useCallback, useEffect, useState } from 'react';
import { ShieldAlert, Trash2, UserPlus, Users } from 'lucide-react';
import { legalApi, type MatterMember, type MatterMemberRole } from '../../lib/legalApi';

export interface MatterAccessSectionProps {
  matterId: string;
}

const ROLE_LABELS: Record<MatterMemberRole, { label: string; pill: string }> = {
  lead_counsel: { label: 'Lead Counsel', pill: 'wb-pill--ok' },
  associate: { label: 'Associate', pill: 'wb-pill--ok' },
  paralegal: { label: 'Paralegal', pill: '' },
  client_viewer: { label: 'Client Viewer (RO)', pill: '' },
  screened_out: { label: 'Screened Out (Ethical Wall)', pill: 'wb-pill--danger' },
};

export function MatterAccessSection({ matterId }: MatterAccessSectionProps) {
  const [myRole, setMyRole] = useState<MatterMemberRole | null>(null);
  const [members, setMembers] = useState<MatterMember[]>([]);
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [role, setRole] = useState<MatterMemberRole>('associate');
  const [screenReason, setScreenReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadMembers = useCallback(async () => {
    setError(null);
    try {
      const res = await legalApi.listMatterMembers(matterId);
      setMyRole(res.myRole);
      setMembers(res.members);
    } catch (err) {
      setError((err as Error).message || 'Could not load matter team access list.');
    }
  }, [matterId]);

  useEffect(() => {
    void loadMembers();
  }, [loadMembers]);

  const canManage = myRole === 'lead_counsel';

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage || busy || !email.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await legalApi.upsertMatterMember(matterId, {
        email: email.trim(),
        displayName: displayName.trim() || undefined,
        role,
        screenReason: role === 'screened_out' ? screenReason.trim() || 'MacDonald Estate ethical screen' : undefined,
      });
      setEmail('');
      setDisplayName('');
      setScreenReason('');
      await loadMembers();
    } catch (err) {
      setError((err as Error).message || 'Could not update matter access list.');
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (memberId: string) => {
    if (!canManage || busy) return;
    setBusy(true);
    setError(null);
    try {
      await legalApi.removeMatterMember(matterId, memberId);
      await loadMembers();
    } catch (err) {
      setError((err as Error).message || 'Could not remove member.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="panel-card p-3 space-y-2.5 text-xs"
      data-testid="matter-access-section"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
          <Users size={13} />
          <span>Firm Team Access &amp; Ethical Wall (RBAC)</span>
        </span>
        {myRole && (
          <span className={`wb-pill ${ROLE_LABELS[myRole].pill}`}>
            You: {ROLE_LABELS[myRole].label}
          </span>
        )}
      </div>

      <p className="text-[11px] text-[var(--wb-ink-subtle)] leading-snug">
        Assign matter-scoped seats (<code>Associate</code>, <code>Paralegal</code>,{' '}
        <code>Client Viewer</code>) or hard-screen conflicted lawyers (<code>Screened Out</code> —{' '}
        <em>MacDonald Estate v. Martin</em>).
      </p>

      {error && (
        <div className="cfg-error text-[11px]" role="alert">
          {error}
        </div>
      )}

      {canManage && (
        <form onSubmit={handleAddMember} className="space-y-1.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            <input
              type="email"
              className="text-input !py-1 text-[11px]"
              placeholder="colleague@firm.ca"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              data-testid="matter-member-email-input"
            />
            <select
              className="text-input !py-1 text-[11px]"
              aria-label="Matter member role"
              value={role}
              onChange={(e) => setRole(e.target.value as MatterMemberRole)}
              data-testid="matter-member-role-select"
            >
              <option value="associate">Associate (Read/Write/Attest)</option>
              <option value="paralegal">Paralegal (Evidence/Drafts)</option>
              <option value="client_viewer">Client Viewer (Read-Only)</option>
              <option value="lead_counsel">Co-Lead Counsel (Full Admin)</option>
              <option value="screened_out">Screened Out (Hard Ethical Wall Block)</option>
            </select>
          </div>
          {role === 'screened_out' && (
            <input
              type="text"
              className="text-input !py-1 w-full text-[11px]"
              placeholder="Ethical screen reason (e.g., Prior representation of adverse party)"
              value={screenReason}
              onChange={(e) => setScreenReason(e.target.value)}
            />
          )}
          <div className="flex items-center justify-between gap-2">
            <input
              type="text"
              className="text-input !py-1 flex-1 text-[11px]"
              placeholder="Display name (optional)"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
            <button
              type="submit"
              className="btn btn--secondary btn--sm text-[11px]"
              disabled={busy || !email.trim()}
              data-testid="matter-member-add-btn"
            >
              <UserPlus size={11} />
              <span>{role === 'screened_out' ? 'Screen Out' : 'Grant Seat'}</span>
            </button>
          </div>
        </form>
      )}

      {members.length > 0 && (
        <div className="divide-y divide-[var(--wb-border)] border-t border-[var(--wb-border)] pt-1">
          {members.map((m) => (
            <div key={m.id} className="py-1.5 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="font-medium text-[var(--wb-ink)] truncate flex items-center gap-1.5">
                  {m.role === 'screened_out' && <ShieldAlert size={11} className="text-red-500 shrink-0" />}
                  <span>{m.displayName || m.email}</span>
                  <span className={`wb-pill ${ROLE_LABELS[m.role].pill}`}>
                    {ROLE_LABELS[m.role].label}
                  </span>
                </div>
                <div className="text-[10.5px] text-[var(--wb-ink-subtle)] truncate">
                  {m.email}
                  {m.screenReason ? ` · ${m.screenReason}` : ''}
                </div>
              </div>
              {canManage && (
                <button
                  type="button"
                  className="cfg-icon-btn !w-6 !h-6"
                  onClick={() => void handleRemove(m.id)}
                  aria-label={`Remove ${m.email}`}
                  title="Revoke / remove entry"
                >
                  <Trash2 size={11} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
