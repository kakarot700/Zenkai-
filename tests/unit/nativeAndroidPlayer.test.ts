import assert from "node:assert/strict";
import test from "node:test";
import {
  checkNativeAndroidPlayerSupported,
  isNativeAndroidPlayerSupported,
  launchNativeAndroidPlayer,
  type NativeAndroidPlayerLaunchOptions,
  type NativeAndroidPlayerWindowLike,
} from "../../src/lib/nativeAndroidPlayer";

test("nativeAndroidPlayer reports unsupported outside Android Capacitor runtime", async () => {
  assert.equal(isNativeAndroidPlayerSupported({}), false);
  const support = await checkNativeAndroidPlayerSupported({
    Capacitor: { getPlatform: () => "web", Plugins: {} },
  });
  assert.equal(support.supported, false);
});

test("nativeAndroidPlayer detects plugin, queries support, and normalizes playback return payload", async () => {
  let received: NativeAndroidPlayerLaunchOptions | null = null;
  const win: NativeAndroidPlayerWindowLike = {
    location: { origin: "https://zenkai.app" },
    Capacitor: {
      getPlatform: () => "android",
      isNativePlatform: () => true,
      Plugins: {
        ZenkaiNativePlayer: {
          isSupported: async () => ({ supported: true, apiLevel: 34, gles3: true }),
          play: async (opts) => {
            received = opts;
            return { positionSec: 412.5, durationSec: 1420, completed: false };
          },
        },
      },
    },
  };

  assert.equal(isNativeAndroidPlayerSupported(win), true);
  const support = await checkNativeAndroidPlayerSupported(win);
  assert.deepEqual(support, { supported: true, apiLevel: 34, gles3: true });

  const result = await launchNativeAndroidPlayer(
    {
      url: "  http://127.0.0.1:43210/stream.m3u8  ",
      headers: { Referer: "https://cdn.example/" },
      title: "Episode 1",
      startPositionSec: 120.25,
      preset: "crisp",
    },
    win
  );

  assert.deepEqual(result, { positionSec: 412.5, durationSec: 1420, completed: false });
  assert.ok(received);
  assert.equal((received as NativeAndroidPlayerLaunchOptions).url, "http://127.0.0.1:43210/stream.m3u8");
  assert.equal((received as NativeAndroidPlayerLaunchOptions).weightsBaseUrl, "https://zenkai.app/weights");
  assert.equal((received as NativeAndroidPlayerLaunchOptions).preset, "crisp");
});

test("nativeAndroidPlayer defaults omitted or blank preset to off", async () => {
  const receivedPresets: Array<string | undefined> = [];
  const win: NativeAndroidPlayerWindowLike = {
    location: { origin: "https://zenkai.app" },
    Capacitor: {
      getPlatform: () => "android",
      isNativePlatform: () => true,
      Plugins: {
        ZenkaiNativePlayer: {
          isSupported: async () => ({ supported: true }),
          play: async (opts) => {
            receivedPresets.push(opts.preset);
            return { positionSec: 0, durationSec: 100, completed: false };
          },
        },
      },
    },
  };

  await launchNativeAndroidPlayer({ url: "http://127.0.0.1:43210/stream.m3u8" }, win);
  await launchNativeAndroidPlayer({ url: "http://127.0.0.1:43210/stream.m3u8", preset: "   " }, win);
  assert.deepEqual(receivedPresets, ["off", "off"]);
});

test("nativeAndroidPlayer rejects empty stream URL cleanly", async () => {
  const win: NativeAndroidPlayerWindowLike = {
    Capacitor: {
      getPlatform: () => "android",
      Plugins: {
        ZenkaiNativePlayer: {
          isSupported: async () => ({ supported: true }),
          play: async () => ({ positionSec: 0, durationSec: 0, completed: false }),
        },
      },
    },
  };
  await assert.rejects(
    launchNativeAndroidPlayer({ url: "   " }, win),
    /Missing stream URL/
  );
});
