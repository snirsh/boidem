# The specimen

A tiny boidem site kept inside a thick glass jar on an attic workbench. Its paper page, amber fluid, dust and label carry a simulated 30-day drying cycle. Uncorking revives the page and raises the fluid. This folder is the complete static site; no build step or network access is needed.

## Preview

From the `boidem-specimen/wt` worktree, run the sandbox helper:

```sh
node /Users/snirsh/code/boidem-specimen/tools/serve.mjs 47311
```

Open `http://127.0.0.1:47311/specimen/`. The helper sends the exact `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer` headers used for proof. A file opened directly from disk does not reproduce the opaque origin.

## Simulation and controls

The page cannot read a site's real TTL and never calls a server. The jar starts at day 13 and advances one simulated day every five seconds; the fill level and printed day change on the object. `[` and `]` scrub the clock. A real site on boidem resets its 30-day clock when visited. The lamp, liquid, dust, fingerprints, cork and paper are procedural scene elements; the pop, air rush and glass ring are synthesized only after an uncork gesture.

Drag to turn, hold or press `L` to lift, and tap the cork or press `U` to uncork. Arrow keys turn, `B` switches the lamp, and `M` mutes sound. Reduced motion opens the cork and draws a still scene until input. Without WebGL2, the page shows the included render as a labeled still.

## Credits and release

The work takes inspiration from Guillermo Rauch's [vinyl-gl](https://vinyl-gl.vercel.app) and Chris Tate's prism colour picker. No code from either was used. The scene and renderer are original work; the repository has no license file. It is published only after Snir approves it.
