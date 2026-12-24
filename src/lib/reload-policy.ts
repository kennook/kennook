/**
 * One rule for "does this tab need to reload onto the server's build?", shared
 * by the reload banner (ReloadPrompt) and the reconnect overlay
 * (ConnectionGuard), so a restart and a version event can't disagree.
 *
 *   - same version + build id          → no
 *   - minor/major semver bump          → yes, everyone ('required')
 *   - otherwise (patch / same-semver rebuild):
 *       desktop tab whose desktop fingerprint is unchanged → no (it's
 *       already running exactly what a reload would load; see next.config.mjs)
 *       anything else → yes ('recommended')
 */
import { KENNOOK_VERSION, KENNOOK_BUILD_ID, KENNOOK_DESKTOP_FP } from '@/lib/version';
import { classifyBump } from '@/lib/semver';
import { currentSurface } from '@/lib/surface';

export interface ServerBuild {
  version?: string | null;
  buildId?: string | null;
  desktopFp?: string | null;
}

export type ReloadNeed = 'none' | 'recommended' | 'required';

export function reloadNeed(server: ServerBuild): ReloadNeed {
  const version = server.version ?? KENNOOK_VERSION;
  if (server.buildId == null) return 'none';
  if (version === KENNOOK_VERSION && server.buildId === KENNOOK_BUILD_ID) return 'none';
  const bump = classifyBump(KENNOOK_VERSION, version);
  if (bump === 'major' || bump === 'minor') return 'required';
  if (
    currentSurface() === 'desktop' &&
    server.desktopFp != null &&
    server.desktopFp !== 'dev' &&
    server.desktopFp === KENNOOK_DESKTOP_FP
  ) return 'none';
  return 'recommended';
}
