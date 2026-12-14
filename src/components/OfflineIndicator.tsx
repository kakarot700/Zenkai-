import React from "react";
import { BsWifiOff } from "react-icons/bs";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";

/**
 * Non-intrusive connectivity pill that appears when the browser goes offline,
 * sitting clear of the floating mobile navigation dock.
 */
const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();

  if (isOnline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="glass-strong fixed bottom-[92px] left-4 z-50 flex items-center gap-2 rounded-full border border-amber-300/30 bg-[#1a2238]/90 px-3.5 py-2 text-[12px] font-medium text-amber-100 shadow-lg md:bottom-5"
    >
      <BsWifiOff size={13} className="shrink-0 text-amber-300" aria-hidden="true" />
      <span>Offline mode — cached data is being used</span>
    </div>
  );
};

export default OfflineIndicator;
