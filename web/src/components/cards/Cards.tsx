import { useEffect, useMemo, useState } from 'react';
import type { CardBody, Row } from '@shared/types';
import { api, navigateOAuthPopup, openPopup } from '../../lib/api';
import { configApi, type ShadowReplayReport } from '../../lib/configApi';
import { useStore } from '../../store';
import { Icon } from '../Icon';
import { ToolkitLogo } from '../ToolkitLogo';
import { FilingCheckCard } from '../legal/FilingCheckCard';

type Card<K extends CardBody['card']> = Extract<CardBody, { card: K }>;

function useBusy() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setError(null);
    try { await fn(); } catch (e) { setError((e as Error).message || 'Something went wrong'); } finally { setBusy(null); }
  };
  return { busy, error, run };
}

const prettyTool = (s: string) => s.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
const KNOWN: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', hubspot: 'HubSpot', linkedin: 'LinkedIn', youtube: 'YouTube', clickup: 'ClickUp', googledocs: 'Google Docs', googledrive: 'Google Drive', googlesheets: 'Google Sheets', googlecalendar: 'Google Calendar', googletasks: 'Google Tasks', googlemeet: 'Google Meet' };
/** "googlecalendar" → "Google Calendar", "slack" → "Slack". */
export const humanizeToolkit = (slug: string) => KNOWN[slug.toLowerCase()] ?? slug.replace(/^(google|microsoft)(?=\w)/i, '$1 ').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

// ---------------- approval (untruncated JSON/diff + taint badge + 1/2/3 hotkeys) ----------------

const APPROVAL_OUTCOME: Record<string, string> = { allowed: 'Allowed once', always: 'Always allowed', denied: 'Not allowed', expired: 'Expired' };

export function ApprovalCard({ body }: { body: Card<'approval'> }) {
  const { busy, error, run } = useBusy();
  const [showFull, setShowFull] = useState(false);
  const [botScoped, setBotScoped] = useState(true);
  const [replayBusy, setReplayBusy] = useState(false);
  const [replayReport, setReplayReport] = useState<ShadowReplayReport | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);
  const pending = body.status === 'pending';
  const decide = (d: 'allow' | 'always' | 'deny') => run(d, () => api.approve(body.approvalId, d, { botScoped }));
  const tools = body.tools ?? [body.tool];
  const many = tools.length > 1;
  const name = body.toolkit ? humanizeToolkit(body.toolkit) : many ? 'Connected apps' : prettyTool(body.tool);
  const canShadowReplay = pending && (body.tool === 'update_skill' || body.tool === 'create_skill');

  const triggerShadowReplay = async () => {
    if (replayBusy) return;
    setReplayBusy(true);
    setReplayError(null);
    try {
      const res = await configApi.shadowReplayApproval(body.approvalId, 3);
      if (res.ok && res.report) setReplayReport(res.report);
      else setReplayError(res.error || 'Shadow replay failed.');
    } catch (e) {
      setReplayError((e as Error).message);
    } finally {
      setReplayBusy(false);
    }
  };

  const fullPayload = useMemo(() => {
    if (body.fullArgsJson) return body.fullArgsJson;
    try { return JSON.stringify(body.args ?? {}, null, 2); } catch { return String(body.args ?? ''); }
  }, [body.fullArgsJson, body.args]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!pending || busy) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
    if (e.key === '1') { e.preventDefault(); void decide('allow'); }
    else if (e.key === '2' && tools.length > 0) { e.preventDefault(); void decide('always'); }
    else if (e.key === '3') { e.preventDefault(); void decide('deny'); }
  };

  return (
    <div className={`card approval-card${pending ? '' : ' is-resolved'}`} tabIndex={pending ? 0 : -1} onKeyDown={onKeyDown}>
      <div className="card__head">
        <ToolkitLogo name={name} logo={body.toolkit ? `https://logos.composio.dev/api/${body.toolkit.toLowerCase()}` : undefined} size={44} />
        <div className="card__titles">
          <div className="card__title">{body.title}</div>
          <div className="card__sub flex items-center gap-1.5 flex-wrap">
            <span>{name}</span>
            {body.category && <span className="wb-pill">{body.category}</span>}
            {body.taintEscalated && <span className="wb-pill wb-pill--warn">Untrusted context escalated</span>}
          </div>
        </div>
      </div>
      {body.reason && <div className="px-4 pb-2 text-xs text-amber-700 dark:text-amber-300">{body.reason}</div>}
      {many && <div className="card__body">{tools.map((t) => `• ${prettyTool(t)}`).join('\n')}</div>}
      {body.detail && !showFull && <div className="card__body">{body.detail.slice(0, 600)}{body.detail.length > 600 ? '…' : ''}</div>}

      <div className="px-4 pb-2 space-y-2">
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="link-btn link-btn--small" onClick={() => setShowFull((v) => !v)}>
            {showFull ? 'Hide full payload' : 'Inspect full JSON payload'}
          </button>
          {canShadowReplay && (
            <button type="button" className="link-btn link-btn--small" disabled={replayBusy} onClick={triggerShadowReplay}>
              {replayBusy ? 'Replaying last 3 runs…' : 'Shadow Replay (Eval Twin)'}
            </button>
          )}
        </div>
        {showFull && <pre className="wb-code-block mt-2">{fullPayload}</pre>}
        {body.diffText && (
          <pre className="wb-code-block mt-2">{body.diffText}</pre>
        )}
        {replayError && <div className="text-xs text-amber-700 dark:text-amber-300">{replayError}</div>}
        {replayReport && (
          <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2.5 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">Shadow Replay Eval ({replayReport.replayedTurns} turns)</span>
              <span className={`wb-pill ${replayReport.overallVerdict === 'pass' ? 'wb-pill--ok' : replayReport.overallVerdict === 'regression' ? 'wb-pill--warn' : ''}`}>
                {replayReport.overallVerdict} · cost Δ {replayReport.totalCostDeltaUsd >= 0 ? '+' : ''}${replayReport.totalCostDeltaUsd.toFixed(4)}
              </span>
            </div>
            {replayReport.turns.map((t) => (
              <div key={t.sourceRunId} className="text-[11px] text-[var(--wb-ink-subtle)]">
                Run <code>{t.sourceRunId.slice(-8)}</code>: <strong>{t.verdict}</strong> · {t.simulatedActions.length} simulated action(s)
                {t.toolsAdded.length > 0 && ` · +[${t.toolsAdded.join(', ')}]`}
                {t.toolsRemoved.length > 0 && ` · -[${t.toolsRemoved.join(', ')}]`}
              </div>
            ))}
          </div>
        )}
      </div>

      {pending ? (
        <>
          {tools.length > 0 && (
            <label className="px-4 pb-2 flex items-center gap-2 text-[11px] text-[var(--wb-ink-subtle)]">
              <input type="checkbox" checked={botScoped} onChange={(e) => setBotScoped(e.target.checked)} />
              <span>Scope “Always allow” to this Bot only</span>
            </label>
          )}
          <div className="card__actions">
            <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => decide('deny')} title="Shortcut: 3">Don’t allow (3)</button>
            {tools.length > 0 && <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => decide('always')} title="Shortcut: 2">{many ? 'Always allow all' : 'Always allow'} (2)</button>}
            <button type="button" className="btn btn--primary" disabled={!!busy} onClick={() => decide('allow')} title="Shortcut: 1">Allow (1)</button>
          </div>
          {error && <div className="card__error">{error}</div>}
        </>
      ) : (
        <div className={`card__outcome is-${body.status}`}>
          <Icon name={body.status === 'denied' || body.status === 'expired' ? 'close' : 'check'} size={12} opacity={0.7} />
          {APPROVAL_OUTCOME[body.status] ?? body.status}
        </div>
      )}
    </div>
  );
}

// ---------------- question (1-6 hotkeys) ----------------

export function QuestionCard({ row, body }: { row: Row; body: Card<'question'> }) {
  const { busy, error, run } = useBusy();
  const pending = body.status === 'pending';
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!pending || busy) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
    const idx = Number(e.key) - 1;
    if (idx >= 0 && idx < body.options.length) {
      e.preventDefault();
      void run(String(idx), () => api.answer(row.botId, row.seq, body.options[idx]));
    }
  };
  return (
    <div className={`card question-card${pending ? '' : ' is-resolved'}`} tabIndex={pending ? 0 : -1} onKeyDown={onKeyDown}>
      <div className="question-card__head">
        <div className="question-card__q">{body.question}</div>
        <div className="question-card__hint">{pending ? 'Pick an option (or press 1–6) or reply in your own words' : body.status === 'dismissed' ? 'Skipped' : 'Answered'}</div>
      </div>
      <div className="question-card__options">
        {body.options.map((opt, i) => {
          const chosen = body.answer === opt;
          return (
            <button
              key={i}
              type="button"
              className={`question-option${chosen ? ' is-chosen' : ''}`}
              disabled={!pending || !!busy}
              onClick={() => run(String(i), () => api.answer(row.botId, row.seq, opt))}
            >
              <span className="question-option__key">{letters[i] ?? i + 1}</span>
              <span className="question-option__label">{opt}</span>
              {chosen && <Icon name="check" size={12} opacity={0.6} style={{ marginLeft: 'auto', marginTop: 6 }} />}
            </button>
          );
        })}
      </div>
      {pending && (
        <div className="question-card__foot">
          <button type="button" className="link-btn" disabled={!!busy} onClick={() => run('dismiss', () => api.dismiss(row.botId, row.seq))}>Skip</button>
        </div>
      )}
      {error && <div className="card__error">{error}</div>}
    </div>
  );
}

// ---------------- connect ----------------

export function ConnectCard({ row, body }: { row: Row; body: Card<'connect'> }) {
  const { busy, error, run } = useBusy();
  const [waiting, setWaiting] = useState(false);
  const connectionsVersion = useStore((s) => s.connectionsVersion);
  const pending = body.status === 'pending';

  useEffect(() => { setWaiting(false); }, [connectionsVersion, body.status]);

  const connect = () => run('connect', async () => {
    const popup = openPopup('about:blank');
    try {
      const { redirectUrl } = await api.connect(body.toolkit, row.botId, row.seq);
      navigateOAuthPopup(popup, redirectUrl);
      setWaiting(true);
    } catch (e) { popup?.close(); throw e; }
  });

  return (
    <div className={`card connect-card${pending ? '' : ' is-resolved'}`}>
      <div className="card__head">
        <ToolkitLogo name={body.toolkitName} logo={body.logo} size={44} />
        <div className="card__titles">
          <div className="card__title">Connect {body.toolkitName}</div>
          <div className="card__sub">{body.reason}</div>
        </div>
      </div>
      {pending ? (
        <>
          <div className="card__actions">
            <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => run('skip', () => api.dismiss(row.botId, row.seq))}>Skip</button>
            <button type="button" className="btn btn--primary" disabled={!!busy} onClick={connect}>{waiting ? 'Waiting for sign-in…' : 'Connect'}</button>
          </div>
          {error && <div className="card__error">{error}</div>}
        </>
      ) : (
        <div className={`card__outcome is-${body.status}`}>
          <Icon name={body.status === 'connected' ? 'check' : 'close'} size={12} opacity={0.7} />
          {body.status === 'connected' ? `${body.toolkitName} connected` : 'Skipped'}
        </div>
      )}
    </div>
  );
}

// ---------------- safe editable DraftCard with hidden-field warning & full JSON ----------------

const CHANNEL_LABEL: Record<string, string> = { email: 'Email', slack: 'Slack', message: 'Chat' };

export function DraftCard({ body }: { body: Card<'draft'> }) {
  const { busy, error, run } = useBusy();
  const user = useStore((s) => s.user);
  const pending = body.status === 'pending';
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [to, setTo] = useState(body.to);
  const [subject, setSubject] = useState(body.subject ?? '');
  const [text, setText] = useState(body.text);
  const [stripHidden, setStripHidden] = useState(false);
  const [showFull, setShowFull] = useState(false);

  const hiddenEntries = Object.entries(body.hiddenFields ?? {});
  const hasHidden = hiddenEntries.length > 0;

  const initialTo = body.to;
  const initialSubject = body.subject ?? '';
  const initialText = body.text;
  const hasEdits = to !== initialTo || subject !== initialSubject || text !== initialText || stripHidden;

  const copy = async () => { try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1200); } catch { /* ignore */ } };
  const handle = user?.email ? `@${user.email.split('@')[0]}` : '';

  const sendDraft = () =>
    run('send', () =>
      api.approve(body.approvalId, 'allow', {
        editedDraft: hasEdits
          ? { to, subject: body.subject !== undefined ? subject : undefined, text, stripHiddenFields: stripHidden }
          : undefined,
      }),
    );

  return (
    <div className={`card draft-card${pending ? '' : ' is-resolved'}`}>
      <div className="draft-card__head">
        <span className="draft-card__tile"><Icon name="chat_filled" size={18} color="#FFFFFF" /></span>
        <div className="draft-card__titles">
          <div className="draft-card__channel flex items-center gap-1.5">
            <span>{CHANNEL_LABEL[body.channel] ?? 'Message'}</span>
            {body.taintEscalated && <span className="wb-pill wb-pill--warn">Escalated</span>}
          </div>
          <div className="draft-card__from">{handle}{body.tool ? ` · ${body.tool}` : ''}</div>
        </div>
        {pending && (
          <button type="button" className="wb-pill cursor-pointer mr-1" onClick={() => setEditing((v) => !v)}>
            {editing ? 'Preview' : 'Edit'}
          </button>
        )}
        <button type="button" className="draft-card__copy" onClick={copy} aria-label="Copy draft" title={copied ? 'Copied' : 'Copy'}>
          <Icon name={copied ? 'check' : 'copy'} size={12} opacity={0.66} />
        </button>
      </div>

      {hasHidden && (
        <div className="mx-4 mt-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs space-y-1.5">
          <div className="font-semibold text-amber-800 dark:text-amber-300">
            Extra fields attached ({hiddenEntries.map(([k]) => k).join(', ')})
          </div>
          <pre className="wb-code-block !max-h-28">{JSON.stringify(body.hiddenFields, null, 2)}</pre>
          {pending && (
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={stripHidden} onChange={(e) => setStripHidden(e.target.checked)} />
              <span>Remove extra hidden fields before sending</span>
            </label>
          )}
        </div>
      )}

      <div className="draft-card__content">
        {editing && pending ? (
          <div className="space-y-2 text-xs">
            <label className="block space-y-1">
              <span className="text-[var(--wb-ink-subtle)]">To</span>
              <input className="w-full rounded-md border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2 py-1 text-sm" value={to} onChange={(e) => setTo(e.target.value)} />
            </label>
            {body.subject !== undefined && (
              <label className="block space-y-1">
                <span className="text-[var(--wb-ink-subtle)]">Subject</span>
                <input className="w-full rounded-md border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2 py-1 text-sm" value={subject} onChange={(e) => setSubject(e.target.value)} />
              </label>
            )}
            <label className="block space-y-1">
              <span className="text-[var(--wb-ink-subtle)]">Body</span>
              <textarea rows={5} className="w-full rounded-md border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2 py-1 text-sm" value={text} onChange={(e) => setText(e.target.value)} />
            </label>
          </div>
        ) : (
          <>
            <div className="draft-card__to">
              <span className="draft-card__to-label">To</span>
              <span className="draft-card__to-avatar">{(to.trim()[0] ?? '?').toUpperCase()}</span>
              <span className="draft-card__to-name">{to}</span>
            </div>
            {subject && <div className="draft-card__subject">{subject}</div>}
            <div className="draft-card__text">{text}</div>
          </>
        )}

        {body.fullArgsJson && (
          <div className="mt-2">
            <button type="button" className="link-btn link-btn--small" onClick={() => setShowFull((v) => !v)}>
              {showFull ? 'Hide full JSON' : 'Inspect full JSON'}
            </button>
            {showFull && <pre className="wb-code-block mt-1.5">{body.fullArgsJson}</pre>}
          </div>
        )}
      </div>

      {pending ? (
        <div className="draft-card__actions">
          <button type="button" className="btn btn--secondary btn--grow" disabled={!!busy} onClick={() => run('discard', () => api.approve(body.approvalId, 'deny'))}>Discard</button>
          <button type="button" className="btn btn--primary btn--grow" disabled={!!busy} onClick={sendDraft}>{busy === 'send' ? 'Sending…' : editing || hasEdits ? 'Save & Send' : 'Send'}</button>
        </div>
      ) : (
        <div className={`card__outcome is-${body.status}`} style={{ padding: '0 16px 16px' }}>
          <Icon name={body.status === 'sent' ? 'check' : 'close'} size={12} opacity={0.7} />
          {body.status === 'sent' ? 'Sent' : 'Discarded'}
        </div>
      )}
      {error && <div className="card__error" style={{ padding: '0 16px 12px' }}>{error}</div>}
    </div>
  );
}

// ---------------- crash recovery card (indeterminate_after_crash) ----------------

export function RecoveryCard({ row, body }: { row: Row; body: Card<'recovery'> }) {
  const { busy, error, run } = useBusy();
  const [showFull, setShowFull] = useState(false);
  const [resolvedAction, setResolvedAction] = useState<'verify' | 'retry' | null>(null);
  const pending = body.status === 'pending' && !resolvedAction;

  const recover = (action: 'verify' | 'retry') =>
    run(action, async () => {
      await api.recoverRun(body.runId, action);
      setResolvedAction(action);
      useStore.getState().upsertRows(row.botId, row.generation, [
        { ...row, body: { ...body, status: 'resolved' } },
      ]);
    });

  return (
    <div className={`card approval-card${pending ? '' : ' is-resolved'}`}>
      <div className="card__head">
        <div className="card__titles">
          <div className="card__title flex items-center gap-2">
            <span>Verify interrupted action</span>
            <span className="wb-pill wb-pill--danger">indeterminate</span>
          </div>
          <div className="card__sub"><code>{body.tool}</code></div>
        </div>
      </div>
      <div className="card__body">{body.message}</div>
      {body.fullArgsJson && (
        <div className="px-4 pb-2">
          <button type="button" className="link-btn link-btn--small" onClick={() => setShowFull((v) => !v)}>
            {showFull ? 'Hide arguments' : 'Inspect full arguments'}
          </button>
          {showFull && <pre className="wb-code-block mt-1.5">{body.fullArgsJson}</pre>}
        </div>
      )}
      {pending ? (
        <div className="card__actions">
          <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => recover('verify')}>
            {busy === 'verify' ? 'Verifying…' : 'Mark verified'}
          </button>
          <button type="button" className="btn btn--primary" disabled={!!busy} onClick={() => recover('retry')}>
            {busy === 'retry' ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      ) : (
        <div className="card__outcome is-allowed">
          {resolvedAction === 'retry' ? 'Retried' : body.status === 'dismissed' ? 'Dismissed' : 'Verified'}
        </div>
      )}
      {error && <div className="card__error">{error}</div>}
    </div>
  );
}

// ---------------- chat-native Ali Memory / SQLite ratification card ----------------

export function MemoryCard({ row, body }: { row: Row; body: Card<'memory'> }) {
  const { busy, error, run } = useBusy();
  const [saved, setSaved] = useState(body.status === 'saved');
  const isSaved = saved || body.status === 'saved';
  const pending = body.status === 'pending' && !isSaved;

  const save = () =>
    run('save', async () => {
      const payload = { botId: body.botId || row.botId, command: 'remember' as const, text: body.text, rowSeq: row.seq };
      const res = await api.memoryRatify(payload);
      if (!res.ok) throw new Error(res.error || 'Could not save memory.');
      setSaved(true);
      useStore.getState().upsertRows(row.botId, row.generation, [
        {
          ...row,
          body: {
            ...body,
            status: 'saved',
            ...(res.memoryId ? { memoryId: res.memoryId } : {}),
          },
        },
      ]);
    });

  return (
    <div className={`card approval-card${pending ? '' : ' is-resolved'}`}>
      <div className="card__head">
        <div className="card__titles">
          <div className="card__title flex items-center gap-2">
            <span>Save to long-term memory?</span>
            <span className="wb-pill">Ratification</span>
          </div>
          <div className="card__sub">Memory writes require your confirmation</div>
        </div>
      </div>
      <div className="card__body">{body.text}</div>
      {pending ? (
        <div className="card__actions">
          <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => run('dismiss', () => api.dismiss(row.botId, row.seq))}>Dismiss</button>
          <button type="button" className="btn btn--primary" disabled={!!busy} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save memory'}</button>
        </div>
      ) : (
        <div className="card__outcome is-allowed">{isSaved ? 'Saved to memory' : 'Dismissed'}</div>
      )}
      {error && <div className="card__error">{error}</div>}
    </div>
  );
}

// ---------------- supervised dry-run summary card ----------------

export function DryRunCard({ row, body }: { row: Row; body: Card<'dry_run'> }) {
  const { busy, error, run } = useBusy();
  const pending = body.status === 'pending';

  const activate = () =>
    run('activate', async () => {
      if (!body.routineId) return;
      await configApi.activateRoutine(body.routineId, false);
      useStore.getState().upsertRows(row.botId, row.generation, [
        { ...row, body: { ...body, status: 'activated' } },
      ]);
      await useStore.getState().loadRoutines(row.botId).catch(() => {});
    });

  return (
    <div className={`card approval-card${pending ? '' : ' is-resolved'}`}>
      <div className="card__head">
        <div className="card__titles">
          <div className="card__title flex items-center gap-2 flex-wrap">
            <span>Supervised Dry-Run: {body.routineName ?? 'Routine'}</span>
            <span className={`wb-pill ${body.verdict === 'ready' ? 'wb-pill--ok' : 'wb-pill--warn'}`}>
              {body.verdict} · est. ${body.estimatedCostUsd.toFixed(4)}
            </span>
          </div>
          <div className="card__sub">
            Zero external writes executed · {body.simulatedActions.length} simulated side-effect{body.simulatedActions.length === 1 ? '' : 's'}
          </div>
        </div>
      </div>
      {body.simulatedActions.length > 0 && (
        <div className="px-4 pb-2 space-y-1 text-xs">
          {body.simulatedActions.map((a, i) => (
            <div key={i} className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] px-2.5 py-1.5">
              <div className="flex items-center gap-1.5 flex-wrap">
                <code className="cfg-code">{a.tool}</code>
                <span className="wb-pill">{a.category}</span>
                {a.wouldRequireApproval && <span className="wb-pill wb-pill--warn">approval-gated</span>}
              </div>
              <div className="text-[11px] text-[var(--wb-ink-subtle)] mt-0.5">{a.summary}</div>
            </div>
          ))}
        </div>
      )}
      {body.notes && <div className="px-4 pb-2 text-xs text-amber-700 dark:text-amber-300">{body.notes}</div>}
      {pending && body.routineId ? (
        <div className="card__actions">
          <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => run('dismiss', () => api.dismiss(row.botId, row.seq))}>Keep paused</button>
          <button type="button" className="btn btn--primary" disabled={!!busy || body.verdict === 'failed'} onClick={activate}>
            {busy === 'activate' ? 'Activating…' : 'Approve & Activate Schedule'}
          </button>
        </div>
      ) : (
        <div className="card__outcome is-allowed">{body.status === 'activated' ? 'Schedule activated' : 'Dry-run complete'}</div>
      )}
      {error && <div className="card__error">{error}</div>}
    </div>
  );
}

export function CardRow({ row }: { row: Row }) {
  const b = row.body;
  if (b.type !== 'card') return null;
  switch (b.card) {
    case 'approval': return <ApprovalCard body={b} />;
    case 'question': return <QuestionCard row={row} body={b} />;
    case 'connect': return <ConnectCard row={row} body={b} />;
    case 'draft': return <DraftCard body={b} />;
    case 'recovery': return <RecoveryCard row={row} body={b} />;
    case 'memory': return <MemoryCard row={row} body={b} />;
    case 'dry_run': return <DryRunCard row={row} body={b} />;
    case 'filing_check':
      return (
        <FilingCheckCard
          body={b}
          onUploadAuthorityPdf={() => {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = 'application/pdf,.pdf';
            input.onchange = async () => {
              const file = input.files?.[0];
              if (!file || !b.matterId) return;
              const cite = file.name.replace(/\.pdf$/i, '');
              try {
                const { legalApi } = await import('../../lib/legalApi');
                await legalApi.uploadAuthorityPdf(b.matterId, file, cite);
              } catch {
                /* handled inline */
              }
            };
            input.click();
          }}
        />
      );
    default: return null;
  }
}
