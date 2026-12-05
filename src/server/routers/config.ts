import { z } from 'zod';
import { router, publicProcedure, adminProcedure } from '@/server/trpc';
import {
  listConfig, setConfigValue, getScreensaverLook, setScreensaverLook,
  getPipelineLayout, setPipelineLayout,
} from '@/server/app-config';
import { THROTTLE_PRESETS, getThrottleLevel, setThrottleLevel } from '@/ai/throttle';
import { publishToAll } from '@/server/sync-broker';

const THROTTLE_LEVELS = ['full', 'light', 'background'] as const;

/**
 * Instance configuration. `list` is public (the app reads toggles like
 * `screensaver.enabled` to gate features); `set` is admin-only and fans out a
 * `config.changed` sync event so open clients pick the change up live.
 */
export const configRouter = router({
  list: publicProcedure.query(() => listConfig()),

  set: adminProcedure
    .input(z.object({ key: z.string(), value: z.boolean() }))
    .mutation(({ input, ctx }) => {
      setConfigValue(input.key, input.value); // throws on unknown key
      // Instance config is global — every user's clients should refetch.
      publishToAll({
        sessionId: ctx.sessionId,
        event: { type: 'config.changed' },
      });
      return { ok: true };
    }),

  /** AI throttle: the presets (for the picker) + the current level. Public so
   *  the Jobs UI can render it without admin, though `setThrottle` is admin. */
  throttle: publicProcedure.query(() => ({
    level: getThrottleLevel(),
    presets: THROTTLE_LEVELS.map((l) => {
      const p = THROTTLE_PRESETS[l];
      return { level: p.level, label: p.label, hint: p.hint };
    }),
  })),

  setThrottle: adminProcedure
    .input(z.object({ level: z.enum(THROTTLE_LEVELS) }))
    .mutation(({ input, ctx }) => {
      setThrottleLevel(input.level);
      publishToAll({ sessionId: ctx.sessionId, event: { type: 'config.changed' } });
      return { ok: true };
    }),

  /** The chosen screensaver color grade (a `screensaver-looks` key). Public so
   *  the screensaver can read it; `setScreensaverLook` is admin-only and fans
   *  out `config.changed` so an open screensaver re-grades live. */
  screensaverLook: publicProcedure.query(() => ({ look: getScreensaverLook() })),

  setScreensaverLook: adminProcedure
    .input(z.object({ look: z.string() }))
    .mutation(({ input, ctx }) => {
      setScreensaverLook(input.look); // throws on an unknown look
      publishToAll({ sessionId: ctx.sessionId, event: { type: 'config.changed' } });
      return { ok: true };
    }),

  /** The admin run-tree layout (group/step order + unchecked steps), as an
   *  opaque JSON string the client owns. Admin-only — it's an operator setting,
   *  not something the app reads. */
  pipelineLayout: adminProcedure.query(() => ({ layout: getPipelineLayout() })),

  setPipelineLayout: adminProcedure
    .input(z.object({ layout: z.string().max(16_384) }))
    .mutation(({ input }) => {
      setPipelineLayout(input.layout); // throws on garbage / oversize
      return { ok: true };
    }),
});
