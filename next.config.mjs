import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const pkg = require('./package.json');

// Build identity, captured at build time and inlined into both the client and
// server bundles via `env` below. The version comes from package.json; the
// build id is the short git sha.
//
// CRITICAL: this MUST be deterministic for a given commit. next.config.mjs is
// evaluated separately for the client and server compilation passes (and again
// at `next start`), so anything non-deterministic here (e.g. Date.now()) bakes
// DIFFERENT ids into the client vs server bundles — and the reload prompt then
// compares two ids that never match, showing a banner that can't be dismissed.
// The git sha is stable across all of those evaluations. Same-commit rebuilds
// share an id (fine — the code is identical); real releases bump the commit AND
// package.json version, both of which the prompt keys off.
function computeBuildId() {
  try {
    const sha = execSync('git rev-parse --short HEAD', {
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim();
    if (sha) return sha;
  } catch { /* not a git checkout / git unavailable */ }
  return 'dev';
}

// Desktop surface fingerprint — lets a laptop/desktop tab skip the reload
// prompt when a release only touched mobile (see ReloadPrompt). It hashes the
// committed tree (git object ids, so deterministic per commit like the build
// id) of everything that can change the code a DESKTOP tab runs, leaving out:
//   - src/components/mobile/**  mobile-only UI (loaded via a separate chunk)
//   - src/server/**, src/app/api/**  server-only: if the desktop client code
//     is byte-identical, reloading would hand it the very same code, so
//     server changes alone never need a desktop reload
//   - package.json  its version bumps every release; real (minor/major) bumps
//     still force a reload through the semver check
//   - docs, scripts, README etc. — don't ship to the browser
// Anything shared (src/lib, src/components outside mobile/, configs, the
// lockfile) is included, so a shared change reloads everyone.
function computeDesktopFingerprint() {
  try {
    const EXCLUDE = ['src/components/mobile/', 'src/server/', 'src/app/api/'];
    const listing = execSync(
      'git ls-tree -r HEAD -- src next.config.mjs tailwind.config.ts postcss.config.mjs ' +
        'tsconfig.json pnpm-lock.yaml',
      { stdio: ['ignore', 'pipe', 'ignore'] },
    ).toString()
      .split('\n')
      // "<mode> <type> <oid>\t<path>" — keep lines whose path isn't excluded.
      .filter((l) => l && !EXCLUDE.some((x) => l.split('\t')[1]?.startsWith(x)))
      .join('\n');
    if (listing) return createHash('sha256').update(listing).digest('hex').slice(0, 12);
  } catch { /* not a git checkout / git unavailable */ }
  return 'dev';
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Next.js 15: 'serverExternalPackages' (stable) replaces the old
  // 'experimental.serverComponentsExternalPackages'.
  serverExternalPackages: [
    'sqlite-vec',
    '@huggingface/transformers',
    'sharp',
  ],
  // The LAN-discovery deps are Node-only and must NEVER be bundled — webpack
  // can't resolve their Node built-ins (os / dgram / dns). `serverExternalPackages`
  // doesn't reliably cover the `instrumentation.ts` compilation, so force them
  // external for EVERY server webpack pass here. They're `require()`d from
  // node_modules at runtime, where Node resolves the built-ins natively.
  // (`bonjour-service` being external means its transitive `multicast-dns` /
  // `dns-packet` are never followed either.)
  webpack: (config, { isServer }) => {
    if (isServer) {
      const pkgs = ['bonjour-service', 'multicast-dns', 'qrcode-terminal'];
      const prev = Array.isArray(config.externals)
        ? config.externals
        : [config.externals].filter(Boolean);
      config.externals = [
        ...prev,
        ...pkgs,
        // Externalize the `node:` URI scheme. The instrumentation.ts server
        // compilation (in dev) otherwise throws UnhandledSchemeError on
        // `node:os` from discovery.ts; Node resolves `node:*` natively at
        // runtime, so a plain require is correct.
        ({ request }, cb) =>
          request && request.startsWith('node:')
            ? cb(null, 'commonjs ' + request)
            : cb(),
      ];
    }
    return config;
  },
  // Hide the dev-mode indicator in the corner. It's useful when actively
  // debugging route compilation, but mostly just gets in the way of UI.
  devIndicators: false,
  // Inlined into client + server bundles. Read via src/lib/version.ts.
  env: {
    NEXT_PUBLIC_KENNOOK_VERSION: pkg.version,
    NEXT_PUBLIC_KENNOOK_BUILD_ID: computeBuildId(),
    NEXT_PUBLIC_KENNOOK_DESKTOP_FP: computeDesktopFingerprint(),
  },
  // Toggle distDir via env so `pnpm build:prod` / `pnpm start:prod` can
  // run side-by-side with `pnpm dev` without trashing each other's
  // build cache. Both prod scripts set KENNOOK_PROD=1 → `.next-prod`;
  // dev leaves it unset → default `.next`. The upgrade job sets
  // KENNOOK_BUILD_STAGING=1 to build into `.next-prod-staging` instead, so
  // the rebuild never disturbs the live `.next-prod` the prod server serves
  // from — it's swapped into place only at the very end (see scripts/upgrade.ts).
  // KENNOOK_DIST_DIR is an explicit escape hatch for running an extra server
  // alongside the usual dev/prod pair (e.g. a cloud-test dev server on its own
  // port) without sharing — and clobbering — their build dirs.
  distDir: process.env.KENNOOK_DIST_DIR
    ?? (process.env.KENNOOK_BUILD_STAGING === '1'
      ? '.next-prod-staging'
      : process.env.KENNOOK_PROD === '1' ? '.next-prod' : '.next'),
};

export default nextConfig;
