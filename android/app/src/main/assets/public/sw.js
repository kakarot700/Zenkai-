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
    "revision": "0e3da0a3aa14aef8335da15a8bba36c2"
  }, {
    "url": "icon-maskable-512.png",
    "revision": "3f81ae47bb2c21ea4495c1cd96c6c83b"
  }, {
    "url": "icon-512.png",
    "revision": "d97c85fb66c9c3eecaba5f0db9ce227e"
  }, {
    "url": "icon-192.png",
    "revision": "1f0f44c223588c1e31f5b952a944ae7b"
  }, {
    "url": "apple-touch-icon.png",
    "revision": "485d1d64b42676673787539504e84055"
  }, {
    "url": "logos/icon-obsidian.png",
    "revision": "1f0f44c223588c1e31f5b952a944ae7b"
  }, {
    "url": "assets/remuxWorker-Gc3yWEwS.js",
    "revision": null
  }, {
    "url": "assets/mux-Ol6lpIt2.js",
    "revision": null
  }, {
    "url": "assets/mux-Dag_es-Y.js",
    "revision": null
  }, {
    "url": "assets/liquid-tide-CuVsoaG9.svg",
    "revision": null
  }, {
    "url": "assets/index-DBS31dw9.css",
    "revision": null
  }, {
    "url": "assets/index-Cb4Ioclc.js",
    "revision": null
  }, {
    "url": "assets/hls-5CrlcG2E.js",
    "revision": null
  }, {
    "url": "apple-touch-icon.png",
    "revision": "485d1d64b42676673787539504e84055"
  }, {
    "url": "icon-192.png",
    "revision": "1f0f44c223588c1e31f5b952a944ae7b"
  }, {
    "url": "icon-512.png",
    "revision": "d97c85fb66c9c3eecaba5f0db9ce227e"
  }, {
    "url": "icon-maskable-512.png",
    "revision": "3f81ae47bb2c21ea4495c1cd96c6c83b"
  }, {
    "url": "og.png",
    "revision": "6d549f289baa29d6118ad18dcb737b12"
  }, {
    "url": "manifest.webmanifest",
    "revision": "4bebc611599469c9942bdf7d40a544da"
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
