export const FALLBACK_TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Australia/Sydney',
];

export function getLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function getTimezoneOptions(extra?: string): string[] {
  const local = getLocalTimezone();
  let list: string[];
  try {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    list = intl.supportedValuesOf ? intl.supportedValuesOf('timeZone') : FALLBACK_TIMEZONES;
  } catch {
    list = FALLBACK_TIMEZONES;
  }
  const set = new Set<string>([local, 'UTC', ...list]);
  if (extra && extra.trim()) return [extra.trim(), ...Array.from(set).filter((x) => x !== extra.trim())];
  return Array.from(set);
}
