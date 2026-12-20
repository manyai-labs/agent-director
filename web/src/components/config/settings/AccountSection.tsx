import { useCallback, useEffect, useState } from 'react';
import { configApi, type AccountResponse } from '../../../lib/configApi';
import { useStore } from '../../../store';
import { ConfirmButton, shortDate } from '../ui';
import { PageHead } from './PageHead';

export function AccountSection() {
  const user = useStore((s) => s.user);
  const [account, setAccount] = useState<AccountResponse | null>(null);
  const [name, setName] = useState(user?.name ?? '');
  const [savingName, setSavingName] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    configApi.account()
      .then((res) => {
        setAccount(res);
        setName(res.user.name);
      })
      .catch((e) => setError((e as Error).message));
  }, []);

  useEffect(() => { load(); }, [load]);

  const activeUser = account?.user ?? user;
  const initials = (activeUser?.name ?? activeUser?.email ?? '?').trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();

  const saveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || savingName) return;
    setSavingName(true);
    setError(null);
    setNotice(null);
    try {
      const res = await configApi.updateProfile(trimmed);
      useStore.getState().set({ user: res.user });
      setAccount((prev) => (prev ? { ...prev, user: res.user } : prev));
      setName(res.user.name);
      setNotice('Profile name updated.');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingName(false);
    }
  };

  const revokeOthers = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await configApi.revokeOtherSessions();
      setNotice(`Signed out ${res.revoked} other session${res.revoked === 1 ? '' : 's'}.`);
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <>
      <PageHead title="Account" sub="Manage your profile name, linked OAuth sign-in identities, and active sessions." />
      {error && <div className="cfg-error">{error}</div>}
      {notice && <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">{notice}</div>}

      <section className="cfg-section">
        <div className="cfg-section__label">Profile</div>
        <div className="cfg-card p-4 space-y-3">
          <div className="flex items-center gap-3">
            <span className="account__initials">{initials}</span>
            <div className="min-w-0">
              <div className="text-sm font-medium text-[var(--wb-ink)]">{activeUser?.name}</div>
              <div className="text-xs text-[var(--wb-ink-subtle)]">{activeUser?.email}</div>
            </div>
          </div>
          <form onSubmit={saveProfile} className="flex flex-wrap items-center gap-2 pt-1">
            <input
              type="text"
              className="text-input flex-1 min-w-[200px]"
              placeholder="Display name"
              maxLength={120}
              value={name}
              onChange={(e) => setName(e.target.value)}
              aria-label="Profile display name"
            />
            <button type="submit" className="cfg-btn cfg-btn--primary" disabled={savingName || !name.trim() || name.trim() === activeUser?.name}>
              {savingName ? 'Saving…' : 'Save'}
            </button>
          </form>
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Linked Identities</div>
        <div className="cfg-card">
          {!account ? (
            <div className="cfg-empty cfg-empty--flat">Loading…</div>
          ) : account.identities.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No linked OAuth identities (local or dev session only).</div>
          ) : (
            account.identities.map((id) => (
              <div key={`${id.provider}:${id.subject}`} className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__title">
                    <span className="capitalize">{id.provider}</span>
                    <span className="wb-pill wb-pill--ok">Linked</span>
                  </div>
                  <div className="cfg-row__sub">
                    {id.email ? `${id.email} · ` : ''}Connected {shortDate(id.createdAt)}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Sessions</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">
                {account ? `${account.sessionsCount} active session${account.sessionsCount === 1 ? '' : 's'}` : 'Checking active sessions…'}
              </div>
              <div className="cfg-row__sub">Revoke all other browser sessions while keeping this device signed in.</div>
            </div>
            <div className="flex items-center gap-2">
              <ConfirmButton
                className="cfg-btn cfg-btn--secondary"
                confirmLabel="Revoke others"
                disabled={!account || account.sessionsCount <= 1}
                onConfirm={revokeOthers}
              >
                Sign out other sessions
              </ConfirmButton>
              <button
                type="button"
                className="cfg-btn cfg-btn--secondary"
                disabled={busy}
                onClick={async () => { setBusy(true); await configApi.logout().catch(() => {}); location.reload(); }}
              >
                {busy ? 'Signing out…' : 'Sign out'}
              </button>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}

