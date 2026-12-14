package app.otaku.anime;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.ArrayList;
import java.util.Locale;

/**
 * Native Android voice search plugin for Zenkai.
 * Launches Android's system RecognizerIntent dialog so voice search works
 * reliably inside Capacitor WebView (where Web Speech API is unavailable).
 */
@CapacitorPlugin(name = "ZenkaiSpeech")
public class ZenkaiSpeechPlugin extends Plugin {

    private boolean canResolveRecognizer(Context ctx) {
        if (ctx == null) return false;
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        return intent.resolveActivity(ctx.getPackageManager()) != null;
    }

    @PluginMethod
    public void isAvailable(PluginCall call) {
        Context ctx = getContext();
        boolean available =
            canResolveRecognizer(ctx) ||
            (ctx != null && SpeechRecognizer.isRecognitionAvailable(ctx));
        JSObject ret = new JSObject();
        ret.put("available", available);
        call.resolve(ret);
    }

    @PluginMethod
    public void startListening(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null || !canResolveRecognizer(ctx)) {
            call.reject("Voice search isn't installed on this Android device.");
            return;
        }

        String language = call.getString("language", Locale.getDefault().toLanguageTag());
        String prompt = call.getString("prompt", "Say an anime title…");

        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(
            RecognizerIntent.EXTRA_LANGUAGE_MODEL,
            RecognizerIntent.LANGUAGE_MODEL_FREE_FORM
        );
        if (language != null && !language.trim().isEmpty()) {
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, language.trim());
        }
        if (prompt != null && !prompt.trim().isEmpty()) {
            intent.putExtra(RecognizerIntent.EXTRA_PROMPT, prompt.trim());
        }
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);

        try {
            startActivityForResult(call, intent, "handleSpeechResult");
        } catch (ActivityNotFoundException notFound) {
            call.reject("No voice recognition service available on this device.");
        } catch (Exception err) {
            call.reject(
                err.getMessage() != null ? err.getMessage() : "Couldn't open voice search."
            );
        }
    }

    @ActivityCallback
    private void handleSpeechResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject ret = new JSObject();

        if (result == null || result.getResultCode() != Activity.RESULT_OK) {
            ret.put("transcript", "");
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }

        Intent data = result.getData();
        ArrayList<String> matches = data != null
            ? data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)
            : null;
        String transcript = "";
        if (matches != null) {
            for (String candidate : matches) {
                if (candidate != null && !candidate.trim().isEmpty()) {
                    transcript = candidate.trim();
                    break;
                }
            }
        }

        ret.put("transcript", transcript);
        ret.put("cancelled", transcript.isEmpty());
        call.resolve(ret);
    }
}
