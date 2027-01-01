/**
 * Instance configuration — admin-toggleable settings for THIS KenNook.
 *
 * This is "stage 1" of what `lib/feature-flags.ts` described: the schema below
 * is the source of truth for shape + defaults; per-instance overrides live in
 * the shared `user_settings` table (key `config.<key>`). Add a new toggle by
 * appending to CONFIG_SCHEMA — the admin Configuration UI renders it
 * automatically and `getConfigValue` reads it.
 */

import { getUserSqlite } from '@/db/user-client';
import { bumpConfigRev } from '@/server/sync-broker';
import { DEFAULT_SCREENSAVER_LOOK, canonicalLook, isScreensaverLook } from '@/lib/screensaver-looks';

// App-global config under the single-user v0.1 id.
const CONFIG_USER_ID = 1;
const STORAGE_PREFIX = 'config.';

export interface ConfigItem {
  key: string;
  label: string;
  description: string;
  default: boolean;
}

export const CONFIG_SCHEMA: ConfigItem[] = [
  {
    key: 'screensaver.enabled',
    label: 'Screensaver',
    description:
      'Allow the walk-away screensaver to be triggered on this instance. ' +
      'When off, the S shortcut and the screensaver are disabled everywhere.',
    default: true,
  },
  {
    // Legacy soften on/off. Superseded by the string `screensaver.look`
    // setting (see getScreensaverLook) — kept in the schema only so an older
    // instance that turned soften OFF falls back to the `off` look. The admin
    // Look dropdown writes `screensaver.look`, not this key.
    key: 'screensaver.filter',
    label: 'Soften screensaver footage',
    description:
      'Dim and blur the screensaver video so it recedes into the background. ' +
      'Turn off to play your footage at full brightness and sharpness.',
    default: true,
  },
  {
    key: 'screensaver.lockToOrigin',
    label: 'Only the starting device can dismiss',
    description:
      'When the screensaver is triggered, only the device that started it can ' +
      'dismiss it. Other connected devices show the screensaver but can’t exit ' +
      'it — they aren’t even prompted for the passcode. Off → any device can ' +
      'dismiss (with the passcode/password if one is set).',
    default: false,
  },
  {
    key: 'videoHealth.autoRepair',
    label: 'Repair broken videos automatically',
    description:
      'When a video fails to play, KenNook diagnoses it right away. Temporary ' +
      'errors are cleared and unplayable files are excluded either way. With ' +
      'this on, fixable files (incomplete downloads, damaged or unsupported ' +
      'video) are also repaired in the background; the original is kept in ' +
      '.kennook-originals on the same drive. Off → they wait in Admin → Video health.',
    default: true,
  },
  {
    key: 'auth.anonymousViewing',
    label: 'Anonymous viewing',
    description:
      'Offer a "Continue anonymously" option on the login page. Anonymous ' +
      'users all share one pooled account — their likes, view history, and ' +
      'saved searches are visible to each other.',
    default: true,
  },
  {
    key: 'auth.selfSignup',
    label: 'Self-service signup',
    description:
      'Let visitors create their own account from the login page. Off → only ' +
      'an admin can add accounts in Admin → Users.',
    default: false,
  },
  {
    key: 'bookmarks.defaultShared',
    label: 'Bookmarks shared by default',
    description:
      'When someone adds a video bookmark, default it to "shared" (everyone in ' +
      'the library sees it and its tags are searchable). Off → new bookmarks ' +
      'default to private (only the creator). Either way it’s a toggle per ' +
      'bookmark.',
    default: true,
  },
  {
    key: 'tags.defaultShared',
    label: 'Tags shared by default',
    description:
      'When someone tags an item, default it to "shared" — other users see the ' +
      'tag on the item and in their facets. Off → new tags default to private ' +
      '(only the creator sees them). Tags are globally searchable either way; ' +
      'this only controls visibility. It’s a toggle per tag.',
    default: true,
  },
];

const SCHEMA_BY_KEY = new Map(CONFIG_SCHEMA.map((c) => [c.key, c]));

export interface ResolvedConfigItem extends ConfigItem {
  value: boolean;
}

/** The per-instance override for a key, or null when unset (use the default). */
function readOverride(key: string): boolean | null {
  const db = getUserSqlite();
  const row = db.prepare(
    'SELECT value FROM user_settings WHERE user_id = ? AND key = ?',
  ).get(CONFIG_USER_ID, STORAGE_PREFIX + key) as { value: string | null } | undefined;
  if (row?.value == null) return null;
  return row.value === '1';
}

/** Every config item with its resolved current value — powers the admin UI. */
export function listConfig(): ResolvedConfigItem[] {
  return CONFIG_SCHEMA.map((c) => ({ ...c, value: readOverride(c.key) ?? c.default }));
}

/** Resolved value for a single key (default when there's no override). */
export function getConfigValue(key: string): boolean {
  const item = SCHEMA_BY_KEY.get(key);
  if (!item) return false;
  return readOverride(key) ?? item.default;
}

/** Set a known config key. Throws on an unknown key. */
export function setConfigValue(key: string, value: boolean): void {
  if (!SCHEMA_BY_KEY.has(key)) throw new Error(`Unknown config key: ${key}`);
  const db = getUserSqlite();
  db.prepare(`
    INSERT INTO user_settings (user_id, key, value, updated_at)
      VALUES (?, ?, ?, unixepoch() * 1000)
    ON CONFLICT(user_id, key)
      DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(CONFIG_USER_ID, STORAGE_PREFIX + key, value ? '1' : '0');
  // Bump the shared rev so cross-process devices pick the change up via the poll.
  bumpConfigRev();
}

// ─── Screensaver look ────────────────────────────────────────────────────────
// A string-valued instance setting (the chosen color grade), stored alongside
// the boolean config under its own key. Kept out of CONFIG_SCHEMA because that
// schema is boolean-only; this mirrors the throttle-level pattern in the config
// router — a non-boolean setting with its own get/set.

const LOOK_KEY = 'screensaver.look';

/**
 * The chosen screensaver look key. When unset, falls back to the legacy soften
 * boolean so an instance that previously turned soften OFF keeps playing raw
 * footage (the `off` look); otherwise the default (`soften`).
 */
export function getScreensaverLook(): string {
  const db = getUserSqlite();
  const row = db.prepare(
    'SELECT value FROM user_settings WHERE user_id = ? AND key = ?',
  ).get(CONFIG_USER_ID, STORAGE_PREFIX + LOOK_KEY) as { value: string | null } | undefined;
  // canonicalLook: a retired preset (tint-*/vivid-*) reads back as its wheel color.
  if (row?.value && isScreensaverLook(row.value)) return canonicalLook(row.value);
  // No explicit look chosen yet — honor the legacy soften toggle.
  if (readOverride('screensaver.filter') === false) return 'off';
  return DEFAULT_SCREENSAVER_LOOK;
}

/** Set the screensaver look. Throws on an unknown look key. */
export function setScreensaverLook(key: string): void {
  if (!isScreensaverLook(key)) throw new Error(`Unknown screensaver look: ${key}`);
  const db = getUserSqlite();
  db.prepare(`
    INSERT INTO user_settings (user_id, key, value, updated_at)
      VALUES (?, ?, ?, unixepoch() * 1000)
    ON CONFLICT(user_id, key)
      DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(CONFIG_USER_ID, STORAGE_PREFIX + LOOK_KEY, key);
  bumpConfigRev();
}

// ─── Pipeline layout ─────────────────────────────────────────────────────────
// The admin run-tree's custom group order, per-group step order, and which steps
// are unchecked. Stored server-side (not per-device localStorage) so the layout
// is the same wherever the admin runs the pipeline. An opaque JSON blob — the
// client owns its shape and merges it against the live catalog on read, so a
// stale stored order can't break when steps are added or removed.

const PIPELINE_LAYOUT_KEY = 'pipeline.layout';

/** The stored pipeline layout JSON string, or null when never customized. */
export function getPipelineLayout(): string | null {
  const db = getUserSqlite();
  const row = db.prepare(
    'SELECT value FROM user_settings WHERE user_id = ? AND key = ?',
  ).get(CONFIG_USER_ID, STORAGE_PREFIX + PIPELINE_LAYOUT_KEY) as { value: string | null } | undefined;
  return row?.value ?? null;
}

/** Persist the pipeline layout. `json` must be a string under 16 KB (the layout
 *  is tiny — a few arrays of short ids). Throws otherwise. */
export function setPipelineLayout(json: string): void {
  if (typeof json !== 'string' || json.length > 16_384) {
    throw new Error('Invalid pipeline layout');
  }
  // Validate it parses — we store the string, but refuse obvious garbage.
  try { JSON.parse(json); } catch { throw new Error('Pipeline layout is not valid JSON'); }
  const db = getUserSqlite();
  db.prepare(`
    INSERT INTO user_settings (user_id, key, value, updated_at)
      VALUES (?, ?, ?, unixepoch() * 1000)
    ON CONFLICT(user_id, key)
      DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(CONFIG_USER_ID, STORAGE_PREFIX + PIPELINE_LAYOUT_KEY, json);
}

