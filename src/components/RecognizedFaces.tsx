'use client';

/**
 * "Recognized" section at the top of the viewer info panel — the people the
 * face pipeline clustered into the current PHOTO, as a row of avatar chips.
 * (Face recognition runs on photos only; videos never get clustered faces, so
 * the parent renders this for photos — but it still self-guards by rendering
 * nothing on an empty result.) Clicking a chip filters the gallery to that
 * person (and closes the viewer), i.e. "show me all media of them". Renders
 * nothing when the item has no recognized people (or faces were never enriched
 * for this library), so the section only appears when it has something to show.
 */

import { trpc } from '@/lib/trpc-client';

interface Props {
  uuid: string;
  librarySlug: string;
  /** Filter the gallery to this person (parent owns the URL + closes the viewer). */
  onSelectPerson: (uuid: string) => void;
}

export function RecognizedFaces({ uuid, librarySlug, onSelectPerson }: Props) {
  const people = trpc.people.inItem.useQuery({ uuid, librarySlug });
  const list = people.data ?? [];
  if (list.length === 0) return null;

  return (
    <div data-kn-chrome="" className="flex flex-col gap-1.5">
      <div className="text-xs uppercase text-zinc-500 tracking-wider">Recognized</div>
      <div className="flex flex-wrap gap-1.5">
        {list.map((p) => (
          <button
            key={p.uuid}
            onClick={() => onSelectPerson(p.uuid)}
            title={p.name ? `See all media of ${p.name}` : 'See all media of this person'}
            className="group flex items-center gap-1.5 rounded-full bg-zinc-800 hover:bg-zinc-700
                       border border-zinc-700/60 pl-1 pr-2.5 py-1 text-xs text-zinc-200 transition
                       max-w-full"
          >
            <span className="relative w-6 h-6 rounded-full overflow-hidden bg-zinc-700 shrink-0
                             ring-1 ring-zinc-600 group-hover:ring-emerald-400 transition">
              {p.coverThumbnailUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={p.coverThumbnailUrl}
                  alt={p.name ?? 'Recognized person'}
                  loading="lazy"
                  className="absolute inset-0 w-full h-full object-cover"
                />
              ) : (
                <svg viewBox="0 0 24 24" className="absolute inset-0 w-full h-full p-1 text-zinc-400"
                     fill="none" stroke="currentColor" strokeWidth="1.5">
                  <circle cx="12" cy="8" r="3.5" />
                  <path d="M5 19.5a7 7 0 0 1 14 0" strokeLinecap="round" />
                </svg>
              )}
            </span>
            <span className="truncate">
              {p.name ?? <span className="text-zinc-400 italic">Unnamed</span>}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
