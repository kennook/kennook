import { DuplicatesReview } from '@/components/admin/DuplicatesReview';

export default function AdminDuplicatesPage() {
  return (
    <div>
      <h1 className="text-2xl font-semibold text-zinc-100 mb-2">Duplicates</h1>
      <p className="text-sm text-zinc-400 mb-6">
        The same photo or video stored more than once: re-encoded, resized, cropped or renamed.
        Exact byte-for-byte copies are already skipped when indexing.
      </p>
      <DuplicatesReview />
    </div>
  );
}
