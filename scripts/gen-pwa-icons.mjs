#!/usr/bin/env node
/**
 * Generate the PWA app icons from public/favicon.svg (a square 256×256 mark on a
 * dark rounded ground). Run after changing the logo:  node scripts/gen-pwa-icons.mjs
 *
 *   icon-192.png            — standard 192²   (purpose: any)
 *   icon-512.png            — standard 512²   (purpose: any)
 *   icon-512-maskable.png   — 512² with the mark padded into the maskable safe
 *                             zone on a full-bleed #1A1815 ground (purpose: maskable)
 *   apple-touch-icon.png    — 180², OPAQUE full-bleed (iOS home screen rounds the
 *                             corners itself and paints transparency black)
 *
 * Installed-PWA status is what grants Chrome autoplay-with-sound that survives a
 * reload (our auto-update), so these exist to make KenNook installable.
 */
import sharp from 'sharp';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const baseSvg = readFileSync(new URL('../public/favicon.svg', import.meta.url), 'utf8');
const out = (name) => fileURLToPath(new URL(`../public/${name}`, import.meta.url));

/*
 * Two variants. The `local` set is for the home-network app (installed from
 * local.<vanity>): a green ground plus a house badge, so it's never mistaken
 * for the regular (remote) app on a home screen.
 */
const HOUSE_BADGE = `
  <g transform="translate(176 176)">
    <circle cx="36" cy="36" r="38" fill="#EFE6CE"/>
    <path d="M36 14 L60 34 L53 34 L53 58 L41 58 L41 44 L31 44 L31 58 L19 58 L19 34 L12 34 Z" fill="#14532D"/>
  </g>`;
const VARIANTS = {
  '': { bg: '#1A1815', svg: baseSvg },
  '-local': {
    bg: '#14532D',
    svg: baseSvg.replace('fill="#1A1815"', 'fill="#14532D"').replace('</svg>', `${HOUSE_BADGE}</svg>`),
  },
};

let svg = baseSvg;
let BG = '#1A1815';

async function render(size) {
  // High render density so the SVG rasterizes crisply, then fit to size.
  return sharp(Buffer.from(svg), { density: 512 }).resize(size, size, { fit: 'contain', background: BG });
}

async function main() {
  for (const [suffix, v] of Object.entries(VARIANTS)) {
    svg = v.svg; BG = v.bg;
    await writeSet(suffix);
  }
  console.log('✓ PWA icons written to public/ (regular + -local variants)');
}

async function writeSet(sfx) {
  await (await render(192)).png().toFile(out(`icon-192${sfx}.png`));
  await (await render(512)).png().toFile(out(`icon-512${sfx}.png`));

  // Maskable: shrink the mark to ~80% and center it on a full-bleed ground so a
  // circular/rounded mask can't clip the logo.
  const inner = await (await render(410)).png().toBuffer();
  await sharp({ create: { width: 512, height: 512, channels: 4, background: BG } })
    .composite([{ input: inner, gravity: 'center' }])
    .png()
    .toFile(out(`icon-512-maskable${sfx}.png`));

  // iOS home-screen icon: 180² opaque, mark at ~85% so the OS corner rounding
  // doesn't clip the favicon's own rounded ground.
  const appleInner = await (await render(154)).png().toBuffer();
  await sharp({ create: { width: 180, height: 180, channels: 3, background: BG } })
    .composite([{ input: appleInner, gravity: 'center' }])
    .flatten({ background: BG })
    .removeAlpha()
    .png()
    .toFile(out(`apple-touch-icon${sfx}.png`));
}

main().catch((e) => { console.error(e); process.exit(1); });
