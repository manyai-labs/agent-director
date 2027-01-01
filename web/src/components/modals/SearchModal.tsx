import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Bot, SearchHit } from '@shared/types';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { api } from '../../lib/api';
import { relativeShort } from '../../lib/time';
import { displayName, useStore } from '../../store';
import { useConfigUI } from '../../configStore';
import { useLegalStore } from '../../legalStore';
import { Icon } from '../Icon';
import { Modal } from './Modal';

type Entry =
  | { kind: 'bot'; key: string; bot: Bot }
  | { kind: 'hit'; key: string; hit: SearchHit; bot?: Bot };

export function SearchModal() {
  const bots = useStore((s) => s.bots);
  const setModal = useStore((s) => s.setModal);
  const selectBot = useStore((s) => s.selectBot);
  const activeMatterId = useLegalStore((s) => s.activeMatterId);
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();
  const close = useCallback(() => setModal(null), [setModal]);

  const byId = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  const botMatches = useMemo(() => {
    const ordered = [...bots].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || b.lastActivityAt - a.lastActivityAt);
    const needle = q.trim().toLowerCase();
    if (!needle) return ordered;
    return ordered.filter((b) => `${b.name} ${b.label} ${b.description}`.toLowerCase().includes(needle));
  }, [bots, q]);

  useEffect(() => {
    const trimmed = q.trim();
    if (trimmed.length < 2) {
      setHits([]);
      setSearching(false);
      return;
    }
    let alive = true;
    setSearching(true);
    const timer = setTimeout(() => {
      api.search(trimmed, undefined, 25, activeMatterId)
        .then((res) => { if (alive) setHits(res.hits); })
        .catch(() => { if (alive) setHits([]); })
        .finally(() => { if (alive) setSearching(false); });
    }, 180);
    return () => { alive = false; clearTimeout(timer); };
  }, [q, activeMatterId]);

  const entries = useMemo<Entry[]>(() => [
    ...botMatches.map((bot): Entry => ({ kind: 'bot', key: `bot:${bot.id}`, bot })),
    ...hits.map((hit): Entry => ({ kind: 'hit', key: `hit:${hit.botId}:${hit.generation}:${hit.seq}`, hit, bot: byId.get(hit.botId) })),
  ], [botMatches, hits, byId]);

  useEffect(() => setActive(0), [q, hits.length]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const openEntry = (e: Entry) => {
    useConfigUI.getState().setView('chat');
    if (e.kind === 'hit') {
      useStore.getState().set({
        jumpToSeq: { botId: e.hit.botId, seq: e.hit.seq, generation: e.hit.generation },
      });
      selectBot(e.hit.botId);
    } else {
      useStore.getState().set({ jumpToSeq: null });
      selectBot(e.bot.id);
    }
    close();
  };

  return (
    <Modal onClose={close} className="search-modal" label="Search">
      <div className="search-modal__field">
        <span className="search-modal__icon"><Icon name="search" size={18} opacity={0.56} /></span>
        <input
          autoFocus
          data-autofocus
          role="combobox"
          aria-expanded={entries.length > 0}
          aria-controls={listboxId}
          aria-activedescendant={entries[active] ? `${listboxId}-opt-${active}` : undefined}
          aria-autocomplete="list"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search Bots and chat history…"
          aria-label="Search"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, Math.max(0, entries.length - 1))); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
            else if (e.key === 'Enter' && entries[active]) { e.preventDefault(); openEntry(entries[active]); }
          }}
        />
      </div>
      <div id={listboxId} className="search-modal__results" ref={listRef} role="listbox">
        {botMatches.length > 0 && <div className="search-modal__section">Bots</div>}
        {botMatches.map((b, i) => (
          <button
            key={b.id}
            id={`${listboxId}-opt-${i}`}
            type="button"
            role="option"
            aria-selected={i === active}
            data-idx={i}
            className={`search-row${i === active ? ' is-active' : ''}`}
            onMouseEnter={() => setActive(i)}
            onClick={() => openEntry({ kind: 'bot', key: `bot:${b.id}`, bot: b })}
          >
            <BotAvatarFor bot={b} size={28} />
            <span className="search-row__text">
              <span className="search-row__name">{displayName(b)}</span>
              <span className="search-row__sub">{b.lastPreview ?? (b.description || 'No messages yet')}</span>
            </span>
          </button>
        ))}

        {q.trim().length >= 2 && (
          <>
            <div className="search-modal__section">{searching ? 'Searching messages…' : `Messages (${hits.length})`}</div>
            {hits.map((h, idx) => {
              const i = botMatches.length + idx;
              const bot = byId.get(h.botId);
              return (
                <button
                  key={`${h.botId}:${h.generation}:${h.seq}`}
                  id={`${listboxId}-opt-${i}`}
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  data-idx={i}
                  className={`search-row${i === active ? ' is-active' : ''}`}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => openEntry({ kind: 'hit', key: `hit:${h.botId}:${h.generation}:${h.seq}`, hit: h, bot })}
                >
                  {bot ? <BotAvatarFor bot={bot} size={28} /> : <Icon name="search" size={16} opacity={0.56} />}
                  <span className="search-row__text">
                    <span className="search-row__name">{h.botName} · {relativeShort(h.createdAt)}</span>
                    <span className="search-row__sub">{h.snippet}</span>
                  </span>
                </button>
              );
            })}
          </>
        )}

        {entries.length === 0 && !searching && <div className="search-modal__empty">No Bots or messages match “{q}”</div>}
      </div>
    </Modal>
  );
}
