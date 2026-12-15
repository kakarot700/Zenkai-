import { Link } from "react-router-dom";
import { BsBookmarkHeartFill, BsClockHistory, BsGear, BsGraphUpArrow } from "react-icons/bs";
import useCurrentUser from "@/hooks/useCurrentUser";
import useAuthStore from "@/hooks/useAuthStore";
import { useCloudSyncStore } from "@/components/CloudSyncBootstrap";
import useFocusTrap from "@/hooks/useFocusTrap";
import ProfileAvatar from "./ProfileAvatar";
import PWAInstallButton from "./PWAInstallButton";

interface AccountMenuProps {
  visable?: boolean;
  onClose?: () => void;
}

const LINKS = [
  { to: "/mylist", label: "My List", icon: <BsBookmarkHeartFill size={13} /> },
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
  const authUser = useAuthStore((state) => state.user);
  const syncStatus = useCloudSyncStore((state) => state.status);
  const trapRef = useFocusTrap<HTMLDivElement>(Boolean(visable));

  if (!visable) return null;

  return (
    <div ref={trapRef} role="dialog" aria-label="Account menu" tabIndex={-1} className="glass-strong liquid-light liquid-popover absolute right-0 top-[calc(100%+14px)] w-[280px] max-w-[calc(100vw-2rem)] p-5">
      <div className="flex items-center gap-3">
        <div className="h-10 w-10 overflow-hidden rounded-full">
          <ProfileAvatar />
        </div>
        <div className="min-w-0">
          <p className="truncate text-[14px] font-semibold text-[var(--ink)]">{authUser ? data.name : "Guest profile"}</p>
          <p className="truncate text-[11.5px] text-[var(--ink-soft)]">
            {authUser?.email ?? "Saved on this device"}
          </p>
        </div>
      </div>

      <p className="mt-3 text-[11.5px] leading-relaxed text-[var(--ink-soft)]">
        {authUser
          ? syncStatus === "error" ? "Cloud sync needs attention." : syncStatus === "syncing" ? "Saving your library to your account…" : "Your library is connected to your account." 
          : "Your library stays on this device until you sign in."}
      </p>

      <div className="mt-3 border-t border-white/[0.07] pt-1.5">
        <Link to="/account" className="flex items-center justify-between rounded-xl px-2 py-2 text-[13px] font-semibold text-[var(--ink)] transition hover:bg-white/[0.05]" onClick={onClose}>
          <span>{authUser ? "Manage account" : "Sign in / Create account"}</span>
          <span aria-hidden="true">›</span>
        </Link>
        {LINKS.map((l) => (
          <Link
            key={l.to}
            to={l.to}
            className="flex items-center gap-2.5 rounded-xl px-2 py-2 text-[13px] font-medium text-[var(--ink)] transition hover:bg-white/[0.05]"
          >
            <span className="text-[var(--ink-soft)]">{l.icon}</span>
            {l.label}
          </Link>
        ))}
        <div onClick={onClose}>
          <PWAInstallButton variant="menu" />
        </div>
      </div>
    </div>
  );
};

export default AccountMenu;