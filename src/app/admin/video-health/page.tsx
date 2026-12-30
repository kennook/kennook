import { VideoHealth } from '@/components/admin/VideoHealth';

export default function AdminVideoHealthPage() {
  return (
    <div>
      <h1 className="text-2xl font-semibold text-zinc-100 mb-2">Video health</h1>
      <p className="text-sm text-zinc-400 mb-6">
        Videos that failed to play, and why: damaged, incomplete downloads, unsupported formats or missing files.
        Most failures are transient; the check tells them apart.
      </p>
      <VideoHealth />
    </div>
  );
}
