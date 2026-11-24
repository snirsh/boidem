# A living procedural city

A seeded metropolis rendered live in raw WebGL2: a dense skyline beside a river, thousands of shader-lit windows, moving traffic, a full day-night cycle, and weather that changes on its own. The folder is the deployable site; there is no build step or dependency.

## Files

- `index.html` — scene, controls, accessibility and fallback markup
- `city.js` — seeded city generator, instanced renderer, shaders and controls
- `still.webp` and `still-portrait.webp` — landscape and portrait night-frame fallbacks for browsers without WebGL2

## Controls

| Action | Control |
| --- | --- |
| Pause or play motion | Pause button; `Space` while the scene is focused |
| Set time | Slider; `[` and `]` while the scene is focused |
| Toggle automatic time | Auto button; `T` while the scene is focused |
| Change weather | Weather choices; `W` while the scene is focused |
| Generate a new seed | New city button; `N` while the scene is focused |
| Show or hide controls | Controls button; `H` while the scene is focused |
| Orbit or zoom | Drag, wheel or pinch; arrow keys and `+` / `−` while the scene is focused |

Open the keyboard icon for the shortcuts. Single-key shortcuts are active only while the city scene has focus. After five idle seconds the camera eases back to its flyover. A software renderer runs live on the minimal tier for two seconds; below 20 fps it settles on the still, and **Run live anyway** brings the live city back.

## Preview

From the repository root, serve the folder with the same sandbox policy used in production:

```sh
node tools/serve.mjs 47441 examples/city
# open http://127.0.0.1:47441/city/
```

The response uses `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals`, giving the page an opaque origin. The site does not use storage, network requests, modules, or external assets beyond the required footer link.

## What is simulated

- A deterministic PRNG lays out a 22 × 22 street grid with avenues, a downtown core, mid-rise districts, a park, and a riverfront. Building boxes and cylinders are instanced; windows are drawn in the facade shader.
- Window occupancy shifts between home and office schedules. Per-window hashes choose warmth, curtains, blinds, brightness and occasional flicker. Towers come as square shafts with setbacks, tapering obelisks or faceted round drums. Their crowns include pyramids, spires, stepped tops, masts, lit glass lanterns and blinking aviation lights. One landmark tower anchors the skyline. It rises from the downtown peak, narrows in three lit steps and ends in a cold-white lantern and needle.
- Cars follow both directions of the street grid on the GPU, with headlights, taillights and a slowdown just before intersections.
- An art-directed sun and moon cross a blue day, gold-hour sky, violet dusk and starry night in about two and a half minutes. The city glow, streetlamps, shadows and window occupancy follow the time.
- Clear, overcast, rain, fog and snow ease between states. Rain darkens and reflects roads through a planar reflection pass; fog softens the distance; snow settles on roofs, ledges and roads.
- The renderer uses HDR where supported, bloom, an ACES filmic grade, aerial haze, vignette and grain. An RGBA8 framebuffer path covers devices without float color targets. That fallback square-roots values before storing them to keep gradients smooth, so overlapping glows blend approximately and can clip sooner than HDR. A measured quality ladder adjusts resolution and effects. Paused and reduced-motion states render on demand. A worker warms the GPU device before the page creates its own context. Software renderers start on the minimal tier, measure their frame rate, and fall back to the labelled still only below 20 fps.

## Credits and license

Inspired by night aerials of Manhattan and Hong Kong, Shamus Young's *Pixel City*, and shader techniques from Inigo Quilez and Dave Hoskins. The dual-Kawase bloom follows Marius Bjørge's 2015 talk; the ACES fit is Stephen Hill's. The title uses Instrument Serif by Rodrigo Fuenzalida and Jordan Egstad under the SIL Open Font License 1.1.

This code is released under the MIT License; see the repository's LICENSE file. The embedded font keeps its SIL Open Font License 1.1; see OFL.txt at the repository root.
