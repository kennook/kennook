'use client';

import { useRef } from 'react';

/**
 * Hue/saturation wheel: angle = hue (0° at the top, clockwise, matching CSS
 * conic-gradient and HSL), distance from the centre = saturation (gray centre →
 * full color at the rim). Pointer-drag or arrow keys (←/→ hue, ↑/↓ saturation,
 * Shift for bigger steps).
 *
 * `onChange` fires continuously while dragging (for the live preview);
 * `onCommit` fires once on release / key press, so a drag is saved once instead
 * of on every pointer move.
 */
export function ColorWheel({
  hue, saturation, onChange, onCommit, size = 176, disabled = false, showMarker = true,
}: {
  hue: number;
  saturation: number;
  onChange: (hue: number, saturation: number) => void;
  onCommit: (hue: number, saturation: number) => void;
  size?: number;
  disabled?: boolean;
  /** Hide the selection dot (e.g. while a named preset, not a wheel color, is active). */
  showMarker?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const last = useRef<[number, number]>([hue, saturation]);

  const fromPointer = (e: React.PointerEvent): [number, number] => {
    const r = ref.current!.getBoundingClientRect();
    const dx = e.clientX - (r.left + r.width / 2);
    const dy = e.clientY - (r.top + r.height / 2);
    const h = Math.round(((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360);
    const s = Math.round(Math.min(1, Math.hypot(dx, dy) / (r.width / 2)) * 100);
    return [h, s];
  };

  const update = (hs: [number, number]) => { last.current = hs; onChange(hs[0], hs[1]); };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 10 : 1;
    let h = hue;
    let s = saturation;
    if (e.key === 'ArrowRight') h = (h + step) % 360;
    else if (e.key === 'ArrowLeft') h = (h - step + 360) % 360;
    else if (e.key === 'ArrowUp') s = Math.min(100, s + step);
    else if (e.key === 'ArrowDown') s = Math.max(0, s - step);
    else return;
    e.preventDefault();
    onChange(h, s);
    onCommit(h, s);
  };

  // Selected point, in px from the centre.
  const rad = (hue * Math.PI) / 180;
  const dist = (saturation / 100) * (size / 2);
  const x = Math.sin(rad) * dist;
  const y = -Math.cos(rad) * dist;

  return (
    <div
      ref={ref}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label="Tint color"
      aria-valuenow={hue}
      aria-valuemin={0}
      aria-valuemax={359}
      aria-valuetext={`Hue ${hue}°, saturation ${saturation}%`}
      aria-disabled={disabled}
      onKeyDown={disabled ? undefined : onKeyDown}
      onPointerDown={(e) => {
        if (disabled) return;
        dragging.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        update(fromPointer(e));
      }}
      onPointerMove={(e) => { if (dragging.current) update(fromPointer(e)); }}
      onPointerUp={() => {
        if (!dragging.current) return;
        dragging.current = false;
        onCommit(last.current[0], last.current[1]);
      }}
      onPointerCancel={() => { dragging.current = false; }}
      className={`relative shrink-0 rounded-full touch-none select-none outline-none
                  ring-1 ring-zinc-700 focus-visible:ring-2 focus-visible:ring-zinc-400
                  ${disabled ? 'opacity-50' : 'cursor-crosshair'}`}
      style={{
        width: size,
        height: size,
        background:
          'radial-gradient(circle closest-side, hsl(0 0% 45%), hsl(0 0% 45% / 0) 100%),' +
          'conic-gradient(hsl(0 90% 50%), hsl(60 90% 50%), hsl(120 90% 50%), hsl(180 90% 50%),' +
          ' hsl(240 90% 50%), hsl(300 90% 50%), hsl(360 90% 50%))',
      }}
    >
      {showMarker && <span
        aria-hidden
        className="absolute w-4 h-4 -ml-2 -mt-2 rounded-full ring-2 ring-white shadow-[0_0_0_1px_rgba(0,0,0,.6)]
                   pointer-events-none"
        style={{
          left: size / 2 + x,
          top: size / 2 + y,
          background: `hsl(${hue} ${saturation * 0.9}% 50%)`,
        }}
      />}
    </div>
  );
}
