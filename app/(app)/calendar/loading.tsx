export default function Loading() {
  return (
    <div className="animate-pulse space-y-4" aria-busy="true" aria-label="Loading">
      <div className="h-11 w-56 rounded-xl bg-surface-2" />
      <div className="h-14 rounded-2xl bg-surface-2" />
      <div className="h-[32rem] rounded-2xl bg-surface-2" />
    </div>
  );
}
