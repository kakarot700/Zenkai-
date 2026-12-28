package app.otaku.anime;

import android.content.Context;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

import app.otaku.anime.download.DownloadUrlValidator;

/**
 * Capacitor plugin exposing Android WorkManager Smart Commute Auto-Sync
 * configuration, queue management, manual trigger, cancellation, and status
 * inspection to the TypeScript client.
 *
 * Designed to be registered in MainActivity during the integration pass.
 */
@CapacitorPlugin(name = "CommuteSync")
public class CommuteSyncPlugin extends Plugin {

    private CommuteSyncWorker.QueueStore getStore() {
        Context ctx = getContext();
        if (ctx == null) return null;
        return new CommuteSyncWorker.QueueStore(ctx);
    }

    @PluginMethod
    public void configure(PluginCall call) {
        Context ctx = getContext();
        CommuteSyncWorker.QueueStore store = getStore();
        if (ctx == null || store == null) {
            call.reject("Android context unavailable.");
            return;
        }

        CommuteSyncWorker.CommuteConfig cfg = store.loadConfig();
        if (call.hasOption("enabled")) {
            cfg.enabled = Boolean.TRUE.equals(call.getBoolean("enabled", cfg.enabled));
        }
        if (call.hasOption("maxEpisodes")) {
            Integer maxEp = call.getInt("maxEpisodes", cfg.maxEpisodes);
            if (maxEp != null) cfg.maxEpisodes = maxEp;
        }
        if (call.hasOption("intervalHours")) {
            Integer hours = call.getInt("intervalHours", cfg.intervalHours);
            if (hours != null) cfg.intervalHours = hours;
        }
        if (call.hasOption("wifiOnly")) {
            cfg.wifiOnly = Boolean.TRUE.equals(call.getBoolean("wifiOnly", cfg.wifiOnly));
        }
        if (call.hasOption("requiresBatteryNotLow")) {
            cfg.requiresBatteryNotLow = Boolean.TRUE.equals(
                call.getBoolean("requiresBatteryNotLow", cfg.requiresBatteryNotLow)
            );
        }
        if (call.hasOption("requiresCharging")) {
            cfg.requiresCharging = Boolean.TRUE.equals(
                call.getBoolean("requiresCharging", cfg.requiresCharging)
            );
        }
        if (call.hasOption("maxHeight")) {
            Integer maxH = call.getInt("maxHeight", cfg.maxHeight);
            if (maxH != null) cfg.maxHeight = maxH;
        }

        cfg.normalize();
        store.saveConfig(cfg);

        if (cfg.enabled) {
            CommuteSyncWorker.schedulePeriodic(ctx, cfg);
        } else {
            CommuteSyncWorker.cancelAll(ctx);
        }

        call.resolve(serializeStatus(store.loadStatus()));
    }

    @PluginMethod
    public void setQueue(PluginCall call) {
        CommuteSyncWorker.QueueStore store = getStore();
        if (store == null) {
            call.reject("Android context unavailable.");
            return;
        }

        JSArray episodesArr = call.getArray("episodes");
        boolean replace = Boolean.TRUE.equals(call.getBoolean("replace", true));

        List<CommuteSyncWorker.CommuteEpisodeItem> incoming = new ArrayList<>();
        if (episodesArr != null) {
            for (int i = 0; i < episodesArr.length(); i++) {
                JSONObject raw = episodesArr.optJSONObject(i);
                if (raw == null) continue;
                CommuteSyncWorker.CommuteEpisodeItem item = CommuteSyncWorker.CommuteEpisodeItem.fromJson(raw);
                if (item.resolvePrimaryUrl() != null) {
                    incoming.add(item);
                }
            }
        }

        List<CommuteSyncWorker.CommuteEpisodeItem> existing = store.loadQueue();
        List<CommuteSyncWorker.CommuteEpisodeItem> merged = CommuteSyncWorker.mergeQueue(
            existing,
            incoming,
            replace
        );
        store.saveQueue(merged);

        JSObject ret = new JSObject();
        ret.put("count", merged.size());
        ret.put("queue", serializeQueue(merged));
        call.resolve(ret);
    }

    @PluginMethod
    public void enqueueEpisode(PluginCall call) {
        CommuteSyncWorker.QueueStore store = getStore();
        if (store == null) {
            call.reject("Android context unavailable.");
            return;
        }

        JSObject episodeObj = call.getObject("episode");
        if (episodeObj == null) {
            call.reject("Missing episode payload.");
            return;
        }

        CommuteSyncWorker.CommuteEpisodeItem item = CommuteSyncWorker.CommuteEpisodeItem.fromJson(episodeObj);
        if (item.resolvePrimaryUrl() == null) {
            call.reject("Only public HTTPS mediaUrl or playlistUrl values are permitted.");
            return;
        }

        List<CommuteSyncWorker.CommuteEpisodeItem> existing = store.loadQueue();
        List<CommuteSyncWorker.CommuteEpisodeItem> single = new ArrayList<>();
        single.add(item);
        List<CommuteSyncWorker.CommuteEpisodeItem> merged = CommuteSyncWorker.mergeQueue(
            existing,
            single,
            false
        );
        store.saveQueue(merged);

        JSObject ret = new JSObject();
        ret.put("jobId", item.resolveJobId());
        ret.put("count", merged.size());
        call.resolve(ret);
    }

    @PluginMethod
    public void removeEpisode(PluginCall call) {
        CommuteSyncWorker.QueueStore store = getStore();
        if (store == null) {
            call.reject("Android context unavailable.");
            return;
        }

        String jobId = call.getString("jobId", "");
        if (jobId == null || jobId.trim().isEmpty()) {
            call.reject("Missing jobId.");
            return;
        }
        String target = jobId.trim();

        List<CommuteSyncWorker.CommuteEpisodeItem> queue = store.loadQueue();
        boolean removed = false;
        Iterator<CommuteSyncWorker.CommuteEpisodeItem> it = queue.iterator();
        while (it.hasNext()) {
            CommuteSyncWorker.CommuteEpisodeItem item = it.next();
            if (target.equals(item.resolveJobId())) {
                it.remove();
                removed = true;
            }
        }
        if (removed) {
            store.saveQueue(queue);
        }

        JSObject ret = new JSObject();
        ret.put("removed", removed);
        ret.put("count", queue.size());
        call.resolve(ret);
    }

    @PluginMethod
    public void markWatched(PluginCall call) {
        CommuteSyncWorker.QueueStore store = getStore();
        if (store == null) {
            call.reject("Android context unavailable.");
            return;
        }

        String jobId = call.getString("jobId", "");
        String animeId = call.getString("animeId", "");
        Integer ep = call.getInt("ep", 0);
        boolean removeFromQueue = Boolean.TRUE.equals(call.getBoolean("removeFromQueue", false));

        List<CommuteSyncWorker.CommuteEpisodeItem> queue = store.loadQueue();
        boolean updated = false;
        long now = System.currentTimeMillis();

        Iterator<CommuteSyncWorker.CommuteEpisodeItem> it = queue.iterator();
        while (it.hasNext()) {
            CommuteSyncWorker.CommuteEpisodeItem item = it.next();
            boolean matchesJob = jobId != null && !jobId.trim().isEmpty()
                && jobId.trim().equals(item.resolveJobId());
            boolean matchesEp = animeId != null && !animeId.trim().isEmpty()
                && ep != null && ep > 0
                && animeId.trim().equals(item.animeId)
                && ep == item.ep;
            if (matchesJob || matchesEp) {
                if (removeFromQueue) {
                    it.remove();
                } else {
                    item.watched = true;
                    item.updatedAt = now;
                }
                updated = true;
            }
        }

        if (updated) {
            store.saveQueue(queue);
        }

        JSObject ret = new JSObject();
        ret.put("updated", updated);
        ret.put("count", queue.size());
        call.resolve(ret);
    }

    @PluginMethod
    public void triggerSyncNow(PluginCall call) {
        Context ctx = getContext();
        CommuteSyncWorker.QueueStore store = getStore();
        if (ctx == null || store == null) {
            call.reject("Android context unavailable.");
            return;
        }

        boolean bypassConstraints = Boolean.TRUE.equals(call.getBoolean("bypassConstraints", false));
        CommuteSyncWorker.CommuteConfig cfg = store.loadConfig();

        if (!DownloadUrlValidator.hasEnoughStorage(ctx, DownloadUrlValidator.MIN_FREE_STORAGE_BYTES)) {
            call.reject("Not enough free storage space for commute sync.");
            return;
        }

        CommuteSyncWorker.triggerNow(ctx, cfg, bypassConstraints);

        JSObject ret = new JSObject();
        ret.put("scheduled", true);
        ret.put("bypassConstraints", bypassConstraints);
        call.resolve(ret);
    }

    @PluginMethod
    public void cancelSync(PluginCall call) {
        Context ctx = getContext();
        CommuteSyncWorker.QueueStore store = getStore();
        if (ctx == null || store == null) {
            call.reject("Android context unavailable.");
            return;
        }

        boolean clearQueue = Boolean.TRUE.equals(call.getBoolean("clearQueue", false));
        boolean disablePeriodic = Boolean.TRUE.equals(call.getBoolean("disablePeriodic", false));

        CommuteSyncWorker.cancelAll(ctx);
        if (clearQueue) {
            store.clearQueue();
        }
        if (disablePeriodic) {
            CommuteSyncWorker.CommuteConfig cfg = store.loadConfig();
            cfg.enabled = false;
            store.saveConfig(cfg);
        }

        JSObject ret = new JSObject();
        ret.put("cancelled", true);
        ret.put("clearedQueue", clearQueue);
        call.resolve(ret);
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        CommuteSyncWorker.QueueStore store = getStore();
        if (store == null) {
            call.reject("Android context unavailable.");
            return;
        }
        call.resolve(serializeStatus(store.loadStatus()));
    }

    private static JSArray serializeQueue(List<CommuteSyncWorker.CommuteEpisodeItem> queue) {
        JSArray arr = new JSArray();
        for (CommuteSyncWorker.CommuteEpisodeItem item : queue) {
            arr.put(item.toJson());
        }
        return arr;
    }

    private static JSObject serializeStatus(CommuteSyncWorker.SyncStatusSnapshot snap) {
        JSObject obj = new JSObject();
        obj.put("config", snap.config.toJson());
        obj.put("queue", serializeQueue(snap.queue));

        int pendingCount = 0;
        int syncedCount = 0;
        for (CommuteSyncWorker.CommuteEpisodeItem item : snap.queue) {
            if ("synced".equals(item.status)) {
                syncedCount += 1;
            } else if (!item.watched) {
                pendingCount += 1;
            }
        }
        obj.put("pendingCount", pendingCount);
        obj.put("syncedCount", syncedCount);
        obj.put("lastRunAt", snap.lastRunAt);
        obj.put("lastSyncedCount", snap.lastSyncedCount);
        if (snap.lastError != null) {
            obj.put("lastError", snap.lastError);
        }
        return obj;
    }
}
