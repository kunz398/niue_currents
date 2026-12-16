interface Props {
  /** 0..1 when known; shows a percentage and bar. */
  progress?: number;
}

export default function ChartLoading({ progress }: Props) {
  const percent = progress === undefined ? null : Math.round(progress * 100);
  return (
    <div role="status" className="flex flex-col items-center justify-center gap-2 h-full text-slate-400 text-xs">
      <span
        aria-hidden="true"
        className="w-5 h-5 rounded-full border-2 border-slate-600 border-t-sky-400 animate-spin"
      />
      <span>Loading…{percent !== null && ` ${percent}%`}</span>
      {percent !== null && (
        <span aria-hidden="true" className="w-32 h-1 rounded-full bg-slate-700 overflow-hidden">
          <span
            className="block h-full bg-sky-400"
            style={{ width: `${percent}%` }}
          />
        </span>
      )}
    </div>
  );
}
