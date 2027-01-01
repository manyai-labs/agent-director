import { create } from 'zustand';
import { lsGet, lsSet } from './storage';

export type UiLang = 'en' | 'fr';

const LS_LANG = 'legalUiLang';

interface LangState {
  lang: UiLang;
  setLang: (lang: UiLang) => void;
  toggleLang: () => void;
}

export const useUiLang = create<LangState>((set, get) => ({
  lang: lsGet(LS_LANG) === 'fr' ? 'fr' : 'en',
  setLang(lang) {
    lsSet(LS_LANG, lang);
    set({ lang });
  },
  toggleLang() {
    const next: UiLang = get().lang === 'fr' ? 'en' : 'fr';
    lsSet(LS_LANG, next);
    set({ lang: next });
  },
}));

const STRINGS: Record<UiLang, Record<string, string>> = {
  en: {
    noActiveMatter: 'No active matter selected',
    lawyerMode: 'Lawyer Mode',
    srlMode: 'Self-Rep Mode',
    strictLocal: 'Strict Local',
    zdrCloud: 'ZDR Cloud',
    standardCloud: 'Standard Cloud',
    legalHold: 'Legal Hold',
    conflictFlagged: 'Conflict Flagged',
    edit: 'Edit',
    assembleFiling: '+ Assemble Filing / Motion Record',
    tabGuide: 'Guide',
    tabEvidence: 'Evidence',
    tabCitations: 'Citations',
    tabDeadlines: 'Deadlines',
    tabTimeline: 'Timeline',
    tabCalculators: 'Calculators',
    tabTimeLog: 'Time Log',
    srlBannerTitle: 'Self-Rep Mode — Legal Information Only (Not Legal Advice):',
    fullNotice: 'Full notice & Legal Aid',
  },
  fr: {
    noActiveMatter: 'Aucun dossier actif sélectionné',
    lawyerMode: 'Mode Avocat',
    srlMode: 'Non représenté',
    strictLocal: 'Local strict',
    zdrCloud: 'Infonuagique ZDR',
    standardCloud: 'Infonuagique standard',
    legalHold: 'Conservation légale',
    conflictFlagged: 'Conflit signalé',
    edit: 'Modifier',
    assembleFiling: '+ Assembler acte / Cahier de requête',
    tabGuide: 'Guide',
    tabEvidence: 'Pièces',
    tabCitations: 'Autorités',
    tabDeadlines: 'Délais',
    tabTimeline: 'Chronologie',
    tabCalculators: 'Calculateurs',
    tabTimeLog: 'Temps',
    srlBannerTitle: 'Mode non représenté — Information juridique seulement (aucun avis juridique) :',
    fullNotice: 'Avis complet et Aide juridique',
  },
};

export function tLegal(lang: UiLang, key: keyof (typeof STRINGS)['en']): string {
  return STRINGS[lang]?.[key] ?? STRINGS.en[key] ?? key;
}
