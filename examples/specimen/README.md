# The specimen

A boidem site kept in a thick glass jar. The jar sits on a workbench and holds a tiny paper website in preserving fluid. Left alone, the fluid evaporates, the paper fades and cracks, dust settles and the label wears. Uncork it and the site revives: air rushes in, the fluid rises, the colour comes back and the sediment swirls.

All of the state lives in the object. The fill level, the residue rings on the glass, the dust, the fingerprints you leave when you lift it, and the day stamp on the label are all drawn by the shader. The page around it carries only a title, a key legend, two buttons and one plain sentence about what is simulated.

This folder is the whole site. There is no build step. It is meant for the slug `specimen`, at `boidem.snirsh.codes/specimen`, and it gets published only when Snir okays it.

## Files

- `index.html` holds the page, its CSS, and the accessible structure.
- `specimen.js` is one classic script with no dependencies. It contains the WebGL2 renderer, a hand-written fragment shader, the simulation, pointer and keyboard input, and the Web Audio synthesis.
- `still.webp` is a frame rendered from this scene. The page shows it, labelled as a still, when WebGL2 is unavailable or the context is lost.

## Controls

| Input | Effect |
| --- | --- |
| Drag the scene, or `←` `→` (`↑` `↓` tilt) | Turn the jar |
| Press and hold the jar, drag up on it, or hold `Space` (`L` toggles) | Lift it, which leaves fingerprints |
| Tap the cork, the Uncork button, `U` or `Enter` | Uncork to revive, press again to re-cork |
| `[` `]` | Scrub the simulated clock back and forward one day |
| `M` or the Mute button | Mute the sound |

The keys work when the scene has focus.

## What is simulated

A boidem site cannot read its own TTL. Site code has no backend, and the sandbox gives the page an opaque origin, so it has no storage and no cookies. The page therefore makes no network requests of any kind and fakes the clock openly. While the jar is corked, thirty "days" pass in about 150 seconds of the visit, and `[` `]` scrub through them. Uncorking stands in for a visit: the clock rewinds to day 0 and stays there while the jar is open. On boidem itself, a site's 30-day clock resets every time someone visits it. Unvisited sites are archived and can be revived. The page says this in a visible caption.

The physics is faked too. The glass, fluid, paper and sediment are analytic ray intersections (cylinders, planes and a disk) inside a single fragment shader. The liquid surface is a plane tilted by a damped spring that follows how the jar moves. The caustic and the coloured shadow on the bench come from tracing one ray toward the light and shaping a procedural pattern. Every sound is synthesized with Web Audio: band-passed noise for the air rush, a falling sine plus a noise puff for the pop, and detuned inharmonic partials for the glass ring. The AudioContext is created only on the uncork gesture.

With `prefers-reduced-motion: reduce`, the jar is drawn once, uncorked and revived. It renders only when you change something, the clock does not run, and turning moves in fixed steps.

## Preview locally under the real sandbox

boidem serves every file with these headers:

```
Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
```

Opening `index.html` from disk does not reproduce that, so preview with a static server that sends exactly those headers. This is a trimmed copy of the dependency-free helper used during development. Run it from this folder, then open `http://127.0.0.1:47311/specimen/`:

```js
// node serve.mjs   (save next to index.html)
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.webp': 'image/webp', '.md': 'text/markdown; charset=utf-8' };
const headers = {
  'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (!path.startsWith('/specimen/')) { res.writeHead(404, headers).end(); return; }
  const rel = normalize(path.slice('/specimen/'.length) || 'index.html').replace(/^(\.\.[/\\])+/, '');
  try {
    const body = await readFile(join(process.cwd(), rel));
    res.writeHead(200, { ...headers, 'Content-Type': types[extname(rel)] || 'application/octet-stream' }).end(body);
  } catch { res.writeHead(404, headers).end(); }
}).listen(47311, '127.0.0.1');
```

Under that CSP the page runs with `self.origin === 'null'`. Any storage access throws, and a module script or `fetch` of a sibling file fails. That is why this folder uses one classic `<script src>`, draws its textures on canvases, and loads the still only through `<img>`.

## Credits

Inspired by Guillermo Rauch's [vinyl-gl](https://vinyl-gl.vercel.app) ([source](https://github.com/rauchg/vinyl), MIT), a no-dependency WebGL2 and Web Audio record whose flaws are physical properties, and by Chris Tate's prism colour picker, where a tactile object is the instrument. They contributed ideas only. No code from either project is used here, so vinyl's MIT terms impose nothing on this folder. Everything here was written from scratch for boidem and falls under the same terms as the rest of this repository, which has no license file at the time of writing.
