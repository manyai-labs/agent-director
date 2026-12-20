import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '../../lib/focusTrap';
import { useConfigUI, type AppSection } from '../../configStore';
import { Icon } from '../Icon';
import { Glyph } from './glyphs';
import { ProvidersSection } from './ProvidersSection';
import { AccountSection } from './settings/AccountSection';
import { AppsSection } from './settings/AppsSection';
import { AuditLogSection } from './settings/AuditLogSection';
import { ComputerSection } from './settings/ComputerSection';
import { GeneralSection } from './settings/GeneralSection';
import { MemorySection } from './settings/MemorySection';
import { NotificationsSection } from './settings/NotificationsSection';
import { PermissionsSection } from './settings/PermissionsSection';
import { RuntimeSection } from './settings/RuntimeSection';

const SECTIONS: { id: AppSection; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'providers', label: 'Model Providers' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'computer', label: 'Computer' },
  { id: 'memory', label: 'Memory' },
  { id: 'runtime', label: 'Runtime' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'apps', label: 'Connected apps' },
  { id: 'audit', label: 'Audit Log' },
  { id: 'account', label: 'Account' },
];

/** Full-window settings page, opened from the account menu. */
export function AppSettings() {
  const section = useConfigUI((s) => s.appSettings);
  const close = useConfigUI((s) => s.closeAppSettings);
  const open = useConfigUI((s) => s.openAppSettings);
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef, Boolean(section));
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.modal-root')) { e.preventDefault(); close(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [close]);
  if (!section) return null;
  return createPortal(
    <div ref={dialogRef} className="app-settings" role="dialog" aria-modal="true" aria-label="Settings">
      <aside className="app-settings__nav">
        <button type="button" className="app-settings__back" onClick={close}><Glyph name="arrow_left" size={14} /> Back to Bots</button>
        <div className="app-settings__heading">Settings</div>
        {SECTIONS.map((s) => (
          <button key={s.id} type="button" className={`cfg-nav__item${section === s.id ? ' is-active' : ''}`} onClick={() => open(s.id)} aria-current={section === s.id || undefined}>
            {s.label}
          </button>
        ))}
      </aside>
      <div className="app-settings__main">
        <button type="button" className="app-settings__close icon-btn" onClick={close} aria-label="Close settings" title="Close (Esc)"><Icon name="close" opacity={0.8} /></button>
        <div className="app-settings__page">
          {section === 'general' && <GeneralSection />}
          {section === 'providers' && <ProvidersSection />}
          {section === 'notifications' && <NotificationsSection />}
          {section === 'computer' && <ComputerSection />}
          {section === 'memory' && <MemorySection />}
          {section === 'runtime' && <RuntimeSection />}
          {section === 'permissions' && <PermissionsSection />}
          {section === 'apps' && <AppsSection />}
          {section === 'audit' && <AuditLogSection />}
          {section === 'account' && <AccountSection />}
        </div>
      </div>
    </div>,
    document.body,
  );
}
