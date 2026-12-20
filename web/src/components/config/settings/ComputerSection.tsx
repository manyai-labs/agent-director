import { useCallback, useEffect, useState } from 'react';
import { BotAvatarFor } from '../../../avatar/BotAvatar';
import { computerStatusText } from '../../../lib/computer';
import { configApi, type ComputerDetails } from '../../../lib/configApi';
import { formatAgo } from '../../../lib/format';
import { useStore } from '../../../store';
import { ConfirmButton } from '../ui';
import { PageHead } from './PageHead';

const screenLabel = (id: string) => (id === 'default' ? 'Main screen' : `Screen ${Number(id.replace('screen-', '')) - 98 || id}`);

const tierLabel = (tier?: string) => {
  switch (tier) {
    case 'browser': return 'Tier 2 · Chromium CDP (~300 MB)';
    case 'desktop': return 'Tier 3 · Full X11 Desktop';
    default: return 'Tier 1 · Headless (0 MB)';
  }
};

export const providerLabel = (provider?: string) => {
  switch (provider) {
    case 'docker': return 'Docker';
    case 'e2b': return 'E2B';
    case 'headless': return 'Headless';
    default: return provider ? provider : 'Headless';
  }
};

export function ComputerSection() {
  const computer = useStore((s) => s.computer);
  const bots = useStore((s) => s.bots);
  const [details, setDetails] = useState<ComputerDetails | null>(null);
  const [busy, setBusy] = useState(false);
  const [sandboxBusyId, setSandboxBusyId] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(() => { configApi.computerDetails().then(setDetails).catch(() => {}); }, []);
  useEffect(() => { load(); }, [load, computer?.status, computer?.screens.length]);

  const provider = details?.provider ?? computer?.provider ?? 'headless';
  const status = computer?.status ?? details?.computer.status;
  const running = status === 'running';
  const configured = Boolean(provider && provider !== 'headless');
  const transitioning = status === 'starting' || status === 'resuming' || status === 'creating' || status === 'suspending';

  const wake = async () => {
    setBusy(true); setNote(null);
    try { await configApi.wake(); load(); }
    catch (e) { setNote((e as Error).message); }
    finally { setBusy(false); }
  };

  const suspendAll = async () => {
    setBusy(true); setNote(null);
    try { await configApi.suspendComputer(); load(); }
    catch (e) { setNote((e as Error).message); }
    finally { setBusy(false); }
  };

  const byId = new Map(bots.map((b) => [b.id, b]));
  const sandboxes = details?.sandboxes ?? [];
  const maxScreens = computer?.maxScreens ?? details?.computer.maxScreens ?? 4;
  const hibernation = details?.hibernation;

  return (
    <>
      <PageHead title="Computer" sub="Configure compute tiers for your Bots: Tier 1 (Headless), Tier 2 (Chromium CDP browser), and Tier 3 (Full X11 Desktop)." />
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <span className={`computer-status-dot is-${running ? 'on' : transitioning ? 'busy' : 'off'}`} aria-hidden />
            <div className="cfg-row__text">
              <div className="cfg-row__title">
                Compute provider: {providerLabel(provider)} · {computerStatusText(computer ?? details?.computer ?? null)}
              </div>
              <div className="cfg-row__sub">
                {!configured
                  ? 'Tier 1 · Headless (0 MB) mode active. Set COMPUTE_PROVIDER=docker or e2b to launch Tier 2 browser or Tier 3 desktop sandboxes.'
                  : running
                    ? `${providerLabel(provider)} compute is active for Tier 2 (Chromium CDP) and Tier 3 (Full X11 Desktop) sandboxes.`
                    : 'Starts automatically when a Bot launches a Tier 2 Chromium CDP or Tier 3 Full X11 Desktop sandbox.'}
                {hibernation && (
                  <span className="block mt-0.5">
                    Auto-sleep after {hibernation.idleMinutes} min idle · {hibernation.viewers} active viewer{hibernation.viewers === 1 ? '' : 's'}
                    {hibernation.dryRun ? ' · Dry-run mode' : ''}
                  </span>
                )}
              </div>
            </div>
            {configured && !running && (
              <button type="button" className="cfg-btn cfg-btn--primary" disabled={transitioning || busy} onClick={wake}>{busy || transitioning ? 'Waking…' : 'Wake'}</button>
            )}
            {configured && running && (
              <button type="button" className="cfg-btn cfg-btn--secondary" disabled={transitioning || busy} onClick={suspendAll}>{busy ? 'Suspending…' : 'Suspend all'}</button>
            )}
          </div>
          {computer?.error && status === 'error' && <div className="cfg-error cfg-error--inset">{computer.error}</div>}
          {note && <div className="cfg-error cfg-error--inset">{note}</div>}
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Sandboxes{details ? ` · ${sandboxes.length}` : ''}</div>
        <div className="cfg-card">
          {!details ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : sandboxes.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No active or recent Bot sandboxes yet.</div>
          ) : sandboxes.map((s) => {
            const bot = byId.get(s.botId);
            const active = s.status === 'running';
            const isBusy = sandboxBusyId === s.botId;
            return (
              <div key={`${s.botId}:${s.externalId ?? s.tier}`} className="cfg-row">
                {bot ? <BotAvatarFor bot={bot} size={28} /> : <span className="cfg-row__ph" />}
                <div className="cfg-row__text">
                  <div className="cfg-row__title">
                    <span>{bot?.name ?? 'Removed Bot'}</span>
                    <span className="wb-pill">{tierLabel(s.tier)}</span>
                    <span className={`wb-pill ${active ? 'wb-pill--ok' : ''}`}>{s.status}</span>
                  </div>
                  <div className="cfg-row__sub">
                    {providerLabel(s.provider)} · used {formatAgo(s.lastUsedAt)}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  {!active && (
                    <button
                      type="button"
                      className="cfg-btn cfg-btn--primary"
                      disabled={isBusy}
                      onClick={async () => {
                        setSandboxBusyId(s.botId);
                        try {
                          await configApi.startSandbox(s.botId, s.tier === 'desktop' ? 'desktop' : 'browser');
                          setNote(null);
                          load();
                        } catch (e) {
                          setNote((e as Error).message);
                        } finally {
                          setSandboxBusyId(null);
                        }
                      }}
                    >
                      {isBusy ? 'Starting…' : 'Start'}
                    </button>
                  )}
                  {active && (
                    <button
                      type="button"
                      className="cfg-btn cfg-btn--secondary"
                      disabled={isBusy}
                      onClick={async () => {
                        setSandboxBusyId(s.botId);
                        try {
                          await configApi.sleepSandbox(s.botId);
                          setNote(null);
                          load();
                        } catch (e) {
                          setNote((e as Error).message);
                        } finally {
                          setSandboxBusyId(null);
                        }
                      }}
                    >
                      {isBusy ? 'Sleeping…' : 'Sleep'}
                    </button>
                  )}
                  <ConfirmButton
                    className="cfg-btn cfg-btn--secondary"
                    confirmLabel="Reset sandbox"
                    disabled={!active}
                    title={active ? 'Closes everything open in this sandbox' : 'Start the sandbox first'}
                    onConfirm={async () => { try { await configApi.resetScreen(s.botId); setNote(null); load(); } catch (e) { setNote((e as Error).message); } }}
                  >
                    Reset
                  </ConfirmButton>
                </div>
              </div>
            );
          })}
        </div>
        {details && details.screens.length > 0 && (
          <div className="cfg-card mt-2">
            {details.screens.map((s) => {
              const bot = byId.get(s.botId);
              return (
                <div key={s.botId} className="cfg-row">
                  {bot ? <BotAvatarFor bot={bot} size={28} /> : <span className="cfg-row__ph" />}
                  <div className="cfg-row__text">
                    <div className="cfg-row__title">{bot?.name ?? 'Removed Bot'}</div>
                    <div className="cfg-row__sub">{screenLabel(s.screenId)} · used {formatAgo(s.lastUsedAt)}</div>
                  </div>
                  <ConfirmButton
                    className="cfg-btn cfg-btn--secondary"
                    confirmLabel="Reset screen"
                    disabled={!running}
                    title={running ? 'Closes everything open on this screen' : 'Wake the computer first'}
                    onConfirm={async () => { try { await configApi.resetScreen(s.botId); setNote(null); load(); } catch (e) { setNote((e as Error).message); } }}
                  >
                    Reset
                  </ConfirmButton>
                </div>
              );
            })}
          </div>
        )}
        <div className="cfg-field__hint">
          Tier 1 (Headless) uses 0 MB; Tier 2 (Chromium CDP) opens a headless browser stream; Tier 3 (Full X11 Desktop) opens a full desktop screen.{maxScreens ? ` Up to ${maxScreens} active sandboxes at once.` : ''}
        </div>
      </section>
    </>
  );
}
