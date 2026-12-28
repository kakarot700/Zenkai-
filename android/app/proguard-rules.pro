# Preserve runtime annotations and reflection metadata required by Capacitor
-keepattributes *Annotation*,EnclosingMethod,Signature,InnerClasses,Exceptions,SourceFile,LineNumberTable

# Capacitor plugin discovery and reflective method/callback dispatch
-keep @com.getcapacitor.annotation.CapacitorPlugin public class * {
    public <init>();
    @com.getcapacitor.PluginMethod <methods>;
    @com.getcapacitor.annotation.PermissionCallback <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
    @com.getcapacitor.annotation.Permission <methods>;
}

-keep public class * extends com.getcapacitor.Plugin {
    public <init>();
    @com.getcapacitor.PluginMethod <methods>;
    @com.getcapacitor.annotation.PermissionCallback <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
}

# Keep WebView JavaScript bridge interfaces
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Preserve all Zenkai app classes, Capacitor plugins, workers, widgets, foreground services, local proxy, and download engine
-keep class app.otaku.anime.** { *; }
-keep class app.otaku.anime.LocalMediaProxyServer { *; }
-keep class app.otaku.anime.ZenkaiAudioPlaybackService { *; }
-keep class app.otaku.anime.ZenkaiHomeWidgetProvider { *; }
-keep public class * extends android.appwidget.AppWidgetProvider { *; }
-keep public class * extends android.app.Service { *; }

# Preserve Capacitor and Cordova runtime bridges
-keep class com.getcapacitor.** { *; }
-keep class com.capacitorjs.** { *; }
-keep class org.apache.cordova.** { *; }

# Preserve AndroidX WorkManager, Room, and App Startup initializers
-keep class androidx.work.** { *; }
-keep class androidx.room.** { *; }
-keep class androidx.startup.** { *; }

# Suppress optional JVM/Conscrypt/BouncyCastle warnings from OkHttp/Okio
-dontwarn okhttp3.**
-dontwarn okio.**

# Lean Media3 ExoPlayer + HLS keep rules (pure Java, zero .so)
-keep class androidx.media3.exoplayer.hls.HlsMediaSource$Factory { public <init>(androidx.media3.datasource.DataSource$Factory); }
-keep class androidx.media3.exoplayer.video.MediaCodecVideoRenderer { *; }
-keep class androidx.media3.exoplayer.audio.MediaCodecAudioRenderer { *; }
-dontwarn androidx.media3.**

