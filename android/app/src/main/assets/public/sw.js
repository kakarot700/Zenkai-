/**
 * Copyright 2018 Google Inc. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *     http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// If the loader is already loaded, just stop.
if (!self.define) {
  let registry = {};

  // Used for `eval` and `importScripts` where we can't get script URL by other means.
  // In both cases, it's safe to use a global var because those functions are synchronous.
  let nextDefineUri;

  const singleRequire = (uri, parentUri) => {
    uri = new URL(uri + ".js", parentUri).href;
    return registry[uri] || (
      
        new Promise(resolve => {
          if ("document" in self) {
            const script = document.createElement("script");
            script.src = uri;
            script.onload = resolve;
            document.head.appendChild(script);
          } else {
            nextDefineUri = uri;
            importScripts(uri);
            resolve();
          }
        })
      
      .then(() => {
        let promise = registry[uri];
        if (!promise) {
          throw new Error(`Module ${uri} didn’t register its module`);
        }
        return promise;
      })
    );
  };

  self.define = (depsNames, factory) => {
    const uri = nextDefineUri || ("document" in self ? document.currentScript.src : "") || location.href;
    if (registry[uri]) {
      // Module is already loading or loaded.
      return;
    }
    let exports = {};
    const require = depUri => singleRequire(depUri, uri);
    const specialDeps = {
      module: { uri },
      exports,
      require
    };
    registry[uri] = Promise.all(depsNames.map(
      depName => specialDeps[depName] || require(depName)
    )).then(deps => {
      factory(...deps);
      return exports;
    });
  };
}
define(['./workbox-b1bafff1'], (function (workbox) { 'use strict';

  self.skipWaiting();
  workbox.clientsClaim();
  /**
   * The precacheAndRoute() method efficiently caches and responds to
   * requests for URLs in the manifest.
   * See https://goo.gl/S9QRab
   */
  workbox.precacheAndRoute([{
    "url": "registerSW.js",
    "revision": "1872c500de691dce40960bb85481de07"
  }, {
    "url": "og.png",
    "revision": "6d549f289baa29d6118ad18dcb737b12"
  }, {
    "url": "index.html",
    "revision": "edc985113e218c47a79299ae4cd99387"
  }, {
    "url": "icon-maskable-512.png",
    "revision": "cb175d426b4784be1087f61b1259afce"
  }, {
    "url": "icon-512.png",
    "revision": "be4028667e72c9f8027a173ea771e26f"
  }, {
    "url": "icon-192.png",
    "revision": "1a9f0d759116526c5a019b587ffee3ac"
  }, {
    "url": "apple-touch-icon.png",
    "revision": "76712abc703d2fb82927c794426cb6da"
  }, {
    "url": "logos/icon-tide.png",
    "revision": "6ce8c5028ee6d6b5a4b0d5e3c4211c2c"
  }, {
    "url": "logos/icon-sakura.png",
    "revision": "02855d7b6650863d7ce16c475fdc8d69"
  }, {
    "url": "logos/icon-prism.png",
    "revision": "6055c76eb9564566a8649770f18e0e6a"
  }, {
    "url": "logos/icon-obsidian.png",
    "revision": "1a9f0d759116526c5a019b587ffee3ac"
  }, {
    "url": "logos/icon-harmony.png",
    "revision": "28b85cd5ea3e0af37d2847e29f55e427"
  }, {
    "url": "logos/icon-dusk.png",
    "revision": "95a1a9aa607208a4667bb31ad982f683"
  }, {
    "url": "assets/remuxWorker-Gc3yWEwS.js",
    "revision": null
  }, {
    "url": "assets/mux-Ol6lpIt2.js",
    "revision": null
  }, {
    "url": "assets/mux-DtBVKm6I.js",
    "revision": null
  }, {
    "url": "assets/liquid-tide-CuVsoaG9.svg",
    "revision": null
  }, {
    "url": "assets/index-D_yQrVhA.js",
    "revision": null
  }, {
    "url": "assets/index-DFm-gJq7.css",
    "revision": null
  }, {
    "url": "assets/hls-5CrlcG2E.js",
    "revision": null
  }, {
    "url": "apple-touch-icon.png",
    "revision": "76712abc703d2fb82927c794426cb6da"
  }, {
    "url": "icon-192.png",
    "revision": "1a9f0d759116526c5a019b587ffee3ac"
  }, {
    "url": "icon-512.png",
    "revision": "be4028667e72c9f8027a173ea771e26f"
  }, {
    "url": "icon-maskable-512.png",
    "revision": "cb175d426b4784be1087f61b1259afce"
  }, {
    "url": "og.png",
    "revision": "6d549f289baa29d6118ad18dcb737b12"
  }, {
    "url": "manifest.webmanifest",
    "revision": "e81976874dca221c674bafa82cef6b65"
  }], {});
  workbox.cleanupOutdatedCaches();
  workbox.registerRoute(new workbox.NavigationRoute(workbox.createHandlerBoundToURL("index.html"), {
    denylist: [/^\/api\//]
  }));
  workbox.registerRoute(/^https:\/\/fonts\.googleapis\.com\/.*/i, new workbox.CacheFirst({
    "cacheName": "google-fonts-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 10,
      maxAgeSeconds: 31536000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');
  workbox.registerRoute(/^https:\/\/fonts\.gstatic\.com\/.*/i, new workbox.CacheFirst({
    "cacheName": "gstatic-fonts-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 10,
      maxAgeSeconds: 31536000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');
  workbox.registerRoute(/^https:\/\/(s4\.anilist\.co|wp\.youtube-anime\.com)\/.*/i, new workbox.StaleWhileRevalidate({
    "cacheName": "anime-posters-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 160,
      maxAgeSeconds: 604800
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');

}));
