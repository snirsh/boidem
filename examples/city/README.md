# a living procedural city

A metropolis grown from a seed and rendered live in raw WebGL2. Towers with
setbacks, crowns and spires rise from a dense downtown on a river and fall off
to walk-ups and a far shore. Thousands of cars run the street grid, the sun
and moon cross the sky in about two and a half minutes, and the weather
changes on its own.

Live at `https://boidem.snirsh.codes/city/`. The folder is the site: no build
step and no dependencies.

| File | What it is |
| --- | --- |
| `index.html` | Page, controls and styles (the title face is inlined) |
| `city.js` | Generator, shaders, renderer and UI, one classic script |
| `still.webp` | Fallback still, rendered from the live scene |

## Controls

| Control | Key |
| --- | --- |
| Pause or play all motion | `Space` |
| Time of day, half an hour back or on | `[` and `]` (or the slider) |
| Toggle automatic time | `T` |
| Next weather: auto, clear, rain, fog, snow | `W` |
| New city (new seed) | `N` |
| Hide or show the controls | `H` |

Drag to orbit and scroll or pinch to zoom. After five idle seconds the camera
drifts back to the flyover. The seed is kept in the URL hash (`#seed=4821`),
so a city can be shared.

## Preview under the production sandbox

boidem serves sites with `Content-Security-Policy: sandbox allow-scripts
allow-forms allow-popups allow-modals`. That gives an opaque origin, so there
is no storage, no fetch, and no cross-origin fonts. To preview under the same
header:

```sh
node /Users/snirsh/code/boidem-city/tools/serve.mjs 47441 examples/city
# open http://127.0.0.1:47441/city/
```

## What is simulated

- **City.** A seeded PRNG (mulberry32) lays out a 22 × 22 block grid. Every
  fourth street is an avenue. A river runs along the north edge, there is a
  park, and a smaller district sits on the far shore. Two density fields
  (downtown and midtown) choose between towers, mid-rises and perimeter
  walk-ups. Towers get setbacks and one of five crowns: flat roof with
  plant, pyramid, spire, stepped crown or masts. Roofs get mechanical boxes
  and timber water tanks. Each building piece is one instance, so all
  buildings draw in two instanced calls.
- **Windows.** None are geometry. The building fragment shader lays a
  facade-space grid fitted to each face and hashes every window. Homes and
  offices follow separate occupancy curves over the day. Each window has its
  own threshold, so lights come on through dusk and go out one by one
  through the night. Offices light floors in tenancy runs of a few bays,
  homes light single rooms behind curtains and blinds, and a few windows
  flicker or show a television's blue. Behind each pane, ray-box interior
  mapping draws a room with a floor, a ceiling and a back wall.
  Ground floors are shopfronts, some of them neon.
- **Traffic.** Every car is a pure function of its lane, phase and speed, and
  the GPU evaluates it each frame, so traffic costs no CPU. Lanes run both
  ways, avenues have three lanes a side, and a speed warp slows cars through
  intersections. Headlights and taillights draw as streaks whose brightness
  depends on which way a car faces the camera. That is what makes white and
  red rivers on the avenues.
- **Day and night.** An art-directed sky is keyed on sun elevation: blue day,
  golden hour, purple dusk, then night with stars and a moon. The moon is
  art-directed to rise inside the hero frame, with maria, limb darkening
  and an amber tint near the horizon, and it lights the cloud undersides. A shadow map
  lights the city by day. At night streetlamp pools, an orange city-glow dome,
  floodlit crowns and blinking aviation lights take over.
- **Weather.** A state machine moves between clear, overcast, rain, fog and
  snow on its own, easing every parameter. Rain adds streaks, ripples and
  wet streets that mirror the city through a planar reflection pass, plus
  analytic streetlamp streaks smeared toward the eye on wet asphalt. Rain
  streaks catch the sodium glow from below. Fog is a dense, low height layer
  lit orange by the lamps, and the towers rise out of it. Snow adds flakes and slowly whitens roofs and pavements, and it
  melts after the snow stops.
- **Image.** An HDR target (RGBA16F, RGBA8 fallback) with 4× MSAA on the top
  tier feeds a dual-Kawase bloom with a faint anamorphic streak. Then come an
  ACES filmic tonemap, a split-tone grade, vignette, and grain with dither
  against banding.
- **Performance.** Frame times drive a five-tier quality ladder
  (ultra → minimal) with dynamic resolution and hysteresis. The tiers change
  render scale, MSAA, shadows, reflections, bloom depth, car count and rain
  density. When paused, or under reduced motion, the page stops requesting
  animation frames and renders only on input. Shaders compile in parallel
  where `KHR_parallel_shader_compile` is available, and a lost context is
  rebuilt. On software rasterisers (SwiftShader, llvmpipe) shaders compile
  with a `LITE` define that drops interior mapping, clouds and lamp streaks.

With `prefers-reduced-motion`, the camera holds the hero view, time and
weather stay put, and frames render only on input. Without WebGL2 the page
shows `still.webp`.

A test hook, `window.__city`, offers `setTime`, `setWeather`, `setSeed`,
`setPaused`, `setTimeScale`, `setAuto`, `freezeCamera` and `stats`.

## Credits

Inspired by night aerials of Manhattan and Hong Kong, Shamus Young's
*Pixel City*, and the shader craft of Inigo Quilez (value noise, fbm) and
Dave Hoskins (hash functions). The dual-Kawase bloom follows Marius Bjørge's
2015 talk. The ACES fit is Stephen Hill's. This build is the integration of an arena of three candidates (Claude Opus,
Claude Fable, Codex). The Opus candidate is the base. Window tenancy runs,
interior mapping, blinds, the moon, the dusk afterglow on the clouds,
wet-street lamp streaks, the `LITE` software path and the folded control
pill come from the Fable candidate.
The title is set in Instrument
Serif by Rodrigo Fuenzalida and Jordan Egstad, under the SIL Open Font
License 1.1.

## License

The repository has no license file, so the code is © Snir Sharristh, all
rights reserved. The embedded Instrument Serif font keeps its own license,
the SIL OFL 1.1.
