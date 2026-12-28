import { Link } from "react-router-dom";
import { BsBookmarkHeartFill, BsClockHistory, BsCloudArrowDown, BsCompass, BsGear, BsGraphUpArrow } from "react-icons/bs";
import useCurrentUser from "@/hooks/useCurrentUser";
import useAuthStore from "@/hooks/useAuthStore";
import useFocusTrap from "@/hooks/useFocusTrap";
import { useSpotlightTourStore } from "@/lib/spotlightTourStore";
import ProfileAvatar from "./ProfileAvatar";
import PWAInstallButton from "./PWAInstallButton";

interface AccountMenuProps {
  visable?: boolean;
  onClose?: () => void;
}

const LINKS = [
  { to: "/mylist", label: "My List", icon: <BsBookmarkHeartFill size={13} /> },
  { to: "/downloads", label: "Offline Vault", icon: <BsCloudArrowDown size={13} /> },
  { to: "/history", label: "Watch history", icon: <BsClockHistory size={13} /> },
  { to: "/stats", label: "Stats & achievements", icon: <BsGraphUpArrow size={13} /> },
  { to: "/settings", label: "Settings & Subtitles", icon: <BsGear size={13} /> },
];

/**
 * There are no accounts — this is a local profile card. It shows who is
 * watching and links to everything saved on this device.
 */
const AccountMenu: React.FC<AccountMenuProps> = ({ visable, onClose }) => {
  const { data } = useCurrentUser();
  const user = useAuthStore((state) => state.user);
  const setHubOpen = useSpotlightTourStore((s) => s.setHubOpen);
  const accountName = typeof user?.user_metadata?.display_name === "string" && user.user_metadata.display_name.trim()
    ? user.user_metadata.display_name.trim()
    : user?.email ?? data.name;
  const trapRef = useFocusTrap<HTMLDivElement>(Boolean(visable));

  if (!visable) return null;

  return (
    <div ref={trapRef} role="dialog" aria-label="Zenkai account" tabIndex={-1} className="glass-strong liquid-light liquid-popover absolute right-0 top-[calc(100%+14px)] w-[280px] max-w-[calc(100vw-2rem)] p-5">
      <div className="flex items-center gap-3">
        <div className="h-10 w-10 overflow-hidden rounded-full">
          <ProfileAvatar />
        </div>
        <div className="min-w-0">
          <p className="truncate text-[14px] font-semibold text-[var(--ink)]">{accountName}</p>
          <p className="truncate text-[11.5px] text-[var(--ink-soft)]">
            {user?.email ? "Zenkai account" : "Guest profile · This device"}
          </p>
        </div>
      </div>

      <p className="mt-3 text-[11.5px] leading-relaxed text-[var(--ink-soft)]">
        {user ? "Your personal library syncs across devices." : "Sign in to sync your list, history and preferences across devices."}
      </p>
      <Link to="/account" onClick={onClose} className="mt-3 flex items-center justify-center rounded-full bg-white px-4 py-2.5 text-[12px] font-bold text-[#15182b] transition hover:bg-white/90">
        {user ? "Manage account" : "Sign in / Create account"}
      </Link>

      <div className="mt-3 border-t border-white/[0.07] pt-1.5">
        {LINKS.map((l) => (
          <Link
            key={l.to}
            to={l.to}
            onClick={onClose}
            className="flex items-center gap-2.5 rounded-xl px-2 py-2 text-[13px] font-medium text-[var(--ink)] transition hover:bg-white/[0.05]"
          >
            <span className="text-[var(--ink-soft)]">{l.icon}</span>
            {l.label}
          </Link>
        ))}
        <button
          type="button"
          data-testid="open-tutorial-hub-btn"
          onClick={() => {
            onClose?.();
            setHubOpen(true);
          }}
          className="flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left text-[13px] font-medium text-[var(--ink)] transition hover:bg-white/[0.05]"
        >
          <span className="text-[var(--accent)]">
            <BsCompass size={13} />
          </span>
          All Feature Tutorials
        </button>
        <div onClick={onClose}>
          <PWAInstallButton variant="menu" />
        </div>
      </div>
    </div>
  );
};

export default AccountMenu;
