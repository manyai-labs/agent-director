import { useEffect, useState } from 'react';
import type { AvatarColor, AvatarShape, Bot, BotScorecard, CatalogFeedbackRecord, CatalogUpdateCheck } from '@shared/types';
import { BotAvatar, PICKER_SHAPES } from '../../../avatar/BotAvatar';
import { COLOR_ORDER, palette } from '../../../lib/colors';
import { configApi, type ShadowReplayReport } from '../../../lib/configApi';
import { useStore } from '../../../store';
import { ConfirmButton, Field, Segmented } from '../ui';

const EFFORTS: { value: Bot['effort']; label: string }[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Max' },
];

const EFFORT_HINT: Record<Bot['effort'], string> = {
  low: 'Fastest replies. Good for quick lookups and chit-chat.',
  medium: 'A good balance for most work.',
  high: 'Thinks longer before acting. Better for tricky, multi-step work.',
  xhigh: 'Thinks the longest. Slowest, for the hardest problems.',
};

type Draft = Pick<Bot, 'name' | 'label' | 'description' | 'instructions' | 'avatarShape' | 'avatarColor' | 'effort'>;
const draftOf = (b: Bot): Draft => ({ name: b.name, label: b.label, description: b.description, instructions: b.instructions, avatarShape: b.avatarShape, avatarColor: b.avatarColor, effort: b.effort });

export function GeneralTab({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(bot));
  const [picker, setPicker] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null);
  useEffect(() => { setDraft(draftOf(bot)); }, [bot.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const base = draftOf(bot);
  const changed = (Object.keys(draft) as (keyof Draft)[]).filter((k) => draft[k] !== base[k]);
  const dirty = changed.length > 0;
  const nameOk = draft.name.trim().length > 0;
  const put = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const flash = (text: string, tone: 'ok' | 'error' = 'ok') => { setNote({ text, tone }); setTimeout(() => setNote(null), 2400); };

  const save = async () => {
    if (!dirty || !nameOk) return;
    setSaving(true);
    try {
      const patch: Partial<Draft> = {};
      for (const k of changed) (patch as Record<string, unknown>)[k] = k === 'name' ? draft.name.trim() : draft[k];
      const { bot: next } = await configApi.updateBot(bot.id, patch);
      useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === next.id ? next : b)) }));
      flash('Saved');
    } catch (e) {
      flash((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const [scorecard, setScorecard] = useState<BotScorecard | null>(null);
  const [updateCheck, setUpdateCheck] = useState<CatalogUpdateCheck | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [replayingUpgrade, setReplayingUpgrade] = useState(false);
  const [upgradeReplay, setUpgradeReplay] = useState<ShadowReplayReport | null>(null);
  const [upgradeErr, setUpgradeErr] = useState<string | null>(null);
  const [applyingUpgrade, setApplyingUpgrade] = useState(false);

  const [publishOpen, setPublishOpen] = useState(false);
  const [publishCategory, setPublishCategory] = useState(() => bot.label || 'Productivity');
  const [publishIncludeReceipt, setPublishIncludeReceipt] = useState(true);
  const [publishApiKey, setPublishApiKey] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [publishResult, setPublishResult] = useState<{ ok: boolean; prUrl?: string | null; filename?: string; preview?: string; error?: string } | null>(null);

  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackWorks, setFeedbackWorks] = useState(true);
  const [feedbackRating, setFeedbackRating] = useState<number>(5);
  const [feedbackComment, setFeedbackComment] = useState('');
  const [feedbackReceipt, setFeedbackReceipt] = useState(true);
  const [sendingFeedback, setSendingFeedback] = useState(false);
  const [feedbackHistory, setFeedbackHistory] = useState<CatalogFeedbackRecord[]>([]);
  const [feedbackStatus, setFeedbackStatus] = useState<string | null>(null);

  useEffect(() => {
    if (bot.kind === 'room') return;
    configApi.botScorecard(bot.id, 30).then((r) => setScorecard(r.scorecard)).catch(() => {});
    configApi.botCatalogFeedback(bot.id).then((r) => setFeedbackHistory(r.feedback ?? [])).catch(() => {});
  }, [bot.id, bot.kind]);

  useEffect(() => {
    setUpgradeReplay(null);
    setUpgradeErr(null);
    setPublishOpen(false);
    setPublishCategory(bot.label || 'Productivity');
    setPublishApiKey('');
    setPublishResult(null);
    setFeedbackOpen(false);
    setFeedbackStatus(null);
    if (bot.kind === 'room' || !bot.sourceCatalogSlug) {
      setUpdateCheck(null);
      return;
    }
    configApi.checkCatalogUpdate(bot.id).then((r) => setUpdateCheck(r.update)).catch(() => setUpdateCheck(null));
  }, [bot.id, bot.kind, bot.sourceCatalogSlug, bot.sourceCatalogVersion, bot.label]);

  const sendFeedback = async () => {
    setSendingFeedback(true);
    setFeedbackStatus(null);
    try {
      const res = await configApi.submitCatalogFeedback(bot.id, {
        works: feedbackWorks,
        rating: feedbackRating,
        comment: feedbackComment.trim() || undefined,
        includeReceipt: feedbackReceipt,
        sendRemote: true,
      });
      if (!res.ok || !res.feedback) {
        setFeedbackStatus(res.error || 'Could not submit feedback.');
      } else {
        setFeedbackHistory((prev) => [res.feedback!, ...prev]);
        setFeedbackComment('');
        setFeedbackStatus(
          res.remoteSubmitted
            ? 'Submitted "Worked for me" feedback + Verified Receipt to BotDirectory.'
            : 'Recorded locally in your directory catalog (remote BotDirectory offline or rate-limited).',
        );
        flash('Feedback saved');
      }
    } catch (e) {
      setFeedbackStatus((e as Error).message);
    } finally {
      setSendingFeedback(false);
    }
  };

  const refreshUpdateCheck = async () => {
    setCheckingUpdate(true);
    setUpgradeErr(null);
    try {
      const { update } = await configApi.checkCatalogUpdate(bot.id);
      setUpdateCheck(update);
      if (!update.updateAvailable) flash('Template is up to date');
    } catch (e) {
      setUpgradeErr((e as Error).message);
    } finally {
      setCheckingUpdate(false);
    }
  };

  const runUpgradeReplay = async () => {
    setReplayingUpgrade(true);
    setUpgradeErr(null);
    try {
      const res = await configApi.shadowReplayCatalogUpdate(bot.id, 3);
      if (!res.ok || !res.report) {
        setUpgradeErr(res.error || 'Shadow replay failed');
      } else {
        setUpgradeReplay(res.report);
      }
    } catch (e) {
      setUpgradeErr((e as Error).message);
    } finally {
      setReplayingUpgrade(false);
    }
  };

  const applyUpgrade = async () => {
    setApplyingUpgrade(true);
    setUpgradeErr(null);
    try {
      const res = await configApi.applyCatalogUpdate(bot.id);
      if (!res.ok || !res.bot) {
        setUpgradeErr(res.error || 'Upgrade failed');
      } else {
        useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === res.bot!.id ? res.bot! : b)) }));
        setDraft(draftOf(res.bot));
        setUpgradeReplay(null);
        const { update } = await configApi.checkCatalogUpdate(bot.id);
        setUpdateCheck(update);
        flash(`Upgraded to ${res.applied?.version ?? 'latest'}`);
      }
    } catch (e) {
      setUpgradeErr((e as Error).message);
    } finally {
      setApplyingUpgrade(false);
    }
  };

  const submitPublish = async (mode: 'export' | 'botdirectory') => {
    setPublishing(true);
    setPublishResult(null);
    try {
      const res = await configApi.publishBotToDirectory(bot.id, {
        mode,
        category: publishCategory.trim() || 'Productivity',
        includeReceipt: publishIncludeReceipt,
        ...(mode === 'botdirectory' ? { apiKey: publishApiKey.trim() } : {}),
      });
      if (!res.ok) {
        setPublishResult({ ok: false, error: res.error || 'Publish failed' });
      } else {
        if (mode === 'export' && res.bundle?.botMarkdown && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(res.bundle.botMarkdown).catch(() => {});
        }
        if (mode === 'botdirectory') setPublishApiKey('');
        setPublishResult({
          ok: true,
          prUrl: res.prUrl ?? null,
          filename: res.bundle?.botFilename,
          preview: res.bundle?.botMarkdown?.slice(0, 500),
        });
        flash(mode === 'botdirectory' ? 'Submitted to BotDirectory' : 'Copied bots/*.md to clipboard');
      }
    } catch (e) {
      setPublishResult({ ok: false, error: (e as Error).message });
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div className="cfg-page">
      <section className="cfg-section">
        <div className="cfg-look">
          <BotAvatar shape={draft.avatarShape} color={draft.avatarColor} size={72} />
          <div className="cfg-look__text">
            <div className="cfg-look__name">{draft.name || 'New Bot'}</div>
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setPicker(!picker)} aria-expanded={picker}>
              {picker ? 'Done' : 'Change look'}
            </button>
          </div>
        </div>
        {picker && <LookPicker shape={draft.avatarShape} color={draft.avatarColor} onShape={(s) => put('avatarShape', s)} onColor={(c) => put('avatarColor', c)} />}
      </section>

      <section className="cfg-section cfg-grid">
        <Field label="Name" htmlFor="cfg-name">
          <input id="cfg-name" className="text-input" value={draft.name} maxLength={60} onChange={(e) => put('name', e.target.value)} aria-invalid={!nameOk} />
        </Field>
        <Field label="Label" htmlFor="cfg-label" hint="Shown next to the name, like “Research” or “Inbox”.">
          <input id="cfg-label" className="text-input" value={draft.label} maxLength={80} placeholder="Add a label" onChange={(e) => put('label', e.target.value)} />
        </Field>
      </section>

      <section className="cfg-section">
        <Field label="About" htmlFor="cfg-about">
          <textarea id="cfg-about" className="text-input cfg-textarea" rows={2} value={draft.description} maxLength={1000} placeholder="What is this Bot for?" onChange={(e) => put('description', e.target.value)} />
        </Field>
        <Field label="Instructions" htmlFor="cfg-instructions" hint={`Standing guidance ${draft.name || 'this Bot'} always follows, like tone, priorities or things to avoid. It also learns from chat, skills and memories.`}>
          <textarea id="cfg-instructions" className="text-input cfg-textarea cfg-textarea--tall" rows={7} value={draft.instructions} maxLength={20000} placeholder="e.g. Keep updates to three bullets. Never email anyone outside the team without asking." onChange={(e) => put('instructions', e.target.value)} />
        </Field>
        <Field label="Thinking effort" hint={EFFORT_HINT[draft.effort]}>
          <Segmented label="Thinking effort" value={draft.effort} options={EFFORTS} onChange={(v) => put('effort', v)} />
        </Field>
      </section>

      <div className={`cfg-savebar${dirty ? ' is-dirty' : ''}`}>
        <span className={`cfg-savebar__note${note?.tone === 'error' ? ' is-error' : ''}`} role="status">{note?.text ?? (dirty ? 'Unsaved changes' : '')}</span>
        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!dirty || saving} onClick={() => setDraft(draftOf(bot))}>Discard</button>
        <button type="button" className="cfg-btn cfg-btn--primary" disabled={!dirty || saving || !nameOk} onClick={save}>{saving ? 'Saving…' : 'Save changes'}</button>
      </div>

      <section className="cfg-section">
        <div className="cfg-section__label">Conversation</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">New conversation</div>
              <div className="cfg-row__sub">Clears the chat. Memories, skills and routines stay.</div>
            </div>
            <ConfirmButton className="cfg-btn cfg-btn--secondary" confirmLabel="Start fresh" onConfirm={async () => { await configApi.fresh(bot.id); flash('Started a new conversation'); }}>
              Start new
            </ConfirmButton>
          </div>
          {bot.kind !== 'room' && (
            <>
              <div className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__title">Export portable blueprint (<code>.bot.yaml</code>)</div>
                  <div className="cfg-row__sub">Download persona, skills, policies, and starter routines (all API keys &amp; secrets stripped).</div>
                </div>
                <button
                  type="button"
                  className="cfg-btn cfg-btn--secondary"
                  onClick={async () => {
                    try {
                      const { filename, yaml } = await configApi.exportBlueprint(bot.id);
                      const blob = new Blob([yaml], { type: 'text/yaml;charset=utf-8' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = filename;
                      a.click();
                      setTimeout(() => URL.revokeObjectURL(url), 1000);
                      flash(`Exported ${filename}`);
                    } catch (e) {
                      flash((e as Error).message, 'error');
                    }
                  }}
                >
                  Export .bot.yaml
                </button>
              </div>
              <div className="cfg-row flex-col items-stretch gap-2.5">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="cfg-row__text">
                    <div className="cfg-row__title flex items-center gap-1.5 flex-wrap">
                      <span>Directory contract (<code>bots/*.md</code> + Verified Receipt)</span>
                      {scorecard && (
                        <span className={`wb-pill ${scorecard.healthTier === 'verified' ? 'wb-pill--ok' : scorecard.healthTier === 'degraded' ? 'wb-pill--warn' : ''}`}>
                          {scorecard.healthTier} · {scorecard.completedRuns}/{scorecard.totalRuns} ({scorecard.passRate}%) · ${scorecard.medianCostUsd.toFixed(4)}/run
                        </span>
                      )}
                    </div>
                    <div className="cfg-row__sub">Secret-redacted Markdown compatible with <code>botdirectory.ai</code>, Cursor &amp; Claude Code, with execution telemetry badge.</div>
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                    <button
                      type="button"
                      className="cfg-btn cfg-btn--secondary"
                      onClick={async () => {
                        try {
                          const { bundle } = await configApi.exportBotMarkdown(bot.id, true);
                          const blob = new Blob([bundle.botMarkdown], { type: 'text/markdown;charset=utf-8' });
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement('a');
                          a.href = url;
                          a.download = bundle.botFilename.split('/').pop() || `${bundle.slug}.md`;
                          a.click();
                          setTimeout(() => URL.revokeObjectURL(url), 1000);
                          flash(`Exported ${bundle.botFilename}`);
                        } catch (e) {
                          flash((e as Error).message, 'error');
                        }
                      }}
                    >
                      Export .md
                    </button>
                    <button
                      type="button"
                      className="cfg-btn cfg-btn--secondary"
                      onClick={() => { setFeedbackOpen((v) => !v); setFeedbackStatus(null); }}
                      aria-expanded={feedbackOpen}
                    >
                      {feedbackOpen ? 'Close Rating' : `Worked for me${feedbackHistory.length ? ` (${feedbackHistory.length})` : ''}`}
                    </button>
                    <button
                      type="button"
                      className="cfg-btn cfg-btn--primary"
                      onClick={() => { setPublishOpen((v) => !v); setPublishResult(null); }}
                      aria-expanded={publishOpen}
                    >
                      {publishOpen ? 'Close Publish' : 'Publish to Directory'}
                    </button>
                  </div>
                </div>

                {feedbackOpen && (
                  <div className="cfg-editor" data-testid="catalog-feedback-panel">
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        className={`cfg-btn ${feedbackWorks ? 'cfg-btn--primary' : 'cfg-btn--secondary'}`}
                        onClick={() => setFeedbackWorks(true)}
                      >
                        Worked for me
                      </button>
                      <button
                        type="button"
                        className={`cfg-btn ${!feedbackWorks ? 'cfg-btn--primary' : 'cfg-btn--secondary'}`}
                        onClick={() => setFeedbackWorks(false)}
                      >
                        Needs work
                      </button>
                      <label className="flex items-center gap-1.5 text-xs text-[var(--wb-ink-muted)] ml-auto">
                        <span>Rating</span>
                        <select
                          aria-label="Template rating"
                          className="text-input w-auto h-[28px] py-0 px-2 text-xs"
                          value={feedbackRating}
                          onChange={(e) => setFeedbackRating(Number(e.target.value))}
                        >
                          {[5, 4, 3, 2, 1].map((n) => (
                            <option key={n} value={n}>{n} / 5</option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <input
                      className="text-input text-xs"
                      maxLength={500}
                      placeholder="Optional short note (secrets are automatically redacted)…"
                      aria-label="Feedback note"
                      value={feedbackComment}
                      onChange={(e) => setFeedbackComment(e.target.value)}
                    />
                    <label className="flex items-center gap-2 text-xs text-[var(--wb-ink-muted)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={feedbackReceipt}
                        onChange={(e) => setFeedbackReceipt(e.target.checked)}
                      />
                      <span>Include secret-redacted Verified Run Receipt ({scorecard ? `${scorecard.passRate}% pass rate` : '30d telemetry'})</span>
                    </label>
                    <div className="flex items-center gap-2 flex-wrap">
                      <button type="button" className="cfg-btn cfg-btn--primary" disabled={sendingFeedback} onClick={sendFeedback}>
                        {sendingFeedback ? 'Sending…' : 'Send Feedback'}
                      </button>
                      {feedbackStatus && <span className="text-xs text-[var(--wb-ink-muted)]">{feedbackStatus}</span>}
                    </div>
                    {feedbackHistory.length > 0 && (
                      <div className="text-[11px] text-[var(--wb-ink-subtle)] pt-1 border-t border-[var(--wb-border)]">
                        Latest: {feedbackHistory[0].works ? 'Worked' : 'Needs work'}
                        {feedbackHistory[0].rating ? ` · ${feedbackHistory[0].rating}/5` : ''}
                        {' · '}{feedbackHistory[0].remoteStatus}
                      </div>
                    )}
                  </div>
                )}

                {publishOpen && (
                  <div className="cfg-editor" data-testid="publish-directory-panel">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <label className="block">
                        <span className="text-[11px] font-medium text-[var(--wb-ink-subtle)]">Category</span>
                        <input
                          className="text-input mt-1"
                          value={publishCategory}
                          maxLength={60}
                          onChange={(e) => setPublishCategory(e.target.value)}
                          placeholder="Productivity"
                        />
                      </label>
                      <label className="block">
                        <span className="text-[11px] font-medium text-[var(--wb-ink-subtle)]">botdirectory.ai API Key (optional for direct PR)</span>
                        <input
                          type="password"
                          className="text-input mt-1"
                          value={publishApiKey}
                          onChange={(e) => setPublishApiKey(e.target.value)}
                          placeholder="Leave blank to copy Git-ready .md"
                          autoComplete="off"
                        />
                      </label>
                    </div>
                    <label className="flex items-center gap-2 text-xs text-[var(--wb-ink-muted)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={publishIncludeReceipt}
                        onChange={(e) => setPublishIncludeReceipt(e.target.checked)}
                      />
                      <span>Attach secret-redacted Verified Run Receipt ({scorecard ? `${scorecard.passRate}% pass rate` : '30-day telemetry'})</span>
                    </label>
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        className="cfg-btn cfg-btn--secondary"
                        disabled={publishing}
                        onClick={() => submitPublish('export')}
                      >
                        {publishing ? 'Preparing…' : 'Copy Git-ready bots/*.md'}
                      </button>
                      <button
                        type="button"
                        className="cfg-btn cfg-btn--primary"
                        disabled={publishing || !publishApiKey.trim()}
                        onClick={() => submitPublish('botdirectory')}
                        title={!publishApiKey.trim() ? 'Enter a botdirectory.ai API key to open a PR directly' : 'Submit PR to botdirectory.ai'}
                      >
                        {publishing ? 'Submitting…' : 'Submit PR to BotDirectory'}
                      </button>
                    </div>
                    {publishResult && (
                      <div className={`text-xs rounded-md p-2 border ${publishResult.ok ? 'border-[var(--wb-border)] bg-[var(--wb-surface-2)]' : 'border-red-500/40 bg-red-500/10 text-red-400'}`}>
                        {publishResult.error ? (
                          <div>{publishResult.error}</div>
                        ) : (
                          <div className="space-y-1">
                            <div className="font-medium text-[var(--wb-ink)]">
                              {publishResult.prUrl ? (
                                <>Published! PR: <a className="underline" href={publishResult.prUrl} target="_blank" rel="noreferrer">{publishResult.prUrl}</a></>
                              ) : (
                                <>Ready: <code>{publishResult.filename}</code> (copied to clipboard)</>
                              )}
                            </div>
                            {publishResult.preview && (
                              <pre className="text-[11px] font-mono whitespace-pre-wrap text-[var(--wb-ink-muted)] max-h-32 overflow-auto">{publishResult.preview}</pre>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {bot.sourceCatalogSlug && (
                <div className="cfg-row flex-col items-stretch gap-2.5" data-testid="catalog-update-row">
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div className="cfg-row__text">
                      <div className="cfg-row__title flex items-center gap-1.5 flex-wrap">
                        <span>Upstream template (<code>{bot.sourceCatalogSlug}</code>)</span>
                        {updateCheck?.updateAvailable ? (
                          <span className="wb-pill wb-pill--warn">Update available</span>
                        ) : updateCheck?.missingFromCatalog ? (
                          <span className="wb-pill">Not in local cache</span>
                        ) : updateCheck ? (
                          <span className="wb-pill wb-pill--ok">Up to date</span>
                        ) : null}
                        {updateCheck?.lint && updateCheck.lint.severity !== 'clean' && (
                          <span className="wb-pill wb-pill--warn">Lint: {updateCheck.lint.severity}</span>
                        )}
                      </div>
                      <div className="cfg-row__sub">
                        Installed: <code>{bot.sourceCatalogVersion || 'legacy'}</code>
                        {updateCheck?.upstreamVersion && updateCheck.updateAvailable && (
                          <> → Upstream: <code>{updateCheck.upstreamVersion}</code></>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                      <button type="button" className="cfg-btn cfg-btn--secondary" disabled={checkingUpdate} onClick={refreshUpdateCheck}>
                        {checkingUpdate ? 'Checking…' : 'Check updates'}
                      </button>
                      {updateCheck?.updateAvailable && (
                        <>
                          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={replayingUpgrade} onClick={runUpgradeReplay}>
                            {replayingUpgrade ? 'Replaying…' : 'Shadow Replay Diff'}
                          </button>
                          <button type="button" className="cfg-btn cfg-btn--primary" disabled={applyingUpgrade} onClick={applyUpgrade}>
                            {applyingUpgrade ? 'Applying…' : 'Apply upgrade'}
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {updateCheck?.updateAvailable && updateCheck.diff && (
                    <div className="text-xs rounded-md p-2.5 border border-[var(--wb-border)] bg-[var(--wb-surface-2)] space-y-1.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {updateCheck.diff.instructionsChanged && <span className="wb-pill">Instructions updated</span>}
                        {updateCheck.diff.skillsAdded.length > 0 && <span className="wb-pill wb-pill--ok">+{updateCheck.diff.skillsAdded.length} skill(s)</span>}
                        {updateCheck.diff.skillsUpdated.length > 0 && <span className="wb-pill">~{updateCheck.diff.skillsUpdated.length} skill(s)</span>}
                        {updateCheck.diff.routinesAdded.length > 0 && <span className="wb-pill wb-pill--warn">+{updateCheck.diff.routinesAdded.length} routine(s) (dry-run staged)</span>}
                        {updateCheck.diff.toolsAdded.length > 0 && <span className="wb-pill">+{updateCheck.diff.toolsAdded.join(', ')}</span>}
                      </div>
                      {updateCheck.diff.instructionsChanged && (
                        <div className="text-[11px] text-[var(--wb-ink-muted)] font-mono whitespace-pre-wrap max-h-24 overflow-auto">
                          {updateCheck.diff.upstreamInstructionsPreview}
                        </div>
                      )}
                    </div>
                  )}

                  {upgradeErr && <div className="cfg-error text-xs">{upgradeErr}</div>}

                  {upgradeReplay && (
                    <div className="text-xs rounded-md p-2.5 border border-[var(--wb-border)] bg-[var(--wb-surface-2)] space-y-1.5" data-testid="upgrade-shadow-replay">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-[var(--wb-ink)]">Shadow Replay (Eval Twin)</span>
                        <span className={`wb-pill ${upgradeReplay.overallVerdict === 'pass' ? 'wb-pill--ok' : upgradeReplay.overallVerdict === 'regression' ? 'wb-pill--warn' : ''}`}>
                          {upgradeReplay.overallVerdict}
                        </span>
                        <span className="text-[var(--wb-ink-muted)]">
                          {upgradeReplay.replayedTurns} turn(s) · Δ${upgradeReplay.totalCostDeltaUsd.toFixed(4)}
                        </span>
                      </div>
                      {upgradeReplay.replayedTurns === 0 ? (
                        <div className="text-[var(--wb-ink-muted)]">No prior completed DVR turns yet — safe to apply directly (routines remain dry-run gated).</div>
                      ) : (
                        upgradeReplay.turns.map((t) => (
                          <div key={t.sourceRunId} className="text-[11px] text-[var(--wb-ink-muted)] flex items-center gap-2 flex-wrap">
                            <code>{t.sourceRunId.slice(0, 10)}</code>
                            <span className="wb-pill">{t.verdict}</span>
                            {t.toolsAdded.length > 0 && <span>+{t.toolsAdded.join(', ')}</span>}
                            {t.toolsRemoved.length > 0 && <span>-{t.toolsRemoved.join(', ')}</span>}
                            <span>Δ${t.costDeltaUsd.toFixed(4)}</span>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
          {!bot.isPrimary && bot.kind !== 'room' && (
            <div className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">Make primary</div>
                <div className="cfg-row__sub">Your go-to Bot. It reaches out first and keeps the others on track.</div>
              </div>
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => configApi.makePrimary(bot.id).then(() => flash(`${bot.name} is now your primary Bot`)).catch((e) => flash(e.message, 'error'))}>Make primary</button>
            </div>
          )}
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Danger zone</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Delete {bot.name}</div>
              <div className="cfg-row__sub">{bot.isPrimary ? 'Make another Bot primary first.' : 'Removes its chat, memories, skills and routines for good.'}</div>
            </div>
            <ConfirmButton
              disabled={bot.isPrimary}
              confirmLabel={`Delete ${bot.name}`}
              onConfirm={async () => {
                try {
                  await configApi.deleteBot(bot.id);
                  onClose();
                  const st = useStore.getState();
                  st.set({ bots: st.bots.filter((b) => b.id !== bot.id) });
                  st.loadBots().catch(() => {});
                } catch (e) { flash((e as Error).message, 'error'); }
              }}
            >
              Delete…
            </ConfirmButton>
          </div>
        </div>
      </section>
    </div>
  );
}

const SHAPE_ROWS = [PICKER_SHAPES.slice(0, 7), PICKER_SHAPES.slice(7)];

function LookPicker({ shape, color, onShape, onColor }: { shape: AvatarShape; color: AvatarColor; onShape: (s: AvatarShape) => void; onColor: (c: AvatarColor) => void }) {
  return (
    <div className="cfg-picker">
      <div className="shape-grid" role="radiogroup" aria-label="Character shape">
        {SHAPE_ROWS.map((row, i) => (
          <div key={i} className="shape-grid__row">
            {row.map((s) => (
              <button key={s} type="button" role="radio" aria-checked={shape === s} aria-label={s} className="shape-cell" onClick={() => onShape(s)}>
                <BotAvatar shape={s} color={color} size={34} ring={shape === s} />
              </button>
            ))}
          </div>
        ))}
      </div>
      <div className="swatches" role="radiogroup" aria-label="Character color">
        <div className="swatches__row">
          {COLOR_ORDER.map((c) => (
            <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c} className="swatch-cell" onClick={() => onColor(c)}>
              <span className={`swatch${color === c ? ' is-selected' : ''}`} style={{ background: palette(c).fill }} />
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
