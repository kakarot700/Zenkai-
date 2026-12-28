import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  BsBell,
  BsBellFill,
  BsBookmarkHeart,
  BsCalendar3,
  BsCalendarWeek,
  BsDropletHalf,
  BsGrid3X3Gap,
  BsHouseDoor,
  BsSearch,
} from "react-icons/bs";
import Logo from "./Logo";
import ProfileAvatar from "./ProfileAvatar";
import PWAInstallButton from "./PWAInstallButton";
import useNotifications from "@/lib/notifications";
import usePalette from "@/lib/palette";
import { subscribeScroll } from "@/lib/scrollHub";
import { Segmented } from "./ui";

const AccountMenu = lazy(() => import("./AccountMenu"));
const GlassSettings = lazy(() => import("./GlassSettings"));
const NotificationCenter = lazy(() => import("./NotificationCenter"));

type Section = "discover" | "browse" | "schedule" | "seasons" | "library";
type Popover = "notifications" | "profile" | "appearance" | null;

const SECTION_TABS = [
  { id: "discover" as const, label: "Discover" },
  { id: "browse" as const, label: "Browse" },
  { id: "schedule" as const, label: "Schedule" },
  { id: "seasons" as const, label: "Seasons" },
  { id: "library" as const, label: "Library" },
];

const BOTTOM_NAV = [
  { label: "Home", to: "/", icon: <BsHouseDoor size={18} /> },
  { label: "Browse", to: "/browse", icon: <BsGrid3X3Gap size={17} /> },
  { label: "Schedule", to: "/schedule", icon: <BsCalendarWeek size={16} /> },
  { label: "Seasons", to: "/seasons", icon: <BsCalendar3 size={17} /> },
  { label: "My list", to: "/mylist", icon: <BsBookmarkHeart size={17} /> },
];

export default function Navbar() {
  const navigate = useNavigate();
  const location = useLocation();
  const setPaletteOpen = usePalette((s) => s.setOpen);
  const unreadCount = useNotifications((s) =>
    s.items.reduce((acc, item) => acc + (item.read ? 0 : 1), 0)
  );
  const reminderCount = useNotifications((s) => Object.keys(s.reminders).length);

  const [scrolled, setScrolled] = useState(false);
  const [popover, setPopover] = useState<Popover>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const section: Section = location.pathname.startsWith("/schedule")
    ? "schedule"
    : location.pathname.startsWith("/seasons")
      ? "seasons"
      : /^\/(mylist|downloads|history|stats|settings)/.test(location.pathname)
        ? "library"
        : /^\/(browse|anime)/.test(location.pathname)
          ? "browse"
          : "discover";

  const dockIndex = /^\/(downloads|history|stats|settings)/.test(location.pathname)
    ? 4
    : location.pathname.startsWith("/anime")
      ? 1
      : BOTTOM_NAV.findIndex((link) =>
          link.to === "/"
            ? location.pathname === "/"
            : location.pathname.startsWith(link.to)
        );

  const scrolledRef = useRef(false);
  useEffect(() => {
    return subscribeScroll(({ scrollY }) => {
      const next = scrollY > 30;
      if (next !== scrolledRef.current) {
        scrolledRef.current = next;
        setScrolled(next);
      }
    });
  }, []);

  const closePopover = useCallback(() => {
    setPopover(null);
    triggerRef.current?.focus({ preventScroll: true });
  }, []);

  const togglePopover = (next: Exclude<Popover, null>, trigger: HTMLButtonElement) => {
    triggerRef.current = trigger;
    setPopover((current) => (current === next ? null : next));
  };

  useEffect(() => {
    setPopover(null);
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (!popover) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closePopover();
    };
    const onOutside = (event: PointerEvent) => {
      if (!toolbarRef.current?.contains(event.target as Node)) setPopover(null);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onOutside);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onOutside);
    };
  }, [popover, closePopover]);

  const goSection = (next: Section) => {
    const routes: Record<Section, string> = {
      discover: "/",
      browse: "/browse",
      schedule: "/schedule",
      seasons: "/seasons",
      library: "/mylist",
    };
    navigate(routes[next]);
  };

  const bellAriaLabel =
    unreadCount > 0
      ? `Notifications (${unreadCount} unread)`
      : "Notifications";

  return (
    <>
      <div
        className={`liquid-nav-scroll-edge ${scrolled ? "is-scrolled" : ""}`}
        aria-hidden="true"
      />
      <nav
        aria-label="Main navigation"
        className="app-top-safe-area pointer-events-none fixed inset-x-0 top-0 z-40 px-4 md:px-6"
      >
        <div className="liquid-nav-shell pointer-events-auto">
          <Link
            to="/"
            aria-label="Zenkai home"
            className="glass navbar-glass liquid-brand press justify-self-start"
          >
            <Logo />
            <span>
              zenkai<span className="liquid-brand__dot">.</span>
            </span>
          </Link>

          <div data-tour="nav-sections" className="liquid-navigation hidden md:block">
            <Segmented
              label="Main sections"
              segments={SECTION_TABS}
              value={section}
              onChange={goSection}
            />
          </div>

          <div ref={toolbarRef} className="relative justify-self-end">
            <div className="glass navbar-glass liquid-toolbar">
              <button
                type="button"
                onClick={() => {
                  setPopover(null);
                  setPaletteOpen(true);
                }}
                className="liquid-toolbar__button liquid-toolbar__search"
                aria-label="Search anime"
              >
                <BsSearch size={14} />
                <span className="hidden lg:inline">Search</span>
                <kbd className="hidden rounded-md bg-white/10 px-1 py-0.5 text-[9px] text-white/65 xl:inline">
                  ⌘K
                </kbd>
              </button>
              <span className="liquid-toolbar__divider" aria-hidden="true" />
              <PWAInstallButton
                variant="toolbar"
                className="hidden min-[360px]:inline-flex"
              />
              <button
                type="button"
                data-tour="nav-appearance"
                onClick={(event) => togglePopover("appearance", event.currentTarget)}
                aria-label="Liquid Glass appearance"
                aria-expanded={popover === "appearance"}
                aria-haspopup="dialog"
                title="Liquid Glass appearance"
                className="liquid-toolbar__button"
              >
                <BsDropletHalf size={16} />
              </button>
              <button
                type="button"
                data-tour="nav-notifications"
                onClick={(event) =>
                  togglePopover("notifications", event.currentTarget)
                }
                aria-label={bellAriaLabel}
                aria-expanded={popover === "notifications"}
                aria-haspopup="dialog"
                title={bellAriaLabel}
                className="liquid-toolbar__button relative"
              >
                {unreadCount > 0 ? <BsBellFill size={15} /> : <BsBell size={16} />}
                {unreadCount > 0 ? (
                  <span
                    aria-hidden="true"
                    className="tnum pointer-events-none absolute -right-0.5 -top-0.5 flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[10px] font-bold leading-none text-[#051829] shadow-sm"
                  >
                    {unreadCount > 9 ? "9+" : unreadCount}
                  </span>
                ) : reminderCount > 0 ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-2 top-1.5 h-1.5 w-1.5 rounded-full bg-[#a1d9d0]"
                  />
                ) : null}
              </button>
              <button
                type="button"
                data-tour="nav-profile"
                onClick={(event) => togglePopover("profile", event.currentTarget)}
                aria-label="Local profile"
                aria-expanded={popover === "profile"}
                aria-haspopup="dialog"
                className="liquid-toolbar__button"
              >
                <span className="h-[30px] w-[30px] overflow-hidden rounded-full ring-1 ring-white/30">
                  <ProfileAvatar />
                </span>
              </button>
            </div>

            {/* Popovers are siblings, never another glass sheet inside the toolbar. */}
            {popover && (
              <Suspense fallback={null}>
                {popover === "appearance" && <GlassSettings onClose={closePopover} />}
                {popover === "profile" && <AccountMenu visable onClose={closePopover} />}
                {popover === "notifications" && (
                  <NotificationCenter onClose={closePopover} />
                )}
              </Suspense>
            )}
          </div>
        </div>
      </nav>

      <nav
        aria-label="Mobile navigation"
        className="mobile-dock-safe-area fixed inset-x-0 bottom-0 z-40 flex justify-center md:hidden"
      >
        <div data-tour="mobile-dock" className="glass mobile-dock liquid-mobile-dock">
          <span
            className="liquid-selection"
            aria-hidden="true"
            style={{
              transform: `translateX(calc(6px + ${Math.max(0, dockIndex)} * var(--dock-step)))`,
              width: "var(--dock-item-width)",
              opacity: dockIndex < 0 ? 0 : 1,
            }}
          />
          {BOTTOM_NAV.map((link, index) => (
            <Link
              key={link.to}
              to={link.to}
              aria-label={link.label}
              aria-current={index === dockIndex ? "page" : undefined}
              className="liquid-dock-link"
            >
              {link.icon}
              <span>{link.label}</span>
            </Link>
          ))}
        </div>
      </nav>
    </>
  );
}
