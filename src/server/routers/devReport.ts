import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { router, adminProcedure } from '@/server/trpc';
import { KENNOOK_VERSION, KENNOOK_BUILD_ID } from '@/lib/version';

/**
 * "Report to dev" — a quick note captured from a phone while testing, appended
 * to `data/dev-reports.md` (gitignored; never leaves this machine). The dev
 * picks the inbox up next session. Admin-only: it writes to disk.
 */
const DATA_ROOT = process.env.KENNOOK_DATA_ROOT ?? './data';
const REPORTS_PATH = path.join(DATA_ROOT, 'dev-reports.md');

const one = (s: string) => s.replace(/\s+/g, ' ').trim();

export const devReportRouter = router({
  submit: adminProcedure
    .input(z.object({
      kind: z.enum(['bug', 'idea']),
      note: z.string().trim().min(1).max(4000),
      context: z.object({
        path: z.string().max(2000),
        itemUuid: z.string().max(100).nullable(),
        itemName: z.string().max(500).nullable(),
        videoAtSec: z.number().nullable(),
        viewer: z.string().max(200).nullable(),
        viewport: z.string().max(50),
        userAgent: z.string().max(500),
        host: z.string().max(200),
      }),
    }))
    .mutation(({ input, ctx }) => {
      const c = input.context;
      const at = new Date().toISOString();
      const lines = [
        `## [ ] ${at} — ${input.kind === 'bug' ? 'Bug' : 'Idea'}`,
        '',
        input.note.trim(),
        '',
        `- page: \`${one(c.path)}\` on ${one(c.host)}`,
        c.itemUuid ? `- item: ${c.itemName ? `${one(c.itemName)} ` : ''}(\`${c.itemUuid}\`)${c.videoAtSec != null ? ` @ ${c.videoAtSec.toFixed(1)}s` : ''}` : null,
        c.viewer ? `- viewer: ${one(c.viewer)}` : null,
        `- device: ${one(c.userAgent)} · ${c.viewport}`,
        `- build: ${KENNOOK_VERSION} (${KENNOOK_BUILD_ID}) · user #${ctx.userId}`,
        '',
        '',
      ].filter((l) => l !== null);
      fs.mkdirSync(DATA_ROOT, { recursive: true });
      if (!fs.existsSync(REPORTS_PATH)) {
        fs.writeFileSync(REPORTS_PATH, '# KenNook dev reports\n\nNotes sent from the app\'s "Report to dev" button. Tick `[x]` when handled.\n\n');
      }
      fs.appendFileSync(REPORTS_PATH, lines.join('\n'));
      return { ok: true, at };
    }),
});
