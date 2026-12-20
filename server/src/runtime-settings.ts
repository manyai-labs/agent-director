import { db, now } from './db.js';
import { compatEnv, env } from './env.js';
import { decryptSecret, encryptSecret, maskSecret } from './lib/vault.js';

export interface RuntimeSettings {
  idleSuspendMin: number;
  dvrKeyframesEnabled: boolean;
  retentionDays: number;
  maxActiveContainers: number;
  allowLocalModelUrls: boolean;
  voiceModel: string;
  sttModel: string;
}

export type RuntimeSettingKey = keyof RuntimeSettings;
export type IntegrationKeyName = 'COMPOSIO_API_KEY' | 'E2B_API_KEY';

const RUNTIME_SETTING_KEYS: RuntimeSettingKey[] = [
  'idleSuspendMin',
  'dvrKeyframesEnabled',
  'retentionDays',
  'maxActiveContainers',
  'allowLocalModelUrls',
  'voiceModel',
  'sttModel',
];

function num(v: string | undefined, fallback: number): number {
  return v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fallback;
}

function clampInt(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function isInstanceOwner(user: { email?: string | null } | null | undefined): boolean {
  if (!user || !user.email) return false;
  return env.ownerEmail ? user.email.trim().toLowerCase() === env.ownerEmail : env.localOnly;
}

export function defaultRuntimeSettings(): RuntimeSettings {
  return {
    idleSuspendMin: clampInt(num(process.env.IDLE_SUSPEND_MIN ?? compatEnv('IDLE_SUSPEND_MIN'), 20), 1, 1440),
    dvrKeyframesEnabled:
      process.env.DVR_KEYFRAMES_ENABLED !== undefined
        ? process.env.DVR_KEYFRAMES_ENABLED !== '0'
        : env.dvrKeyframesEnabled,
    retentionDays: clampInt(env.retentionDays, 1, 3650),
    maxActiveContainers: clampInt(env.maxActiveContainers, 1, 32),
    allowLocalModelUrls:
      process.env.ALLOW_LOCAL_MODEL_URLS !== undefined
        ? process.env.ALLOW_LOCAL_MODEL_URLS === '1'
        : env.allowLocalModelUrls,
    voiceModel: (process.env.XAI_VOICE_MODEL?.trim() || 'grok-voice-latest').slice(0, 120),
    sttModel: (process.env.XAI_STT_MODEL?.trim() || 'grok-voice-transcribe-2.0').slice(0, 120),
  };
}

function parseSettingValue<K extends RuntimeSettingKey>(key: K, rawJson: string): RuntimeSettings[K] | undefined {
  let val: unknown;
  try {
    val = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  switch (key) {
    case 'idleSuspendMin':
      return typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= 1440
        ? (val as RuntimeSettings[K])
        : undefined;
    case 'dvrKeyframesEnabled':
      return typeof val === 'boolean' ? (val as RuntimeSettings[K]) : undefined;
    case 'retentionDays':
      return typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= 3650
        ? (val as RuntimeSettings[K])
        : undefined;
    case 'maxActiveContainers':
      return typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= 32
        ? (val as RuntimeSettings[K])
        : undefined;
    case 'allowLocalModelUrls':
      return typeof val === 'boolean' ? (val as RuntimeSettings[K]) : undefined;
    case 'voiceModel':
    case 'sttModel':
      return typeof val === 'string' && val.trim().length >= 1 && val.trim().length <= 120
        ? (val.trim() as RuntimeSettings[K])
        : undefined;
    default:
      return undefined;
  }
}

export function getRuntimeSettingOverride<K extends RuntimeSettingKey>(key: K): RuntimeSettings[K] | undefined {
  try {
    const row = db.prepare('SELECT value_json FROM runtime_settings WHERE key=?').get(key) as { value_json: string } | undefined;
    if (!row) return undefined;
    return parseSettingValue(key, row.value_json);
  } catch {
    return undefined;
  }
}

export function getRuntimeSettingsState(): {
  settings: RuntimeSettings;
  overrides: Record<RuntimeSettingKey, boolean>;
} {
  const settings = defaultRuntimeSettings();
  const overrides: Record<RuntimeSettingKey, boolean> = {
    idleSuspendMin: false,
    dvrKeyframesEnabled: false,
    retentionDays: false,
    maxActiveContainers: false,
    allowLocalModelUrls: false,
    voiceModel: false,
    sttModel: false,
  };

  try {
    const rows = db.prepare('SELECT key, value_json FROM runtime_settings').all() as { key: string; value_json: string }[];
    for (const row of rows) {
      if (!RUNTIME_SETTING_KEYS.includes(row.key as RuntimeSettingKey)) continue;
      const k = row.key as RuntimeSettingKey;
      const parsed = parseSettingValue(k, row.value_json);
      if (parsed !== undefined) {
        (settings as any)[k] = parsed;
        overrides[k] = true;
      }
    }
  } catch {
    // Table may not exist during pre-migration unit imports; fall back to defaults.
  }

  return { settings, overrides };
}

export function getRuntimeSettings(): RuntimeSettings {
  return getRuntimeSettingsState().settings;
}

export function updateRuntimeSettings(patch: Partial<RuntimeSettings>): RuntimeSettingKey[] {
  const ts = now();
  const updatedKeys: RuntimeSettingKey[] = [];
  const upsert = db.prepare(
    `INSERT INTO runtime_settings(key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`,
  );

  db.transaction(() => {
    for (const key of RUNTIME_SETTING_KEYS) {
      const val = patch[key];
      if (val === undefined) continue;
      const cleanVal = typeof val === 'string' ? val.trim() : val;
      upsert.run(key, JSON.stringify(cleanVal), ts);
      updatedKeys.push(key);
    }
  })();

  return updatedKeys;
}

export function resetRuntimeSettings(): void {
  db.prepare('DELETE FROM runtime_settings').run();
}

// ---------- Integration Keys (AES-256-GCM vault with .env fallback) ----------

function integrationAad(keyName: IntegrationKeyName, keyId = 'v1'): string {
  return `integration:${keyName}:${keyId}`;
}

export function getIntegrationKeyInfo(keyName: IntegrationKeyName): {
  configured: boolean;
  source: 'vault' | 'env' | 'none';
  keyHint: string | null;
  value: string | null;
} {
  try {
    const row = db
      .prepare('SELECT key_name, key_id, secret_enc, iv, tag FROM integration_keys WHERE key_name=?')
      .get(keyName) as { key_name: string; key_id: string; secret_enc: Buffer; iv: Buffer; tag: Buffer } | undefined;
    if (row && row.secret_enc && row.iv && row.tag) {
      const keyId = row.key_id || 'v1';
      const plain = decryptSecret(
        {
          keyId,
          iv: Buffer.from(row.iv),
          tag: Buffer.from(row.tag),
          ciphertext: Buffer.from(row.secret_enc),
        },
        integrationAad(keyName, keyId),
      ).trim();
      if (plain) {
        return {
          configured: true,
          source: 'vault',
          keyHint: maskSecret(plain),
          value: plain,
        };
      }
    }
  } catch {
    // Fall back to env if vault decryption fails or table isn't ready yet.
  }

  const envVal = (keyName === 'COMPOSIO_API_KEY' ? env.composioKey : env.e2bApiKey).trim();
  if (envVal) {
    return {
      configured: true,
      source: 'env',
      keyHint: maskSecret(envVal),
      value: envVal,
    };
  }

  return {
    configured: false,
    source: 'none',
    keyHint: null,
    value: null,
  };
}

export function setIntegrationKey(keyName: IntegrationKeyName, rawValue: string | null): void {
  const trimmed = rawValue === null ? '' : rawValue.trim();
  if (!trimmed) {
    db.prepare('DELETE FROM integration_keys WHERE key_name=?').run(keyName);
    return;
  }
  const keyId = 'v1';
  const enc = encryptSecret(trimmed, integrationAad(keyName, keyId), keyId);
  db.prepare(
    `INSERT INTO integration_keys(key_name, key_id, secret_enc, iv, tag, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(key_name) DO UPDATE SET
       key_id=excluded.key_id,
       secret_enc=excluded.secret_enc,
       iv=excluded.iv,
       tag=excluded.tag,
       updated_at=excluded.updated_at`,
  ).run(keyName, keyId, enc.ciphertext, enc.iv, enc.tag, now());
}

export function getComposioKey(): string | null {
  return getIntegrationKeyInfo('COMPOSIO_API_KEY').value;
}

export function getE2bApiKey(): string | null {
  return getIntegrationKeyInfo('E2B_API_KEY').value;
}
