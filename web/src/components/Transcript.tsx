import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import type { Bot, CitationAuditBadge, LiveState, MessageBody, Row, ToolCallBody } from '@shared/types';
import { BotAvatar, BotAvatarFor } from '../avatar/BotAvatar';
import { isWaitingForYou } from '../lib/phrases';
import { clock, dividerLabel, duration } from '../lib/time';
import { useStore } from '../store';
import { ThinkingBlock } from './ActivityLine';
import { CardRow } from './cards/Cards';
import { Icon } from './Icon';
import { Markdown } from './Markdown';

type Item =
  | { kind: 'divider'; key: string; ts: number }
  | { kind: 'group'; key: string; side: 'left' | 'right'; from?: MessageBody['from']; rows: Row[] }
  | { kind: 'steps'; key: string; rows: Row[]; /** Row timestamps just before and just after the run of steps. */ startTs: number | null; endTs: number | null }
  | { kind: 'row'; key: string; row: Row };

const DIVIDER_GAP = 60 * 60 * 1000;
const GROUP_GAP = 5 * 60 * 1000;

/** Turns rows into render items: date dividers, grouped bubbles, collapsed tool-call steps, cards, events. */
function buildItems(rows: Row[]): Item[] {
  const items: Item[] = [];
  let prevTs = 0;
  for (const row of rows) {
    if (!prevTs || row.createdAt - prevTs > DIVIDER_GAP) items.push({ kind: 'divider', key: `d${row.seq}`, ts: row.createdAt });
    const before = prevTs;
    prevTs = row.createdAt;
    const last = items[items.length - 1];
    const b = row.body;
    if (b.type === 'tool-call') {
      if (last?.kind === 'steps') last.rows.push(row);
      else items.push({ kind: 'steps', key: `s${row.seq}`, rows: [row], startTs: before || null, endTs: null });
      continue;
    }
    if (last?.kind === 'steps' && last.endTs === null) last.endTs = row.createdAt;
    if (b.type === 'message') {
      if (!b.text && !b.streaming) continue;
      const side = b.role === 'user' && (!b.from || b.from.kind === 'voice') ? 'right' : 'left';
      const sender = b.from ? `${b.from.kind}:${b.from.id}` : b.role;
      const lastRow = last?.kind === 'group' ? last.rows[last.rows.length - 1] : null;
      const lastBody = lastRow?.body as MessageBody | undefined;
      const lastSender = lastBody ? (lastBody.from ? `${lastBody.from.kind}:${lastBody.from.id}` : lastBody.role) : null;
      if (last?.kind === 'group' && lastSender === sender && row.createdAt - lastRow!.createdAt < GROUP_GAP) last.rows.push(row);
      else items.push({ kind: 'group', key: `g${row.seq}`, side, from: b.from, rows: [row] });
      continue;
    }
    items.push({ kind: 'row', key: `r${row.seq}`, row });
  }
  return items;
}

function cornerClass(i: number, n: number) {
  if (n < 2) return '';
  if (i === 0) return ' is-first';
  if (i === n - 1) return ' is-last';
  return ' is-mid';
}

function CitationAuditStrip({ badges }: { badges: CitationAuditBadge[] }) {
  return (
    <div className="flex flex-wrap gap-1.5 mt-2 pt-2 border-t border-[var(--wb-border)]" aria-label="Citation verification audit">
      {badges.map((c, i) => {
        const label = c.canonical || c.raw;
        const safeUrl = c.canliiUrl && /^https?:\/\//i.test(c.canliiUrl) ? c.canliiUrl : null;
        if (c.status === 'verified_full_text') {
          return safeUrl ? (
            <a
              key={`${label}-${i}`}
              href={safeUrl}
              target="_blank"
              rel="noreferrer noopener"
              title={c.note || `Verified on CanLII (${c.court || 'Full text'})`}
              className="wb-pill wb-pill--ok no-underline hover:underline"
            >
              <span>{label}</span>
              <ExternalLink size={10} />
            </a>
          ) : (
            <span key={`${label}-${i}`} className="wb-pill wb-pill--ok" title={c.note || 'Verified full text'}>
              {label} · Verified
            </span>
          );
        }
        if (c.status === 'metadata_only') {
          return safeUrl ? (
            <a
              key={`${label}-${i}`}
              href={safeUrl}
              target="_blank"
              rel="noreferrer noopener"
              title={c.note || 'Metadata only — upload official CanLII PDF to verify quotes'}
              className="wb-pill wb-pill--warn no-underline hover:underline"
            >
              <span>{label} · METADATA ONLY</span>
              <ExternalLink size={10} />
            </a>
          ) : (
            <span
              key={`${label}-${i}`}
              className="wb-pill wb-pill--warn"
              title={c.note || 'Metadata only — upload official CanLII PDF to verify quotes'}
            >
              {label} · METADATA ONLY
            </span>
          );
        }
        if (c.status === 'caution') {
          return (
            <span key={`${label}-${i}`} className="wb-pill wb-pill--warn" title={c.note || 'Negative/cautionary judicial treatment'}>
              {label} · CAUTION
            </span>
          );
        }
        if (c.status === 'overturned') {
          return (
            <span key={`${label}-${i}`} className="wb-pill wb-pill--danger" title={c.note || 'Overturned authority — do not rely'}>
              {label} · OVERTURNED
            </span>
          );
        }
        return (
          <span
            key={`${label}-${i}`}
            className="wb-pill wb-pill--danger"
            title={c.note || 'Not verified in matter citation store — do not cite without independent check'}
          >
            {label} · UNVERIFIED — DO NOT CITE
          </span>
        );
      })}
    </div>
  );
}

const Bubble = memo(function Bubble({ row, side, pos, highlighted }: { row: Row; side: 'left' | 'right'; pos: string; highlighted?: boolean }) {
  const b = row.body as MessageBody;
  return (
    <div className={`bubble-wrap is-${side}${highlighted ? ' is-search-hit' : ''}`} data-seq={row.seq}>
      <div className={`bubble is-${side === 'right' ? 'user' : 'agent'}${pos}${b.streaming ? ' is-streaming' : ''}`}>
        {side === 'right' ? <div className="bubble__plain">{b.text}</div> : <Markdown text={b.text || ' '} />}
        {side === 'left' && b.citationAudit && b.citationAudit.length > 0 && (
          <CitationAuditStrip badges={b.citationAudit} />
        )}
        {b.citations && b.citations.length > 0 && (
          <div className="bubble__cites">
            {b.citations.filter((c) => /^https?:\/\//i.test(c.url)).slice(0, 6).map((c, i) => {
              let host = c.url;
              try { host = new URL(c.url).hostname.replace(/^www\./, ''); } catch { /* keep */ }
              return <a key={i} className="cite-chip" href={c.url} target="_blank" rel="noreferrer noopener" title={c.title ?? c.url}>{host}</a>;
            })}
          </div>
        )}
      </div>
      <span className="bubble__time">{clock(row.createdAt)}</span>
    </div>
  );
});

function SenderLabel({ from }: { from: NonNullable<MessageBody['from']> }) {
  const bot = useStore((s) => (from.kind === 'bot' ? s.bots.find((b) => b.id === from.id) : undefined));
  return (
    <div className="sender-label">
      {bot ? <BotAvatarFor bot={bot} size={16} /> : from.kind === 'routine' ? <Icon name="clock" size={12} opacity={0.56} /> : from.kind === 'voice' ? <Icon name="voice_a" size={12} opacity={0.56} /> : <BotAvatar shape="blob" color="gray" size={16} />}
      <span>{from.kind === 'routine' ? `Routine · ${from.name}` : from.kind === 'voice' ? 'Asked on a voice call' : `From ${from.name}`}</span>
    </div>
  );
}

const MAX_WORK_MS = 12 * 60 * 60 * 1000;

/** How long a finished run of steps took, from the row before it to the row after it. */
function workedMs(item: Extract<Item, { kind: 'steps' }>): number | null {
  const end = item.endTs ?? item.rows[item.rows.length - 1].createdAt;
  if (!item.startTs) return null;
  const ms = end - item.startTs;
  return ms >= 1000 && ms < MAX_WORK_MS ? ms : null;
}

function argsText(args: unknown): string | null {
  if (args === undefined || args === null) return null;
  if (typeof args === 'string') return args.trim() ? args.slice(0, 2000) : null;
  if (typeof args === 'object' && Object.keys(args as object).length === 0) return null;
  try {
    const text = JSON.stringify(args, null, 2);
    return text.length > 2000 ? `${text.slice(0, 2000)}\n…` : text;
  } catch { return null; }
}

const STEP_NOTE: Partial<Record<ToolCallBody['status'], string>> = {
  error: 'Failed', denied: 'Not allowed', 'awaiting-approval': 'Waiting for your OK',
};

const StepRow = memo(function StepRow({ call, seq, highlighted }: { call: ToolCallBody; seq: number; highlighted?: boolean }) {
  const [open, setOpen] = useState(false);
  const args = argsText(call.args);
  const note = STEP_NOTE[call.status];
  const body = (
    <>
      <span className="step__mark" aria-hidden>{call.status === 'running' ? <span className="step__spin" /> : <span className="step__dot" />}</span>
      <span className="step__label">{call.label || call.name}</span>
      {call.summary && <span className="step__summary">{call.summary}</span>}
      {note && <span className="step__note">{note}</span>}
    </>
  );
  return (
    <li className={`step is-${call.status}${highlighted ? ' is-search-hit' : ''}`} data-seq={seq}>
      {args ? (
        <button type="button" className="step__row is-clickable" onClick={() => setOpen(!open)} aria-expanded={open} title={open ? 'Hide details' : 'Show details'}>{body}</button>
      ) : <div className="step__row">{body}</div>}
      {open && args && <pre className="step__args">{args}</pre>}
      {call.screenshot && <img className="step__shot" src={call.screenshot} alt="" />}
    </li>
  );
});

/**
 * A run of tool calls, folded into one chip. While the turn runs it shows what the bot is doing right
 * now and the step count; afterwards it reads "Worked for 2m 10s · 7 steps". Click to see every step.
 */
const Steps = memo(function Steps({ item, active, open: unfinished, extra, highlightSeq, expandForSeq }: {
  item: Extract<Item, { kind: 'steps' }>;
  /** The bot is working on this run of steps right now. */
  active: boolean;
  /** The turn this run belongs to has not ended (it may be paused, waiting for the person). */
  open: boolean;
  /** Steps the server has counted that have no row yet. */
  extra: number;
  highlightSeq?: number | null;
  expandForSeq?: number | null;
}) {
  const [open, setOpen] = useState(false);
  const calls = item.rows.map((r) => r.body as ToolCallBody);
  const hasSearchTarget = expandForSeq != null && item.rows.some((r) => r.seq === expandForSeq);
  useLayoutEffect(() => {
    if (hasSearchTarget) setOpen(true);
  }, [hasSearchTarget]);
  const n = calls.length + (unfinished ? extra : 0);
  const count = `${n} ${n === 1 ? 'step' : 'steps'}`;
  const current = [...calls].reverse().find((c) => c.status === 'running') ?? calls[calls.length - 1];
  const worked = unfinished ? null : workedMs(item);
  const flag = calls.some((c) => c.status === 'awaiting-approval') ? 'waiting' : calls.some((c) => c.status === 'error' || c.status === 'denied') ? 'problem' : null;
  return (
    <div className={`steps${open ? ' is-open' : ''}${active ? ' is-active' : ''}`} data-seq={item.rows[0]?.seq}>
      <button type="button" className="steps__toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        {active ? (
          <>
            <span className="step__spin" aria-hidden />
            <span className="steps__now" key={current.callId}>{current.label || current.name}</span>
            <span className="steps__sep" aria-hidden>·</span>
          </>
        ) : (
          <>
            {flag && <span className={`steps__flag is-${flag}`} title={flag === 'waiting' ? 'A step is waiting for your OK' : 'A step did not finish'} />}
            {worked !== null && <><span className="steps__worked">Worked for {duration(worked)}</span><span className="steps__sep" aria-hidden>·</span></>}
          </>
        )}
        <span className="steps__count">{count}</span>
        <Icon name="chev_right" size={10} opacity={0.66} className="steps__chev" />
      </button>
      {open && <ul className="steps__list">{item.rows.map((r) => <StepRow key={r.seq} call={r.body as ToolCallBody} seq={r.seq} highlighted={highlightSeq === r.seq} />)}</ul>}
    </div>
  );
});

const SystemRow = memo(function SystemRow({ row, highlighted }: { row: Row; highlighted?: boolean }) {
  const b = row.body;
  if (b.type === 'event') return <div className={`system-event${highlighted ? ' is-search-hit' : ''}`} data-seq={row.seq}>{b.text}</div>;
  if (b.type === 'notice') return <div className={`notice is-${b.tone ?? 'info'}${highlighted ? ' is-search-hit' : ''}`} data-seq={row.seq}>{b.text}</div>;
  if (b.type === 'card') return <div className={highlighted ? 'is-search-hit' : undefined} data-seq={row.seq}><CardRow row={row} /></div>;
  return null;
});

interface Props { bot: Bot; rows: Row[]; live: LiveState | undefined; loaded: boolean }

export function Transcript({ bot, rows, live, loaded }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadingOlderForJump, setLoadingOlderForJump] = useState(false);
  const [highlightSeq, setHighlightSeq] = useState<number | null>(null);
  const [jumpNotice, setJumpNotice] = useState<string | null>(null);
  const transcript = useStore((s) => s.transcripts[bot.id]);
  const hasMore = !!transcript?.hasMore;
  const loadOlderRows = useStore((s) => s.loadOlderRows);
  const jumpToSeq = useStore((s) => s.jumpToSeq);
  const setStore = useStore((s) => s.set);
  const items = useMemo(() => buildItems(rows), [rows]);
  const pendingJumpSeq =
    jumpToSeq?.botId === bot.id &&
    (jumpToSeq.generation === undefined || jumpToSeq.generation === transcript?.generation)
      ? jumpToSeq.seq
      : null;

  const running = !!live?.isRunning;
  const waiting = isWaitingForYou(live);
  const last = rows[rows.length - 1];
  const streamingNow = last?.body.type === 'message' && last.body.role === 'assistant' && !!last.body.streaming;
  const showActivity = (running && !streamingNow) || waiting;

  // The chip that is still growing: the last thing in the transcript while the turn runs.
  const lastItem = items[items.length - 1];
  const openKey = (running || waiting) && lastItem?.kind === 'steps' ? lastItem.key : null;
  const activeKey = running && !waiting ? openKey : null;
  // `live.steps` counts the whole turn; anything beyond the rows we hold for this turn has no row yet.
  const turnSteps = useMemo(() => {
    let n = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      const b = rows[i].body;
      if (b.type === 'message' && b.role === 'user') break;
      if (b.type === 'tool-call') n++;
    }
    return n;
  }, [rows]);
  const serverSteps = running ? live?.steps ?? 0 : 0;
  const extraSteps = Math.max(0, serverSteps - turnSteps);

  // Keep pinned to the bottom while new content arrives, unless the user scrolled up or we're jumping to a search hit.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (useStore.getState().jumpToSeq?.botId === bot.id) {
      stick.current = false;
      return;
    }
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [rows, showActivity, bot.id]);
  // Jump to bottom when switching bots (unless jumping to a search hit for this bot).
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (useStore.getState().jumpToSeq?.botId === bot.id) {
      stick.current = false;
      return;
    }
    stick.current = true;
    if (el) el.scrollTop = el.scrollHeight;
  }, [bot.id]);

  // Clear highlight ring after ~3s.
  useEffect(() => {
    if (highlightSeq === null) return;
    const t = setTimeout(() => setHighlightSeq(null), 3000);
    return () => clearTimeout(t);
  }, [highlightSeq]);

  // Clear transient jump notice after 4s.
  useEffect(() => {
    if (!jumpNotice) return;
    const t = setTimeout(() => setJumpNotice(null), 4000);
    return () => clearTimeout(t);
  }, [jumpNotice]);

  // Handle jumping to a search hit row (`jumpToSeq`).
  useEffect(() => {
    if (!jumpToSeq || jumpToSeq.botId !== bot.id) return;
    if (!transcript?.loaded) return;

    if (jumpToSeq.generation !== undefined && jumpToSeq.generation !== transcript.generation) {
      stick.current = false;
      setStore({ jumpToSeq: null });
      setJumpNotice('Message is from an archived conversation.');
      return;
    }

    const targetRow = transcript.bySeq[jumpToSeq.seq];
    if (targetRow) {
      stick.current = false;
      const targetSeq = jumpToSeq.seq;
      const raf = requestAnimationFrame(() => {
        const el = scrollRef.current?.querySelector<HTMLElement>(`[data-seq="${targetSeq}"]`);
        if (el) {
          el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          setHighlightSeq(targetSeq);
        } else {
          setJumpNotice('Message is not visible in this transcript.');
        }
        setStore({ jumpToSeq: null });
      });
      return () => cancelAnimationFrame(raf);
    }

    if (transcript.hasMore) {
      if (loadingOlderForJump) return;
      const loadedPages = Math.ceil(Object.keys(transcript.bySeq).length / 200);
      if (loadedPages >= 25) {
        setStore({ jumpToSeq: null });
        setJumpNotice('Message is too far back to load automatically.');
        return;
      }
      setLoadingOlderForJump(true);
      stick.current = false;
      const targetBotId = bot.id;
      loadOlderRows(targetBotId)
        .then((count) => {
          if (useStore.getState().selectedBotId !== targetBotId) return;
          if (count === 0) {
            setStore({ jumpToSeq: null });
            setJumpNotice('Message could not be located in transcript.');
          }
        })
        .catch(() => {
          if (useStore.getState().selectedBotId !== targetBotId) return;
          setStore({ jumpToSeq: null });
          setJumpNotice('Failed to load earlier messages.');
        })
        .finally(() => {
          setLoadingOlderForJump(false);
        });
      return;
    }

    setStore({ jumpToSeq: null });
    setJumpNotice('Message is no longer in this conversation.');
  }, [jumpToSeq, bot.id, transcript, loadingOlderForJump, loadOlderRows, setStore]);

  const loadOlder = async () => {
    const el = scrollRef.current;
    if (!el || loadingOlder || !hasMore) return;
    setLoadingOlder(true);
    const prevHeight = el.scrollHeight;
    const prevTop = el.scrollTop;
    stick.current = false;
    try {
      await loadOlderRows(bot.id);
      requestAnimationFrame(() => {
        if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight - prevHeight + prevTop;
      });
    } catch {
      setJumpNotice('Failed to load earlier messages.');
    } finally {
      setLoadingOlder(false);
    }
  };

  const onScroll = () => {
    const el = scrollRef.current!;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    stick.current = dist < 40;
    setShowJump(dist > 200);
  };

  const jump = () => {
    const el = scrollRef.current!;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  return (
    <div className="transcript-wrap">
    <div className="transcript" ref={scrollRef} onScroll={onScroll}>
      <div className="transcript__col">
        {hasMore && (
          <div style={{ display: 'flex', justifyContent: 'center', padding: '8px 0' }}>
            <button type="button" className="btn btn--secondary btn--sm" onClick={loadOlder} disabled={loadingOlder}>
              {loadingOlder ? 'Loading…' : 'Load earlier messages'}
            </button>
          </div>
        )}
        {!loaded && transcript?.error && (
          <div className="empty-chat" role="alert">
            <div className="empty-chat__sub">Could not load conversation: {transcript.error}</div>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => useStore.getState().loadRows(bot.id).catch(() => {})}>Retry</button>
          </div>
        )}
        {loaded && rows.length === 0 && <EmptyChat bot={bot} />}
        {items.map((it) => {
          switch (it.kind) {
            case 'divider':
              return <div key={it.key} className="divider">{dividerLabel(it.ts)}</div>;
            case 'steps':
              return <Steps key={it.key} item={it} active={it.key === activeKey} open={it.key === openKey} extra={extraSteps} highlightSeq={highlightSeq} expandForSeq={highlightSeq ?? pendingJumpSeq} />;
            case 'row':
              return <SystemRow key={it.key} row={it.row} highlighted={highlightSeq === it.row.seq} />;
            case 'group':
              return (
                <div key={it.key} className={`group is-${it.side}`}>
                  {it.from && <SenderLabel from={it.from} />}
                  {it.rows.map((r, i) => (
                    <Fragment key={r.seq}><Bubble row={r} side={it.side} pos={cornerClass(i, it.rows.length)} highlighted={highlightSeq === r.seq} /></Fragment>
                  ))}
                </div>
              );
          }
        })}
        {showActivity && live && <ThinkingBlock bot={bot} live={live} rows={rows} steps={openKey ? 0 : serverSteps} />}
      </div>
    </div>
      {showJump && (
        <button type="button" className="jump-btn" onClick={jump} aria-label="Scroll to bottom">
          <Icon name="arrow_down" size={16} />
        </button>
      )}
      {jumpNotice && <div className="toast" role="status">{jumpNotice}</div>}
    </div>
  );
}

function EmptyChat({ bot }: { bot: Bot }) {
  return (
    <div className="empty-chat">
      <BotAvatarFor bot={bot} size={72} />
      <div className="empty-chat__title">{bot.name}</div>
      <div className="empty-chat__sub">{bot.description || 'Hand this Bot a task and it will see it through.'}</div>
    </div>
  );
}
