import { useEffect, useMemo, useState } from 'react';
import type { Bot, Routine } from '@shared/types';
import { configApi } from '../../../lib/configApi';
import { getLocalTimezone, getTimezoneOptions } from '../../../lib/timezones';
import { useStore } from '../../../store';
import { Icon } from '../../Icon';
import { Glyph } from '../glyphs';
import { ConfirmButton, Field, Switch, nextRunLabel } from '../ui';

const SCHEDULE_PRESETS = [
  { label: 'Every hour', cron: '0 * * * *' },
  { label: 'Daily 9am', cron: '0 9 * * *' },
  { label: 'Weekdays 8am', cron: '0 8 * * 1-5' },
  { label: 'Weekly Mon 9am', cron: '0 9 * * 1' },
];


export function RoutinesTab({ bot, routines }: { bot: Bot; routines: Routine[] | undefined }) {
  const [flash, setFlash] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const say = (t: string) => { setFlash(t); setTimeout(() => setFlash(null), 2200); };

  return (
    <div className="cfg-page">
      <div className="cfg-page__head">
        <div>
          <div className="cfg-page__title">Routines</div>
          <div className="cfg-page__sub">Recurring jobs {bot.name} runs on a schedule. Create or edit schedules here, or ask in chat.</div>
        </div>
        <div className="flex items-center gap-2">
          {flash && <span className="cfg-savebar__note" role="status">{flash}</span>}
          {bot.kind !== 'room' && editing !== 'new' && (
            <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => setEditing('new')}>
              <Icon name="plus" size={12} /> New routine
            </button>
          )}
        </div>
      </div>

      {editing === 'new' && (
        <RoutineEditor
          botId={bot.id}
          onDone={(saved) => {
            setEditing(null);
            if (saved) say('Routine created');
          }}
        />
      )}

      {!routines ? <div className="cfg-empty">Loading…</div> : routines.length === 0 && editing !== 'new' ? (
        <div className="cfg-empty">No routines yet. Click “New routine” above or ask {bot.name} in chat.</div>
      ) : (
        <div className="cfg-list">
          {routines.map((r) => editing === r.id ? (
            <RoutineEditor
              key={r.id}
              botId={bot.id}
              routine={r}
              onDone={(saved) => {
                setEditing(null);
                if (saved) say('Routine updated');
              }}
            />
          ) : (
            <RoutineItem key={r.id} r={r} onEdit={() => setEditing(r.id)} onFlash={say} />
          ))}
        </div>
      )}
    </div>
  );
}

function RoutineEditor({ botId, routine, onDone }: { botId: string; routine?: Routine; onDone: (saved?: boolean) => void }) {
  const isEvent = Boolean(routine?.schedule.startsWith('event:'));
  const defaultTz = useMemo(() => routine?.timezone || getLocalTimezone(), [routine?.timezone]);
  const tzOptions = useMemo(() => getTimezoneOptions(defaultTz), [defaultTz]);

  const [name, setName] = useState(routine?.name ?? '');
  const [schedule, setSchedule] = useState(routine?.schedule ?? '0 9 * * 1-5');
  const [timezone, setTimezone] = useState(defaultTz);
  const [prompt, setPrompt] = useState(routine?.prompt ?? '');
  const [enabled, setEnabled] = useState(routine ? routine.enabled : true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSave = Boolean(name.trim() && prompt.trim() && (isEvent || schedule.trim()) && !busy);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      if (routine) {
        await configApi.updateRoutine(routine.id, {
          name: name.trim(),
          prompt: prompt.trim(),
          ...(isEvent ? {} : { schedule: schedule.trim() }),
          timezone,
          enabled,
        });
      } else {
        await configApi.createRoutine(botId, {
          name: name.trim(),
          prompt: prompt.trim(),
          schedule: schedule.trim(),
          timezone,
          enabled,
        });
      }
      await useStore.getState().loadRoutines(botId).catch(() => {});
      onDone(true);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <form className="cfg-editor" onSubmit={save}>
      <Field label="Name" htmlFor="cfg-rtn-name">
        <input
          id="cfg-rtn-name"
          className="text-input"
          placeholder="e.g. Morning briefing"
          value={name}
          maxLength={120}
          onChange={(e) => setName(e.target.value)}
          autoFocus
        />
      </Field>

      <Field
        label="Schedule (cron)"
        htmlFor="cfg-rtn-cron"
        hint={isEvent ? 'Event-triggered routine schedule cannot be edited.' : 'Standard 5-field cron expression, or pick a preset below.'}
      >
        {!isEvent && (
          <div className="flex flex-wrap gap-1.5 mb-1">
            {SCHEDULE_PRESETS.map((p) => (
              <button
                key={p.cron}
                type="button"
                className={`wb-pill cursor-pointer ${schedule.trim() === p.cron ? 'font-semibold' : ''}`}
                onClick={() => setSchedule(p.cron)}
              >
                {p.label}
              </button>
            ))}
          </div>
        )}
        <input
          id="cfg-rtn-cron"
          className="text-input font-mono"
          placeholder="0 9 * * 1-5"
          value={schedule}
          maxLength={120}
          disabled={isEvent}
          onChange={(e) => setSchedule(e.target.value)}
        />
      </Field>

      <Field label="Timezone" htmlFor="cfg-rtn-tz">
        <select
          id="cfg-rtn-tz"
          className="text-input"
          value={timezone}
          onChange={(e) => setTimezone(e.target.value)}
        >
          {tzOptions.map((tz) => (
            <option key={tz} value={tz}>{tz}</option>
          ))}
        </select>
      </Field>

      <Field label="Prompt" htmlFor="cfg-rtn-prompt">
        <textarea
          id="cfg-rtn-prompt"
          className="text-input cfg-textarea"
          rows={3}
          placeholder="What should the Bot do when this routine runs?"
          value={prompt}
          maxLength={8000}
          onChange={(e) => setPrompt(e.target.value)}
        />
      </Field>

      <div className="flex items-center justify-between pt-1">
        <span className="text-xs text-[var(--wb-ink-muted)]">Enabled</span>
        <Switch on={enabled} onChange={setEnabled} label="Routine enabled" />
      </div>

      {error && <div className="cfg-error">{error}</div>}
      <div className="cfg-editor__actions">
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => onDone(false)}>Cancel</button>
        <button type="submit" className="cfg-btn cfg-btn--primary" disabled={!canSave}>
          {busy ? 'Saving…' : routine ? 'Save routine' : 'Create routine'}
        </button>
      </div>
    </form>
  );
}

function RoutineItem({ r, onEdit, onFlash }: { r: Routine; onEdit: () => void; onFlash: (t: string) => void }) {
  const [enabled, setEnabled] = useState(r.enabled);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => setEnabled(r.enabled), [r.enabled]);

  const lifecycle = r.lifecycleState ?? (enabled ? 'active' : 'paused');
  const isDryRunPending = lifecycle === 'dry_run_pending';
  const isBroken = lifecycle === 'circuit_broken';

  const toggle = async (v: boolean) => {
    setEnabled(v);
    try {
      await configApi.setRoutine(r.id, v);
      onFlash(v ? 'Resumed' : 'Paused');
    } catch (e) {
      setEnabled(!v);
      onFlash((e as Error).message);
    }
  };

  const runDry = async () => {
    setBusy('dry');
    try {
      await configApi.dryRunRoutine(r.id);
      onFlash('Supervised dry-run started (check chat)');
    } catch (e) {
      onFlash((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const activate = async () => {
    setBusy('activate');
    try {
      await configApi.activateRoutine(r.id, false);
      setEnabled(true);
      await useStore.getState().loadRoutines(r.botId).catch(() => {});
      onFlash('Routine activated');
    } catch (e) {
      onFlash((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const selfHeal = async () => {
    setBusy('heal');
    try {
      await configApi.selfHealRoutine(r.id);
      onFlash('Director Self-Heal dispatched');
    } catch (e) {
      onFlash((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="cfg-item cfg-item--routine">
      <span className="cfg-item__icon"><Icon name="clock" size={14} /></span>
      <div className="cfg-item__text">
        <div className="cfg-item__title flex items-center gap-1.5 flex-wrap">
          <span>{r.name}</span>
          {isDryRunPending && <span className="wb-pill wb-pill--warn">Dry-Run Required</span>}
          {isBroken && <span className="wb-pill wb-pill--warn">Circuit Broken ({r.consecutiveFailures ?? 3} fails)</span>}
          {!isDryRunPending && !isBroken && enabled && <span className="wb-pill wb-pill--ok">Active</span>}
        </div>
        <div className="cfg-item__sub">
          {enabled
            ? [r.description || r.schedule, nextRunLabel(r.nextRunAt, r.timezone)].filter(Boolean).join(' · ')
            : isDryRunPending
              ? `Paused until dry-run verified · ${r.description || r.schedule}`
              : isBroken
                ? `Auto-paused after failures · ${r.lastError || 'inspect error'}`
                : 'Paused'}
        </div>
        <div className="cfg-item__prompt">{r.prompt}</div>
        <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
          <button type="button" className="cfg-btn cfg-btn--secondary text-[11px]" disabled={busy !== null} onClick={runDry}>
            {busy === 'dry' ? 'Running…' : 'Run Dry-Run'}
          </button>
          {(isDryRunPending || isBroken) && (
            <button type="button" className="cfg-btn cfg-btn--primary text-[11px]" disabled={busy !== null} onClick={activate}>
              {busy === 'activate' ? 'Activating…' : 'Activate'}
            </button>
          )}
          {isBroken && (
            <button type="button" className="cfg-btn cfg-btn--secondary text-[11px]" disabled={busy !== null} onClick={selfHeal}>
              {busy === 'heal' ? 'Healing…' : 'Self-Heal with Director'}
            </button>
          )}
        </div>
      </div>
      <div className="cfg-item__actions">
        <button type="button" className="cfg-icon-btn" title="Edit" aria-label={`Edit ${r.name}`} onClick={onEdit}>
          <Icon name="edit" size={14} />
        </button>
        <button type="button" className="cfg-icon-btn" title="Run now" aria-label={`Run ${r.name} now`} onClick={() => configApi.runRoutine(r.id).then(() => onFlash('Running now')).catch((e) => onFlash(e.message))}>
          <Glyph name="play" size={13} />
        </button>
        <ConfirmButton className="cfg-icon-btn" title="Delete" ariaLabel={`Delete routine ${r.name}`} onConfirm={() => configApi.deleteRoutine(r.id).then(() => onFlash('Deleted'))}><Glyph name="trash" size={14} /></ConfirmButton>
        <Switch on={enabled} onChange={toggle} label={`${r.name} ${enabled ? 'on' : 'paused'}`} />
      </div>
    </div>
  );
}

