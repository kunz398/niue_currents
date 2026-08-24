"use client";

interface Props {
  title?: string;
  onMenuClick?: () => void;
}

export default function ControlBar({ title = "Niue Ocean Circulation Forecast", onMenuClick }: Props) {
  return (
    <header className="flex items-center gap-3 px-3 sm:px-4 py-2 bg-[#1a1f2e] border-b border-[#2d3748] shrink-0">
      {/* Layers drawer toggle — only needed once the sidebar collapses off-canvas */}
      <button
        type="button"
        onClick={onMenuClick}
        aria-label="Toggle layers menu"
        className="md:hidden -ml-1 p-1.5 rounded text-slate-300 hover:bg-white/10 shrink-0"
      >
        <svg xmlns="http://www.w3.org/2000/svg" className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <line x1="3" y1="6" x2="21" y2="6" />
          <line x1="3" y1="12" x2="21" y2="12" />
          <line x1="3" y1="18" x2="21" y2="18" />
        </svg>
      </button>
      <span className="font-semibold text-sm text-white truncate min-w-0">{title}</span>
      <span className="text-[10px] bg-slate-700 text-slate-300 px-2 py-0.5 rounded-full font-mono shrink-0">

        CROCO
      </span>
    </header>
  );
}
