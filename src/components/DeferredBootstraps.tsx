import { lazy, Suspense, useEffect } from "react";
import AuthBootstrap from "@/components/AuthBootstrap";
import CloudSyncBootstrap from "@/components/CloudSyncBootstrap";
import NotificationBootstrap from "@/components/NotificationBootstrap";
import AndroidRuntimeBridge from "@/components/AndroidRuntimeBridge";
import useApiHealth from "@/server/health";

const DeviceHandoffBridge = lazy(() => import("@/components/DeviceHandoffBridge"));

const HealthBootstrap = () => {
  const runChecks = useApiHealth((s) => s.runChecks);
  useEffect(() => {
    void runChecks();
  }, [runChecks]);
  return null;
};

/**
 * Background bootstraps (auth session check, cloud sync, API health probe,
 * airing notifications, Capacitor Android listeners, cross-device handoff)
 * are lazy-loaded after first paint so they never bloat the entry bundle or block mobile FCP.
 */
export default function DeferredBootstraps() {
  return (
    <>
      <AuthBootstrap />
      <CloudSyncBootstrap />
      <HealthBootstrap />
      <NotificationBootstrap />
      <AndroidRuntimeBridge />
      <Suspense fallback={null}>
        <DeviceHandoffBridge />
      </Suspense>
    </>
  );
}
