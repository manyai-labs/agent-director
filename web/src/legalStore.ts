import { create } from 'zustand';
import { ApiError } from './lib/http';
import {
  DEFAULT_JURISDICTIONS,
  legalApi,
  type JurisdictionSummary,
  type Matter,
  type UserLegalProfile,
  type WorkspaceMode,
} from './lib/legalApi';
import { lsGet, lsSet } from './lib/storage';

const LS_ACTIVE_MATTER = 'activeMatter';

function readSavedMatterId(): string | null {
  const raw = lsGet(LS_ACTIVE_MATTER);
  if (!raw || raw === 'null' || raw === 'undefined') return null;
  return raw;
}

function writeSavedMatterId(id: string | null) {
  if (!id) {
    try {
      localStorage.removeItem(`bothq.${LS_ACTIVE_MATTER}`);
    } catch {
      /* ignore */
    }
    return;
  }
  lsSet(LS_ACTIVE_MATTER, id);
}

interface LegalState {
  profile: UserLegalProfile | null;
  matters: Matter[];
  activeMatterId: string | null;
  jurisdictions: JurisdictionSummary[];
  srlModalOpen: boolean;
  createMatterOpen: boolean;
  loaded: boolean;
  available: boolean;

  loadLegalContext(): Promise<void>;
  selectMatter(id: string | null): void;
  setSrlModalOpen(open: boolean): void;
  setCreateMatterOpen(open: boolean): void;
  setProfile(profile: UserLegalProfile): void;
  addMatter(matter: Matter, select?: boolean): void;
  switchWorkspaceMode(mode: WorkspaceMode): Promise<void>;
}

export const useLegalStore = create<LegalState>((set, get) => ({
  profile: null,
  matters: [],
  activeMatterId: null,
  jurisdictions: DEFAULT_JURISDICTIONS,
  srlModalOpen: false,
  createMatterOpen: false,
  loaded: false,
  available: true,

  async loadLegalContext() {
    try {
      const [profRes, matRes, jurRes] = await Promise.all([
        legalApi.getProfile(),
        legalApi.listMatters(),
        legalApi.listJurisdictions().catch(() => ({ jurisdictions: DEFAULT_JURISDICTIONS })),
      ]);

      const matters = matRes.matters ?? [];
      const savedId = readSavedMatterId();
      const validSaved = savedId && matters.some((m) => m.id === savedId) ? savedId : null;
      if (savedId && !validSaved) writeSavedMatterId(null);

      set({
        profile: profRes.profile ?? null,
        matters,
        activeMatterId: validSaved,
        jurisdictions: jurRes.jurisdictions?.length ? jurRes.jurisdictions : DEFAULT_JURISDICTIONS,
        loaded: true,
        available: true,
      });
    } catch (err) {
      // Gracefully handle 404 (routes not mounted yet) or transient auth/network failures without breaking non-legal UX
      const is404 = err instanceof ApiError && err.status === 404;
      set({
        loaded: true,
        available: !is404,
        activeMatterId: null,
      });
    }
  },

  selectMatter(id) {
    const next = id && id.trim() ? id : null;
    writeSavedMatterId(next);
    set({ activeMatterId: next });
  },

  setSrlModalOpen(open) {
    set({ srlModalOpen: open });
  },

  setCreateMatterOpen(open) {
    set({ createMatterOpen: open });
  },

  setProfile(profile) {
    set({ profile });
  },

  addMatter(matter, select = true) {
    set((s) => ({
      matters: [matter, ...s.matters.filter((m) => m.id !== matter.id)],
      activeMatterId: select ? matter.id : s.activeMatterId,
    }));
    if (select) writeSavedMatterId(matter.id);
  },

  async switchWorkspaceMode(mode) {
    const cur = get().profile;
    if (mode === 'srl' && !cur?.srlDisclaimerAckAt) {
      set({ srlModalOpen: true });
      return;
    }
    try {
      const { profile } = await legalApi.updateProfile({ workspaceMode: mode });
      set({ profile });
    } catch {
      if (cur) set({ profile: { ...cur, workspaceMode: mode } });
    }
  },
}));

export function useActiveMatter(): Matter | null {
  return useLegalStore((s) =>
    s.activeMatterId ? s.matters.find((m) => m.id === s.activeMatterId) ?? null : null,
  );
}
