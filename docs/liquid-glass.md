# Liquid Glass frontend experiment

Research and browser review: **24 October 2026**. This frontend experiment was developed without commits during visual review and subsequently packaged for a pull request at the user's explicit request. It is not Apple's native renderer or an Apple component library.

## Research and design decisions

The target is the **current iOS 27 refinement**, not the exaggerated, constantly wobbling glass seen in many early CSS demos. Apple's current description emphasizes **uniform refraction, improved contrast/readability, and a slider from ultraclear to fully tinted**. [19](https://www.apple.com/os/ios/)

Apple's Materials guidance makes an important distinction: **Liquid Glass belongs to floating navigation and controls; standard materials belong to content.** It recommends avoiding visual clutter and stacked glass layers. Regular material protects the readability of text-heavy controls and popovers; clear material is contextual, not a universal card background. [1](https://developer.apple.com/design/human-interface-guidelines/materials)

“Meet Liquid Glass” describes a material with lensing, specular highlights, a sense of thickness, responsive interaction, and rounded, floating forms. It is more than a translucent fill and background blur. [2](https://developer.apple.com/videos/play/wwdc2025/219/)

The first iteration used quiet content cards under floating glass controls. **At the user's explicit request, this follow-up deliberately extends the optical material to content as well.** This all-glass direction is an app experiment, not a claim that Apple recommends glass on every content surface. Nested controls still share one material to avoid stacked backdrop filters.

The current experiment uses these treatments:

| Surface | Treatment |
| --- | --- |
| Main navigation, toolbar, search composer, action pills, mobile dock | Live-backdrop optical material in supported Chromium; layered material elsewhere |
| Appearance, search, shortcuts, profile, updates, tracking menus | Thicker regular material; more diffusion and reliable text contrast |
| Player toolbar | A clear, dark floating control group |
| Player menus | Detached, thicker material; never a second backdrop root inside the toolbar |
| Content cards, rails, dashboard, filters, achievements, empty states, and footer | Translucent, diffused optical glass with a restrained rim; no opaque white sheets |
| Poster metadata | Compact, diffused dark-glass badges; artwork itself stays sharp |
| Controls within a glass group | Thin fills; share the parent material instead of stacking glass |

**Anime detail and watch pages now use the selected anime's own banner or poster as the full-bleed backdrop.** On other routes, the locally drawn **Tide** wallpaper provides distinct shapes and colors for the live lens to bend. **Dusk** is an alternate backdrop. This is original app artwork, not a copy of an Apple wallpaper. The font stack prioritizes the Apple system font on Apple devices without bundling Apple's proprietary fonts.

## Implementation

- `src/liquid-glass.css`: shared optical materials, a hollow masked specular rim, directional pointer light, elevation, interaction response, floating chrome, and accessibility/fallback rules.
- `src/lib/liquidOptics.ts`: the live-backdrop SVG displacement runtime.
- `src/components/LiquidGlassSystem.tsx`: shared SVG definitions, observer lifecycle, and system/preference integration.
- `src/lib/glassPreferences.ts`: validated persisted tint, refraction, and wallpaper preferences under `otaku-liquid-glass`.
- `src/components/GlassSettings.tsx`: the droplet-button appearance popover.
- `src/components/ui.tsx`: measured sliding selection lenses, real buttons, roving keyboard focus, and the shared search composer.
- `src/components/SceneBackdrop.tsx`: route-aware, orientation-directed artwork, preload/timeout/cancellation, and restoration of the chosen library wallpaper. Wide viewports prefer banners; portrait viewports prefer dimension-checked posters, fitting the complete composition over a soft extension. Catalog metadata requests use the existing deduplicated loader.
- `src/server/anilist.ts`: a bounded, cached, exact-ID portrait-cover fallback for entries whose thumbnail is wide, absent, or fails to load. A valid portrait thumbnail needs neither this lookup nor a desktop-banner download.
- `src/App.tsx`: navigation stays mounted outside animated route content, so selection lenses slide continuously and route changes do not discard keyboard focus or transform fixed chrome.

### The optical layer

Each visible material gets a displacement texture matched to its **untransformed local border-box dimensions** and corner radius. A rounded-rectangle signed-distance field determines edge normals. A convex squircle thickness profile and Snell-law calculation (refractive index 1.5) produce a restrained inward bezel displacement. The interior is approximately neutral; the rim does the bending.

An opaque canvas texture encodes horizontal displacement in red and vertical displacement in green. The SVG pipeline is `feImage → feDisplacementMap → feMerge`, outputting **only the refracted live backdrop**, never the colored map. Blur and saturation are part of the backdrop filter, not a filter on foreground text or controls. The SVG displacement formula is `(channel / 255 - 0.5) × scale`.

The implementation approach and browser constraints were researched against the detailed CSS/SVG refraction analysis in Kube's article. [3](https://kube.io/blog/liquid-glass-css-svg/) The runtime here is an app-specific implementation, not a dependency on that demo.

Maps are generated on geometry changes, **not on every frame**. Large content cards prefill the neutral interior and skip its expensive refraction calculation; the resulting field was checked pixel-for-pixel against the original calculation. There is a 100-map cache, a maximum of 64 active SVG filters, and a 1000 × 650 texture bound. Resize batches are accumulated into one animation frame. An intersection observer reclaims offscreen filters. A mutation observer covers route content and transient controls. Pointer highlights use one pending frame, not an always-running animation loop. Observers, listeners, and filters have reversible cleanup, including React StrictMode.

### Preferences and accessibility

The default is 35% tinted, optical refraction enabled, Tide backdrop. Tint endpoints affect the shared content/control material; fully tinted materials become opaque. Preferences survive reloads and can be reset without clearing the user's library.

- **Reduced motion:** disables material entrance/press motion and moving selection transitions; the existing app-wide motion rules also apply.
- **Reduced transparency:** uses opaque surfaces and disables optics.
- **Increased contrast:** uses solid, readable surfaces and disables optics.
- **Forced colors:** uses system colors, explicit focus/selection outlines, and no optical filter.
- The appearance switch reports accessibility overrides instead of claiming live refraction when it is suppressed.
- Appearance, profile, updates, search, and shortcut dialogs use focus management. Toolbar popovers support Escape/outside dismissal. Tracking/player menus support arrows, Home/End, Escape, outside dismissal, and focus return.
- Mobile toolbar controls, search close/voice buttons, and appearance close/reset/switch/range targets have at least 44px hit areas; the brand wordmark collapses at the narrowest width rather than shrinking the controls. Small/short viewports use bounded, scrollable settings and player menus rather than inaccessible offscreen options.

## Browser limits — important

**This does not invoke Apple's private native Liquid Glass compositor.** Exact native vibrancy, arbitrary-background luminance adaptation, system-wide morphing, and native GPU behavior cannot honestly be promised by this web implementation.

Actual SVG **backdrop** displacement is enabled only behind a Chromium capability/engine gate. `CSS.supports` alone is not a sufficient cross-browser rendering test. WebKit, Firefox, and iOS browser variants receive the readable blur/tint/specular material rather than an unreliable SVG backdrop filter. Unsupported filters and elements beyond the filter budget also retain the layered material. [3](https://kube.io/blog/liquid-glass-css-svg/)

The native Apple translucency setting is respected when the browser exposes the corresponding media preference. System settings are not universally exposed by every browser. Ultra-clear appearance is deliberately contextual; use more tint or the system's increased-contrast preference for challenging imagery. This is not a claim of automatic contrast compliance over every possible video frame.

**Tested engine:** headless Chromium **153.0.8010.0**. The fallback capability gate was exercised in Chromium with a non-Blink user agent; this is **not** a Safari or Firefox engine test. Physical iPhone/Safari and Firefox still need device/engine validation. The screenshot environment uses software rendering, so it is not a native-device GPU performance benchmark.

## Render → inspect → improve

Actual desktop/mobile screenshots were opened and visually reviewed, not just generated. Review led to these corrections:

1. Moved backdrop filtering onto the material itself: a filtered pseudo-element inside an animated opacity/backdrop root could leave sharp page text visible through dialogs.
2. Replaced uniform bright outlines with restrained, directional, hollow highlights.
3. Moved shared navigation out of route animations: keeps sliding lenses alive, fixes lost keyboard focus, and prevents fixed chrome from being transformed with page content.
4. Fixed poster wrapper positioning/fill after populated browse screenshots exposed partially empty tiles.
5. Matched filter geometry to layout dimensions, not animation-scaled client rectangles: fixes unfiltered strips appearing along the bottom/right of materializing popovers.
6. Detached player menus from the toolbar's backdrop root; increased their diffusion and added bounded scrolling and menu keyboard behavior.
7. Separated scrollable content from optical paint: scrolling a short popover must not move its tint/rim away or expose a transparency seam.
8. Checked tint extremes, alternate wallpaper, narrow layouts, accessibility overrides, and the layered fallback visually as well as through assertions.
9. Converted the remaining white cards, popovers, inputs, selected chips, play buttons, and back-to-top action into glass. Legacy `card-light`/`liquid-light` names are retained for compatibility; they no longer mean a white surface.
10. Inspected Demon Slayer and Naruto with their actual local test artwork behind the UI, including mobile detail/search and desktop reviews/stats. The scene changes per title and survives the transition into watch pages.
11. Added an explicit 44px search close button, shortened the mobile placeholder, and preserved native Enter behavior on close/voice/result buttons. Also repaired the review component's store subscription so seeding, posting, and likes update the visible glass card.
12. Put the footer on glass and brightened small text after inspecting the light Tide areas. A nearly white banner stress test exposed weak metadata contrast; material density/luminance and foreground tokens were refined and re-measured at the default tint. Text-range background samples in that case exceeded 4.5:1. This is a targeted screenshot test, **not** an assertion of universal contrast compliance across every surface, artwork, video frame, or custom tint.

The final populated-stats review also exposed missing emoji glyphs in this browser. Achievement artwork now uses consistent SVG icons in glass badges rather than depending on platform emoji fonts; desktop and narrow phone layouts were checked again.

A diagnostic grid was also rendered with optics on/off. The live version visibly bends lines at the convex bezel while the foreground label remains crisp; the disabled version leaves those lines straight. This verifies actual backdrop displacement rather than a cosmetic glass gradient.

## Validation

```sh
npx tsc --noEmit
npm run build
git diff --check
```

**Result:** TypeScript, the production build, and whitespace checks passed. Completed Chromium browser checks reported no page exceptions.

Browser assertions covered:

- Home, browse and title detail at **320, 390, 768, 1024** pixels, plus **1440px** desktop.
- Desktop library, stats, history, seasons, and scrolling dashboard states.
- **Landscape from the player:** the control is `.watch-view-trigger`, a 50px glass disc in the transport row
  beside the server chip (with the word "Landscape"/"Full screen" from 768px up). It is deliberately **not**
  on the video: a control over a playing picture lands on somebody's face, and a phone cannot reveal a hidden
  one on tap because the player is a cross-origin frame. `src/lib/landscape.ts` does the work — the Fullscreen
  API (prefixed too), then `screen.orientation.lock("landscape")`, and where a `<div>` cannot go full screen at
  all (iOS Safari, in-app browsers) it turns the screen with `.watch-player--landscape`. That block is
  deliberately **unlayered**: `relative`, `aspect-video` and `rounded-*` are Tailwind utilities, and a rule
  inside `@layer components` loses to them, which would have left the turned player unrotated. Two exits exist
  because the transport is unreachable once immersed: `.watch-player__exit` inside the picture while it *is*
  the screen, and the fixed `.watch-exit` above the turned box; `body[data-view="landscape"]` stops the page
  scrolling behind it.
- Short landscape viewport **844 × 390** and bounded appearance settings.
- Main navigation arrows, content segmented controls, filter navigation and full poster coverage.
- Appearance focus trap/return, 0/100 tint, refraction toggle, wallpaper selection, persistence and reset.
- Profile, updates, search, tracking overlays and dismissal behavior.
- Reduced motion, contrast, transparency and forced-color branches.
- The non-Blink capability/fallback path, without claiming another engine was tested.
- Player settings layout and changing `HTMLVideoElement.playbackRate` without requiring live playback.
- Filter dimensions after entrance animation; no page exceptions in the completed runs.
- Selected-anime artwork on direct detail/watch/clip entry; banner preference and portrait fallback; failed/missing art; stale async work after rapid route changes; no anime art left on library routes.
- A single catalog detail request shared by the backdrop and detail page. A portrait cover lookup is optional: only portrait layouts with unsuitable/missing thumbnails use it; valid portrait thumbnails and desktop layouts do not.
- No visible opaque white plates in sampled detail/search/populated stats views; populated glass achievements and review composition/posting.
- Actual large-card displacement pixels versus the original full-field formula, plus the existing refraction/fallback and accessibility paths.
- Glass content/search surfaces with reduced transparency, and stationary optical paint while settings/search/shortcuts scroll in landscape.

The populated-page checks used **test-only intercepted catalog/AniList responses and existing local images**. No demo catalog, hard-coded fixture content, API replacement, or mock response is shipped in application source. Browser scratch scripts/screenshots are Git-ignored under `.playwright-cli/`; no browser-test dependency was added to the manifest or lockfile.

Unmocked requests were also attempted. The sandbox closes outbound connections to the catalog, AniList, remote font and streaming hosts. Consequently **live catalog availability, external embeds, video playback and actual server health are not verified here**; fixture-driven layout tests are not evidence that these integrations work. No API endpoint or streaming configuration was changed for the experiment.


## Follow-up review notes

The all-glass implementation was rendered, opened, inspected, and refined in Chromium on desktop and phone layouts. The standing responsive/interaction suite and the focused player suite were rerun, followed by the all-glass/scene regression and landscape edge checks. TypeScript, build, and whitespace checks were rerun after source refinements. No app dependency or lockfile was changed. These reviews were completed before the user requested packaging the experiment for a pull request.

Artwork in the application is **not** a generated replacement or a hard-coded test background: the backdrop reads the selected catalog title's existing `banner`/`thumbnail` fields (or the existing local clip artwork). Desktop poster/banner preloads race safely, with a successful banner taking preference. Portrait layouts first check the actual thumbnail dimensions rather than trusting its field name; a suitable tall poster is retained. Unsuitable or unavailable thumbnails can use a cached exact-ID AniList cover lookup. Old route work is canceled/ignored, and unavailable artwork still has a safe fallback. A 10-second preload limit prevents an unresponsive image host from lingering indefinitely. Browser fixture art and the synthetic nearly-white contrast target are test-only.


## Mobile artwork correction

The mobile watch review exposed the previous mistake: a wide banner was enlarged with `object-fit: cover` into a tall viewport, losing most of the composition. The corrected implementation has independent art direction:

- **Portrait viewports:** prefer a genuinely tall poster, validated from decoded dimensions. Keep the entire image visible with `contain` and an ambient, softened extension, instead of cutting off faces to fill the phone. This also handles portrait posters whose ratio differs from an extra-tall phone.
- **Wide viewports, including phone landscape:** keep the existing wide-banner preference. Rotation changes source without changing the selected anime or library wallpaper preference.
- **Wide/missing/slow thumbnail:** after a short 700ms grace period, a portrait layout can ask the app's existing AniList endpoint for the exact AniList or MAL ID's cover. No fuzzy title search. Successful URLs are cached for six hours, misses for one minute, requests are deduplicated, the cache is bounded, and fetches have a six-second timeout. Local clips now supply their existing canonical MAL IDs to the same fallback.
- **No usable portrait:** show the complete available image at its native aspect over a softened color extension, not an oversized desktop center crop. A failed portrait preload never replaces a valid background with a broken image.
- **Stable phone canvas:** use `100lvh` so expanding/collapsing browser chrome doesn't re-crop the wallpaper. Existing reduced-motion, increased-contrast and forced-color behavior remains intact.

The revised output was rendered and visually inspected on mobile watch/detail/search and desktop. A focused browser regression covered **320, 390, 430, and 768px portrait**, **844 × 390 landscape**, desktop source selection, rotation/cache behavior, no unnecessary banner/cover request with a valid poster, exact-ID cover fallback, failed covers, missing art, late responses after navigating to another title, episode navigation, and classic clips. It reported no page exceptions. The source-selection fixtures use distinct wide and tall images; the tall test assets are explicitly test-only crops, not application artwork or proof of live AniList availability. No dependencies were added. Local browser fixtures, harnesses and screenshots remain Git-ignored and are not included in the pull request.
