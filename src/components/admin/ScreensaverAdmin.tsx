'use client';

/**
 * The Screensaver admin page body. The master enable/disable switch sits at the
 * top; when it's off the whole feature is disabled everywhere, so the dependent
 * settings (lock passcode, custom clips) are dimmed and inert — they only matter
 * when the screensaver can actually run.
 *
 * The toggle writes the shared `screensaver.enabled` instance config (same key
 * the app reads to gate the S shortcut and the mirror), fanned out live.
 */

import { trpc } from '@/lib/trpc-client';
import { ScreensaverLockSettings } from './ScreensaverLockSettings';
import { CustomScreensaversCard } from './CustomScreensaversCard';
import { useState } from 'react';
import {
  SCREENSAVER_LOOKS, DEFAULT_SCREENSAVER_LOOK, lookFilter, colorLookKey, parseColorLook,
  type ColorizeStyle,
} from '@/lib/screensaver-looks';
import { ColorWheel } from './ColorWheel';

/** Select value standing for "a custom color from the wheel". */
const CUSTOM = '__custom';
const DEFAULT_CUSTOM: ColorLook = { hue: 200, saturation: 70, style: 'vivid' };
type ColorLook = { hue: number; saturation: number; style: ColorizeStyle };

export function ScreensaverAdmin() {
  const utils = trpc.useUtils();
  const config = trpc.config.list.useQuery();
  const enabled = config.data?.find((c) => c.key === 'screensaver.enabled')?.value ?? true;
  const lockToOrigin = config.data?.find((c) => c.key === 'screensaver.lockToOrigin')?.value ?? false;

  const lookQuery = trpc.config.screensaverLook.useQuery();
  const currentLook = lookQuery.data?.look ?? DEFAULT_SCREENSAVER_LOOK;
  const custom = parseColorLook(currentLook);
  // While dragging the wheel: the color being previewed, not yet saved.
  const [draft, setDraft] = useState<ColorLook | null>(null);
  const shown = draft ?? custom ?? DEFAULT_CUSTOM;
  const previewLook = draft ? colorLookKey(draft.hue, draft.saturation, draft.style) : currentLook;
  const commitColor = (c: ColorLook) =>
    setLook.mutate(
      { look: colorLookKey(c.hue, c.saturation, c.style) },
      { onSettled: () => setDraft(null) },
    );

  const set = trpc.config.set.useMutation({
    onMutate: async ({ key, value }) => {
      await utils.config.list.cancel();
      const prev = utils.config.list.getData();
      utils.config.list.setData(undefined, (old) =>
        old?.map((c) => (c.key === key ? { ...c, value } : c)),
      );
      return { prev };
    },
    onError: (_e, _v, ctx) => { if (ctx?.prev) utils.config.list.setData(undefined, ctx.prev); },
    onSettled: () => utils.config.list.invalidate(),
  });

  const setLook = trpc.config.setScreensaverLook.useMutation({
    onMutate: async ({ look }) => {
      await utils.config.screensaverLook.cancel();
      const prev = utils.config.screensaverLook.getData();
      utils.config.screensaverLook.setData(undefined, { look });
      return { prev };
    },
    onError: (_e, _v, ctx) => { if (ctx?.prev) utils.config.screensaverLook.setData(undefined, ctx.prev); },
    onSettled: () => utils.config.screensaverLook.invalidate(),
  });

  return (
    <div>
      {/* Master switch */}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-6 max-w-2xl
                      flex items-start justify-between gap-4 mb-6">
        <div className="min-w-0">
          <div className="text-sm font-medium text-zinc-100">Enable screensaver</div>
          <p className="text-xs text-zinc-500 mt-0.5 leading-relaxed">
            The walk-away screensaver. When off, the <kbd className="text-zinc-400">S</kbd>{' '}
            shortcut and the screensaver are disabled everywhere — the settings
            below don’t apply.
          </p>
        </div>
        <Toggle
          on={enabled}
          disabled={set.isPending || config.isLoading}
          label="Enable screensaver"
          onChange={(value) => set.mutate({ key: 'screensaver.enabled', value })}
        />
      </div>

      {/* Dependent settings — irrelevant while the screensaver is off. */}
      <div
        className={enabled ? '' : 'opacity-40 pointer-events-none select-none'}
        aria-disabled={!enabled}
      >
        {/* Appearance — a color grade ("look") applied over the footage, like a
            camera filter. Purely a GPU-composited CSS filter; the media itself
            is never touched. The preview swatch shows the grade live. */}
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-6 max-w-2xl mb-6">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="text-sm font-medium text-zinc-100">Look</div>
              <p className="text-xs text-zinc-500 mt-0.5 leading-relaxed">
                A color filter applied over the footage. <span className="text-zinc-400">Soften</span>{' '}
                dims and blurs it so it recedes into the background; the others are classic
                grades. Or tint it any color with the wheel below. Changes apply live.
              </p>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              {/* Live preview: a multi-hue gradient with the chosen grade applied,
                  so the tint is visible without launching the screensaver. */}
              <div
                aria-hidden
                className="w-16 h-10 rounded-md ring-1 ring-zinc-700 bg-black overflow-hidden"
              >
                <div
                  className="w-full h-full"
                  style={{
                    background:
                      'linear-gradient(135deg, #ef4444 0%, #f59e0b 25%, #22c55e 50%, #3b82f6 75%, #a855f7 100%)',
                    filter: lookFilter(previewLook) ?? undefined,
                  }}
                />
              </div>
              <select
                value={custom ? CUSTOM : currentLook}
                disabled={setLook.isPending || lookQuery.isLoading}
                onChange={(e) => setLook.mutate({
                  look: e.target.value === CUSTOM
                    ? colorLookKey(DEFAULT_CUSTOM.hue, DEFAULT_CUSTOM.saturation, DEFAULT_CUSTOM.style)
                    : e.target.value,
                })}
                aria-label="Screensaver look"
                className="bg-zinc-900 border border-zinc-700 rounded-md px-3 py-2 text-sm text-zinc-100
                           outline-none focus:border-zinc-500 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {Array.from(
                  SCREENSAVER_LOOKS.reduce((groups, l) => {
                    const g = l.group ?? '';
                    (groups.get(g) ?? groups.set(g, []).get(g)!).push(l);
                    return groups;
                  }, new Map<string, (typeof SCREENSAVER_LOOKS)[number][]>()),
                ).map(([group, looks]) =>
                  group ? (
                    <optgroup key={group} label={group}>
                      {looks.map((l) => (
                        <option key={l.key} value={l.key}>{l.label}</option>
                      ))}
                    </optgroup>
                  ) : (
                    looks.map((l) => (
                      <option key={l.key} value={l.key}>{l.label}</option>
                    ))
                  ),
                )}
                <optgroup label="Custom">
                  <option value={CUSTOM}>Custom color (wheel)…</option>
                </optgroup>
              </select>
            </div>
          </div>

          {/* Colorize: any hue × saturation, soft or vivid, solved into a
              filter chain at a constant dimness (src/lib/colorize.ts). Always
              shown; touching the wheel switches the look to that color. */}
          <div className="mt-5 pt-5 border-t border-zinc-800 flex items-center gap-6">
            <div className="shrink-0 flex flex-col items-center gap-3">
              <ColorWheel
                hue={shown.hue}
                saturation={shown.saturation}
                showMarker={!!custom || !!draft}
                disabled={lookQuery.isLoading}
                onChange={(hue, saturation) => setDraft({ hue, saturation, style: shown.style })}
                onCommit={(hue, saturation) => commitColor({ hue, saturation, style: shown.style })}
              />
              {/* Soft: highlights fade toward neutral, gentler color (the
                  original Colorize look). Vivid: color holds into the highlights. */}
              <div role="radiogroup" aria-label="Colorize style"
                   className="inline-flex rounded-md ring-1 ring-zinc-700 p-0.5 bg-zinc-950">
                {(['soft', 'vivid'] as const).map((st) => {
                  const on = shown.style === st;
                  return (
                    <button
                      key={st}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      disabled={lookQuery.isLoading}
                      onClick={() => commitColor({ hue: shown.hue, saturation: shown.saturation, style: st })}
                      className={`px-3 py-1 text-xs rounded capitalize transition
                                  ${on && (custom || draft)
                                    ? 'bg-zinc-700 text-zinc-100'
                                    : on ? 'bg-zinc-800 text-zinc-300' : 'text-zinc-500 hover:text-zinc-200'}`}
                    >
                      {st}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="min-w-0 flex-1 flex flex-col gap-3">
              {/* Bigger preview: a gray ramp + color ramp through the filter,
                  i.e. shadows → highlights as the footage will render. */}
              <div
                aria-hidden
                className="h-16 rounded-md ring-1 ring-zinc-700 overflow-hidden"
                style={{
                  background:
                    'linear-gradient(90deg, #000, #fff), ' +
                    'linear-gradient(135deg, #ef4444, #f59e0b, #22c55e, #3b82f6, #a855f7)',
                  backgroundSize: '100% 50%, 100% 50%',
                  backgroundPosition: 'top, bottom',
                  backgroundRepeat: 'no-repeat',
                  filter: lookFilter(previewLook) ?? undefined,
                }}
              />
              <div className="text-xs text-zinc-400 tabular-nums">
                {!custom && !draft && (
                  <span className="text-zinc-500">Pick any color on the wheel — </span>
                )}
                Hue <span className="text-zinc-100">{shown.hue}°</span>
                <span className="mx-2 text-zinc-700">·</span>
                Saturation <span className="text-zinc-100">{shown.saturation}%</span>
              </div>
              <p className="text-xs text-zinc-500 leading-relaxed">
                Drag around the wheel to pick the hue; toward the rim for stronger color,
                toward the centre for subtler (centre = black &amp; white). Arrow keys
                fine-tune. <span className="text-zinc-400">Soft</span> keeps it gentle with
                highlights fading to neutral; <span className="text-zinc-400">Vivid</span> holds
                the color into the highlights. Saved when you let go.
              </p>
            </div>
          </div>
        </div>

        {/* Dismissal control */}
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-6 max-w-2xl
                        flex items-start justify-between gap-4 mb-6">
          <div className="min-w-0">
            <div className="text-sm font-medium text-zinc-100">Only the starting device can dismiss</div>
            <p className="text-xs text-zinc-500 mt-0.5 leading-relaxed">
              When the screensaver is triggered, only the device that started it
              can dismiss it. Other connected devices show the screensaver but
              can’t exit it — they aren’t even prompted for the passcode. Off → any
              device can dismiss (with the passcode/password if one is set).
            </p>
          </div>
          <Toggle
            on={lockToOrigin}
            disabled={set.isPending || config.isLoading}
            label="Only the starting device can dismiss the screensaver"
            onChange={(value) => set.mutate({ key: 'screensaver.lockToOrigin', value })}
          />
        </div>

        <ScreensaverLockSettings />
        <CustomScreensaversCard />
      </div>
    </div>
  );
}

function Toggle({
  on, onChange, disabled, label,
}: {
  on: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={`relative shrink-0 w-11 h-6 rounded-full transition-colors
                  disabled:opacity-50 disabled:cursor-not-allowed
                  ${on ? 'bg-emerald-500' : 'bg-zinc-700'}`}
    >
      <span
        className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow
                    transition-transform ${on ? 'translate-x-5' : 'translate-x-0'}`}
      />
    </button>
  );
}
