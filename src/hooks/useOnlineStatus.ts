import { useEffect, useState } from "react";
import useConnectivity from "@/lib/connectivity";

export function useOnlineStatus(): boolean {
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const setOffline = useConnectivity((s) => s.setOffline);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      setOffline(false, false);
    };
    const handleOffline = () => {
      setIsOnline(false);
      setOffline(true, true);
    };

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, [setOffline]);

  return isOnline;
}
