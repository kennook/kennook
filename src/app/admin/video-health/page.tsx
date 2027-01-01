import { VideoHealth } from '@/components/admin/VideoHealth';

export default function AdminVideoHealthPage() {
  return (
    <div>
      <h1 className="text-2xl font-semibold text-zinc-100 mb-2">Video health</h1>
      <p className="text-sm text-zinc-400 mb-6">
        Videos that failed to play and couldn’t be sorted out automatically, plus the ones KenNook excluded or repaired.
      </p>
      <VideoHealth />
    </div>
  );
}
