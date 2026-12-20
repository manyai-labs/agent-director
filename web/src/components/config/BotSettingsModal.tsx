import { useCallback, useEffect, useState } from 'react';
import type { Bot } from '@shared/types';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { botVars } from '../../lib/colors';
import { configApi, type BotSettingsBundle } from '../../lib/configApi';
import { useConfigUI, useVersion, type BotSettingsTab } from '../../configStore';
import { useStore } from '../../store';
import { EngineSettings } from '../EngineSettings';
import { Icon } from '../Icon';
import { VoiceSettings } from '../VoiceSettings';
import { Modal } from '../modals/Modal';
import { GeneralTab } from './bot-settings/GeneralTab';
import { MemoriesTab } from './bot-settings/MemoriesTab';
import { PermissionsTab } from './bot-settings/PermissionsTab';
import { RoutinesTab } from './bot-settings/RoutinesTab';
import { SkillsTab } from './bot-settings/SkillsTab';

export function BotSettingsModal() {
  const target = useConfigUI((s) => s.botSettings);
  const close = useConfigUI((s) => s.closeBotSettings);
  const setTab = (tab: BotSettingsTab) => target && useConfigUI.setState({ botSettings: { ...target, tab } });
  const bot = useStore((s) => s.bots.find((b) => b.id === target?.botId));
  const routines = useStore((s) => (target ? s.routines[target.botId] : undefined));
  const memVersion = useVersion(`memories:${target?.botId ?? ''}`);
  const skillVersion = useVersion(`skills:${target?.botId ?? ''}`);
  const [data, setData] = useState<BotSettingsBundle | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const onClose = useCallback(() => close(), [close]);

  const reload = useCallback(() => {
    if (!target) return;
    configApi.settings(target.botId).then((d) => { setData(d); setLoadError(null); }).catch((e) => setLoadError(e.message));
  }, [target?.botId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { reload(); }, [reload, memVersion, skillVersion]);
  useEffect(() => { if (target) useStore.getState().loadRoutines(target.botId).catch(() => {}); }, [target?.botId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Bot deleted while open (or bad id): close.
  useEffect(() => { if (target && !bot && useStore.getState().bots.length) close(); }, [bot, target, close]);
  if (!target || !bot) return null;

  const isRoom = bot.kind === 'room';
  const tabs: { id: BotSettingsTab; label: string; count?: number }[] = isRoom
    ? [
        { id: 'general', label: 'General' },
        { id: 'skills', label: 'Skills', count: data?.skills.length },
        { id: 'memories', label: 'Memories', count: data?.memories.length },
        { id: 'routines', label: 'Routines', count: (routines ?? data?.routines)?.length },
      ]
    : [
        { id: 'general', label: 'General' },
        { id: 'model', label: 'Model & Compute' },
        { id: 'voice', label: 'Voice' },
        { id: 'permissions', label: 'Permissions' },
        { id: 'skills', label: 'Skills', count: data?.skills.length },
        { id: 'memories', label: 'Memories', count: data?.memories.length },
        { id: 'routines', label: 'Routines', count: (routines ?? data?.routines)?.length },
      ];

  const activeTab: BotSettingsTab =
    isRoom && (target.tab === 'model' || target.tab === 'voice' || target.tab === 'permissions')
      ? 'general'
      : target.tab;

  return (
    <Modal onClose={onClose} className="bot-settings" label={`${bot.name} settings`}>
      <div className="modal__header">
        <div className="bot-settings__title">
          <BotAvatarFor bot={bot} size={24} />
          <span className="modal__title">{bot.name}</span>
        </div>
        <button type="button" className="modal__close" onClick={onClose} aria-label="Close"><Icon name="close" size={14} opacity={0.68} /></button>
      </div>
      <div className="bot-settings__body" style={botVars(bot.avatarColor)}>
        <nav className="cfg-nav" aria-label="Bot settings sections">
          {tabs.map((t) => (
            <button key={t.id} type="button" className={`cfg-nav__item${activeTab === t.id ? ' is-active' : ''}`} onClick={() => setTab(t.id)} aria-current={activeTab === t.id || undefined}>
              <span>{t.label}</span>
              {t.count ? <span className="cfg-nav__count">{t.count}</span> : null}
            </button>
          ))}
        </nav>
        <div className="cfg-content">
          {loadError && <div className="cfg-error">Couldn’t load settings: {loadError}</div>}
          {activeTab === 'general' && <GeneralTab bot={bot} onClose={onClose} />}
          {activeTab === 'model' && <ModelTab bot={bot} />}
          {activeTab === 'voice' && <VoiceTab bot={bot} />}
          {activeTab === 'permissions' && <PermissionsTab bot={bot} />}
          {activeTab === 'skills' && <SkillsTab bot={bot} skills={data?.skills} onChange={reload} />}
          {activeTab === 'memories' && <MemoriesTab bot={bot} data={data} onChange={reload} />}
          {activeTab === 'routines' && <RoutinesTab bot={bot} routines={routines ?? data?.routines} />}
        </div>
      </div>
    </Modal>
  );
}


function ModelTab({ bot }: { bot: Bot }) {
  return (
    <div className="cfg-page">
      <div className="cfg-page__head">
        <div>
          <div className="cfg-page__title">Model &amp; Compute</div>
          <div className="cfg-page__sub">Select the primary model, authentication routing, fallback provider, and compute tier for {bot.name}.</div>
        </div>
      </div>
      <EngineSettings bot={bot} />
    </div>
  );
}

function VoiceTab({ bot }: { bot: Bot }) {
  return (
    <div className="cfg-page">
      <div className="cfg-page__head">
        <div>
          <div className="cfg-page__title">Voice</div>
          <div className="cfg-page__sub">Configure {bot.name}’s voice, speaking speed, and language for voice calls.</div>
        </div>
      </div>
      <VoiceSettings bot={bot} variant="modal" />
    </div>
  );
}

