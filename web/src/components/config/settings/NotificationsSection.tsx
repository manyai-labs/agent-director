import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../../lib/api';
import { configApi } from '../../../lib/configApi';
import { formatAgo } from '../../../lib/format';
import { getLocalTimezone, getTimezoneOptions } from '../../../lib/timezones';
import { ConfirmButton, Switch } from '../ui';
import { PageHead } from './PageHead';

const CHANNEL_PLACEHOLDERS: Record<'slack' | 'webhook' | 'webpush', string> = {
  slack: 'https://hooks.slack.com/services/...',
  webhook: 'https://example.com/webhooks/chief-of-staff',
  webpush: '{"endpoint":"https://fcm.googleapis.com/fcm/send/...","keys":{"p256dh":"...","auth":"..."}}',
};

export function NotificationsSection() {
  // Proactive Check-Ins state
  const [checkinEnabled, setCheckinEnabled] = useState(false);
  const [checkinTimes, setCheckinTimes] = useState<string[]>([]);
  const [checkinTz, setCheckinTz] = useState(getLocalTimezone);
  const [checkinConfigured, setCheckinConfigured] = useState(false);
  const [newTime, setNewTime] = useState('09:00');
  const [checkinLoading, setCheckinLoading] = useState(true);
  const [checkinSaving, setCheckinSaving] = useState(false);
  const [checkinNowBusy, setCheckinNowBusy] = useState(false);
  const [checkinNote, setCheckinNote] = useState<string | null>(null);
  const [checkinError, setCheckinError] = useState<string | null>(null);

  // Out-of-Band Channels state
  const [channels, setChannels] = useState<Awaited<ReturnType<typeof configApi.notificationChannels>>['channels'] | null>(null);
  const [vapidInfo, setVapidInfo] = useState<{ enabled: boolean; publicKey: string | null; source: 'env' | 'auto' | 'disabled' } | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [kind, setKind] = useState<'slack' | 'telegram' | 'webhook' | 'webpush'>('slack');
  const [label, setLabel] = useState('');
  const [target, setTarget] = useState('');
  const [tgBotToken, setTgBotToken] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const timezones = useMemo(() => getTimezoneOptions(checkinTz), [checkinTz]);

  const loadChannels = useCallback(() => {
    configApi.notificationChannels().then((r) => setChannels(r.channels)).catch(() => setChannels([]));
    configApi.vapidPublicKey().then(setVapidInfo).catch(() => setVapidInfo(null));
  }, []);

  const loadCheckins = useCallback(() => {
    setCheckinLoading(true);
    api.checkins()
      .then((c) => {
        setCheckinEnabled(c.enabled);
        setCheckinTimes(c.times ?? []);
        setCheckinConfigured(Boolean(c.configured));
        setCheckinTz(c.configured ? (c.timezone || getLocalTimezone()) : getLocalTimezone());
      })
      .catch((e) => setCheckinError((e as Error).message))
      .finally(() => setCheckinLoading(false));
  }, []);

  useEffect(() => {
    loadCheckins();
    loadChannels();
  }, [loadCheckins, loadChannels]);

  const addTimeChip = () => {
    const t = newTime.trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) return;
    if (checkinTimes.includes(t) || checkinTimes.length >= 6) return;
    setCheckinTimes([...checkinTimes, t].sort());
    setCheckinNote(null);
    setCheckinError(null);
  };

  const removeTimeChip = (t: string) => {
    setCheckinTimes((prev) => prev.filter((x) => x !== t));
  };

  const saveCheckins = async (e: React.FormEvent) => {
    e.preventDefault();
    setCheckinSaving(true);
    setCheckinNote(null);
    setCheckinError(null);
    try {
      const saved = await api.updateCheckins({
        enabled: checkinEnabled,
        times: checkinTimes,
        timezone: checkinTz,
      });
      setCheckinEnabled(saved.enabled);
      setCheckinTimes(saved.times);
      setCheckinTz(saved.timezone);
      setCheckinConfigured(true);
      setCheckinNote('Proactive check-in schedule saved.');
    } catch (err) {
      setCheckinError((err as Error).message);
    } finally {
      setCheckinSaving(false);
    }
  };

  const triggerCheckinNow = async () => {
    setCheckinNowBusy(true);
    setCheckinNote(null);
    setCheckinError(null);
    try {
      await api.checkinNow();
      setCheckinNote('Check-in triggered for your primary Bot.');
    } catch (err) {
      setCheckinError((err as Error).message);
    } finally {
      setCheckinNowBusy(false);
    }
  };

  const handleKindChange = (nextKind: 'slack' | 'telegram' | 'webhook' | 'webpush') => {
    setKind(nextKind);
    setTarget('');
    setTgBotToken('');
    setTgChatId('');
    setNote(null);
  };

  const canSubmitChannel = kind === 'webpush'
    ? Boolean(vapidInfo?.enabled && target.trim())
    : kind === 'telegram'
      ? Boolean(tgBotToken.trim() && tgChatId.trim())
      : Boolean(target.trim());

  const enableBrowserPush = async () => {
    if (pushBusy) return;
    setPushBusy(true);
    setNote(null);
    try {
      if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
        throw new Error('This browser does not support Web Push notifications.');
      }
      const vapid = vapidInfo?.publicKey ? vapidInfo : await configApi.vapidPublicKey();
      if (!vapid?.enabled || !vapid.publicKey) {
        throw new Error('Web Push VAPID keys are disabled on this server.');
      }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        throw new Error('Browser notification permission was not granted.');
      }
      const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
      const b64 = vapid.publicKey.replace(/-/g, '+').replace(/_/g, '/');
      const pad = '='.repeat((4 - (b64.length % 4)) % 4);
      const rawKey = atob(b64 + pad);
      const appServerKey = new Uint8Array(rawKey.length);
      for (let i = 0; i < rawKey.length; i++) appServerKey[i] = rawKey.charCodeAt(i);
      let existing = await reg.pushManager.getSubscription();
      if (existing) {
        const existingKeyBuf = existing.options?.applicationServerKey;
        const existingKey = existingKeyBuf ? new Uint8Array(existingKeyBuf) : null;
        const keyMatches = Boolean(
          existingKey &&
          existingKey.length === appServerKey.length &&
          existingKey.every((byte, idx) => byte === appServerKey[idx]),
        );
        if (!keyMatches) {
          await existing.unsubscribe();
          existing = null;
        }
      }
      const sub = existing ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appServerKey });
      const subJson = JSON.stringify(sub.toJSON());
      await configApi.createNotificationChannel({
        kind: 'webpush',
        label: label.trim() || `Browser Push (${navigator.platform || 'This device'})`,
        target: subJson,
      });
      setLabel('');
      setTarget('');
      setNote('Browser Push enabled for this device.');
      loadChannels();
    } catch (err) {
      setNote((err as Error).message || 'Could not enable Browser Push.');
    } finally {
      setPushBusy(false);
    }
  };

  const addChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmitChannel) return;
    setBusy(true); setNote(null);
    try {
      const payloadTarget = kind === 'telegram'
        ? JSON.stringify({ botToken: tgBotToken.trim(), chatId: tgChatId.trim() })
        : target.trim();
      await configApi.createNotificationChannel({ kind, label: label.trim() || undefined, target: payloadTarget });
      setLabel('');
      setTarget('');
      setTgBotToken('');
      setTgChatId('');
      setNote('Channel encrypted and saved.');
      loadChannels();
    } catch (err) {
      setNote((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHead
        title="Notifications"
        sub="Configure proactive daily check-ins from your primary Bot and out-of-band approval alerts on Slack, Telegram, Web Push, or Webhook."
      />

      {/* Proactive Check-Ins */}
      <section className="cfg-section">
        <div className="cfg-section__label">Proactive Check-Ins</div>
        <form onSubmit={saveCheckins} className="cfg-card p-4 space-y-3">
          {checkinLoading ? (
            <div className="cfg-empty cfg-empty--flat">Loading check-in schedule…</div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-medium text-[var(--wb-ink)]">Daily proactive check-ins</div>
                  <div className="text-xs text-[var(--wb-ink-subtle)]">
                    {checkinConfigured
                      ? 'Your primary Bot sends a concise check-in at each scheduled time.'
                      : 'Not configured yet — enable and save up to 6 daily times.'}
                  </div>
                </div>
                <Switch on={checkinEnabled} onChange={setCheckinEnabled} label="Enable proactive check-ins" />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="space-y-1.5">
                  <span className="font-medium text-[var(--wb-ink-muted)] block">Schedule times (max 6)</span>
                  <div className="flex items-center gap-2">
                    <input
                      type="time"
                      className="text-input flex-1"
                      value={newTime}
                      onChange={(e) => setNewTime(e.target.value)}
                      aria-label="New check-in time"
                    />
                    <button
                      type="button"
                      className="cfg-btn cfg-btn--secondary"
                      disabled={checkinTimes.length >= 6 || !newTime || checkinTimes.includes(newTime)}
                      onClick={addTimeChip}
                    >
                      Add
                    </button>
                  </div>
                  <div className="checkin-chips">
                    {checkinTimes.length === 0 ? (
                      <span className="text-[var(--wb-ink-subtle)]">No check-in times added yet.</span>
                    ) : checkinTimes.map((t) => (
                      <span key={t} className="checkin-chip">
                        {t}
                        <button
                          type="button"
                          className="checkin-chip__remove"
                          aria-label={`Remove ${t}`}
                          onClick={() => removeTimeChip(t)}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                </div>

                <label className="space-y-1.5 block">
                  <span className="font-medium text-[var(--wb-ink-muted)] block">Timezone (IANA)</span>
                  <select
                    className="text-input w-full"
                    value={checkinTz}
                    onChange={(e) => setCheckinTz(e.target.value)}
                    aria-label="Check-in timezone"
                  >
                    {timezones.map((tz) => (
                      <option key={tz} value={tz}>{tz}</option>
                    ))}
                  </select>
                </label>
              </div>

              {checkinError && <div className="cfg-error">{checkinError}</div>}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="text-xs text-[var(--wb-ink-subtle)]">
                  {checkinNote ?? 'Check-ins run quietly in the primary Bot thread.'}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="cfg-btn cfg-btn--secondary"
                    disabled={checkinNowBusy}
                    onClick={triggerCheckinNow}
                  >
                    {checkinNowBusy ? 'Sending…' : 'Check in now'}
                  </button>
                  <button type="submit" className="cfg-btn cfg-btn--primary" disabled={checkinSaving}>
                    {checkinSaving ? 'Saving…' : 'Save check-ins'}
                  </button>
                </div>
              </div>
            </>
          )}
        </form>
      </section>

      {/* Out-of-Band Channels */}
      <section className="cfg-section">
        <div className="cfg-section__label">Out-of-Band Approval Channels</div>
        <form onSubmit={addChannel} className="cfg-card p-4 space-y-3">
          <div className="flex flex-wrap gap-2">
            <select
              className="text-input w-auto"
              value={kind}
              onChange={(e) => handleKindChange(e.target.value as 'slack' | 'telegram' | 'webhook' | 'webpush')}
              aria-label="Channel kind"
            >
              <option value="slack">Slack Incoming Webhook</option>
              <option value="telegram">Telegram Bot</option>
              <option value="webhook">Signed Generic Webhook</option>
              <option value="webpush">Web Push Subscription JSON</option>
            </select>
            <input
              className="text-input flex-1 min-w-[180px]"
              placeholder="Label (e.g. Personal Slack)"
              aria-label="Channel label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </div>

          {kind === 'telegram' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-[var(--wb-ink-muted)]">Bot Token</span>
                <input
                  className="text-input w-full font-mono"
                  type="password"
                  autoComplete="off"
                  placeholder="123456789:ABCdefGHIjklMNOpqrsTUVwxyz"
                  value={tgBotToken}
                  onChange={(e) => setTgBotToken(e.target.value)}
                />
              </label>
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-[var(--wb-ink-muted)]">Chat ID</span>
                <input
                  className="text-input w-full font-mono"
                  type="text"
                  placeholder="-1001234567890 or 12345678"
                  value={tgChatId}
                  onChange={(e) => setTgChatId(e.target.value)}
                />
              </label>
            </div>
          ) : (
            <input
              className="text-input w-full font-mono"
              type={kind === 'webpush' ? 'text' : 'password'}
              autoComplete="off"
              placeholder={CHANNEL_PLACEHOLDERS[kind]}
              aria-label={kind === 'webpush' ? 'Web Push subscription JSON' : 'Notification target URL or webhook'}
              value={target}
              onChange={(e) => setTarget(e.target.value)}
            />
          )}

          {kind === 'webpush' && (
            vapidInfo?.enabled ? (
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-800 dark:text-emerald-200 flex flex-wrap items-center justify-between gap-2">
                <span>
                  VAPID signing ready ({vapidInfo.source === 'env' ? 'configured via env' : 'auto-generated'}). Click to subscribe this browser directly, or paste a PushSubscription JSON above.
                </span>
                <button
                  type="button"
                  className="cfg-btn cfg-btn--primary !py-1 !px-2.5 !text-[11px]"
                  disabled={pushBusy || busy}
                  onClick={enableBrowserPush}
                >
                  {pushBusy ? 'Enabling…' : 'Enable Browser Push on this device'}
                </button>
              </div>
            ) : (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                Web Push delivery requires server VAPID keys (currently disabled via <code>VAPID_DISABLED=1</code>). Use Slack, Telegram, or Signed Generic Webhook for live delivery.
              </div>
            )
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-[var(--wb-ink-subtle)]">
              {note ?? 'Stored with AES-256-GCM; SSRF-protected. Links open an interactive POST confirmation page.'}
            </span>
            <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy || !canSubmitChannel}>
              {busy ? 'Saving…' : 'Add Channel'}
            </button>
          </div>
        </form>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Configured Channels</div>
        <div className="cfg-card">
          {channels === null ? (
            <div className="cfg-empty cfg-empty--flat">Loading…</div>
          ) : channels.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No out-of-band notification channels configured yet.</div>
          ) : (
            channels.map((ch) => (
              <div key={ch.id} className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__title">
                    <span>{ch.label}</span>
                    <span className="wb-pill">{ch.kind}</span>
                  </div>
                  <div className="cfg-row__sub">
                    {ch.targetHint}
                    {ch.lastError ? ` · Error: ${ch.lastError}` : ch.enabled ? ' · Active' : ' · Paused'}
                    {ch.lastSentAt ? ` · Last sent ${formatAgo(ch.lastSentAt)}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    className="cfg-btn cfg-btn--secondary"
                    onClick={() => configApi.testNotificationChannel(ch.id).then((r) => { setNote(r.ok ? 'Test ping sent!' : (r.error ?? 'Failed')); loadChannels(); }).catch((e) => setNote((e as Error).message))}
                  >
                    Test
                  </button>
                  <button
                    type="button"
                    className="cfg-btn cfg-btn--secondary"
                    onClick={() => configApi.toggleNotificationChannel(ch.id, !ch.enabled).then(loadChannels).catch(() => {})}
                  >
                    {ch.enabled ? 'Pause' : 'Enable'}
                  </button>
                  <ConfirmButton
                    confirmLabel="Remove"
                    onConfirm={async () => {
                      try {
                        await configApi.deleteNotificationChannel(ch.id);
                        loadChannels();
                      } catch (e) {
                        setNote((e as Error).message || 'Could not remove notification channel.');
                      }
                    }}
                  >
                    Remove
                  </ConfirmButton>
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    </>
  );
}
