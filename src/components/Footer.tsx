import React from "react";
import { Link } from "react-router-dom";
import Logo from "./Logo";
import PWAInstallButton from "./PWAInstallButton";
import SystemStatus from "./SystemStatus";

const LINKS = [
  { label: "Browse", to: "/browse" },
  { label: "Schedule", to: "/schedule" },
  { label: "Seasons", to: "/seasons" },
  { label: "My list", to: "/mylist" },
  { label: "History", to: "/history" },
  { label: "Stats", to: "/stats" },
];

const NOTES = ["Catalog: AllAnime · Schedule: AniList", "Players: MegaPlay · VidSrc · Videasy · Embed.su"];

/**
 * Glass footer: wordmark, one row of links, and the live status pill.
 * `compact` is for immersive routes (watch, clips). Those pages do not carry
 * the floating mobile dock, so the bottom safe-area is dead space — and the
 * reader has just finished an episode, not arrived at the site. They get one
 * quiet bar instead of the full closing panel.
 */
const Footer: React.FC<{ compact?: boolean }> = ({ compact }) => {
  if (compact) {
    return (
      <footer className="site-footer-safe site-footer-safe--compact px-2.5 sm:px-4 md:px-6">
        <div className="glass mx-auto max-w-[1400px] rounded-[22px] px-4 py-2 md:px-5">
          {/* One identity row, one navigation row. The status pill never
              competes with the wordmark for the same line at 320px. */}
          <div className="flex items-center justify-between gap-3">
            <Link to="/" className="flex items-center gap-2 rounded-full py-1 pr-1">
              <Logo className="h-5 w-5" />
              <span className="text-[13px] font-semibold tracking-[-0.02em] text-white">
                zenkai<span className="text-[var(--accent)]">.</span>
              </span>
            </Link>
            <SystemStatus compact />
          </div>
          <nav className="mt-0.5 flex flex-wrap items-center gap-x-4">
            {LINKS.slice(0, 4).map((l) => (
              <Link
                key={l.to}
                to={l.to}
                className="inline-flex min-h-8 items-center text-[12px] font-medium text-[var(--ink-soft)] transition hover:text-white"
              >
                {l.label}
              </Link>
            ))}
          </nav>
        </div>
      </footer>
    );
  }

  return (
  <footer className="site-footer-safe px-2.5 sm:px-4 md:px-6">
    <div className="glass mx-auto max-w-[1400px] rounded-[26px] p-5 md:p-7">
      <div className="flex flex-col gap-6 md:flex-row md:items-start md:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <Logo className="h-7 w-7" />
            <p className="text-[16px] font-semibold tracking-[-0.02em] text-white">
              zenkai<span className="text-[var(--accent)]">.</span>
            </p>
          </div>
          <p className="mt-2 max-w-sm text-[12.5px] leading-relaxed text-[var(--ink-soft)]">
            A fan project. Sign in to sync your anime library across devices; guest data stays on this
            device.
          </p>
        </div>

        <nav className="flex flex-wrap gap-x-5 gap-y-2">
          {LINKS.map((l) => (
            <Link
              key={l.to}
              to={l.to}
              className="inline-flex min-h-11 items-center text-[12.5px] font-medium text-[var(--ink-soft)] transition hover:text-white"
            >
              {l.label}
            </Link>
          ))}
        </nav>
      </div>

      <div className="mt-7 flex flex-wrap items-center gap-x-4 gap-y-2">
        <SystemStatus />
        <PWAInstallButton variant="footer" />
        <p className="text-[11.5px] text-[var(--ink-soft)]">© 2026 Zenkai</p>
        {NOTES.map((n) => (
          <p key={n} className="text-[11.5px] text-[var(--ink-soft)]">
            {n}
          </p>
        ))}
      </div>
    </div>
  </footer>
  );
};

export default Footer;
