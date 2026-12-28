package app.otaku.anime;

import android.app.Application;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Application-scoped singleton host for the localhost OkHttp media proxy so
 * orientation changes, PiP transitions, and Activity recreation never tear
 * down active media streams or rotate the session token mid-playback.
 */
public class ZenkaiApplication extends Application {

    private static volatile LocalMediaProxyServer sharedProxy;
    private static final Object PROXY_LOCK = new Object();
    private static final ExecutorService STARTUP_EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "zenkai-proxy-init");
        t.setDaemon(true);
        return t;
    });

    @Override
    public void onCreate() {
        super.onCreate();
        // Start the local media proxy off the UI thread during process startup.
        STARTUP_EXECUTOR.execute(ZenkaiApplication::ensureLocalMediaProxyRunning);
    }

    public static LocalMediaProxyServer ensureLocalMediaProxyRunning() {
        LocalMediaProxyServer current = sharedProxy;
        if (current != null && current.isRunning()) {
            return current;
        }
        synchronized (PROXY_LOCK) {
            current = sharedProxy;
            if (current != null && current.isRunning()) {
                return current;
            }
            try {
                LocalMediaProxyServer next = new LocalMediaProxyServer();
                next.start();
                sharedProxy = next;
                return next;
            } catch (Throwable ignored) {
                /* Fall back cleanly to hosted /api/media relay if loopback bind fails */
                return null;
            }
        }
    }

    public static LocalMediaProxyServer getSharedLocalMediaProxy() {
        LocalMediaProxyServer current = sharedProxy;
        if (current != null && current.isRunning()) {
            return current;
        }
        return null;
    }

    @Override
    public void onTerminate() {
        synchronized (PROXY_LOCK) {
            LocalMediaProxyServer current = sharedProxy;
            sharedProxy = null;
            if (current != null) {
                current.stop();
            }
        }
        super.onTerminate();
    }
}
