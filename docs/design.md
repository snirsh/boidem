# boidem design note

Status: draft for review. Owner: Snir. Scope: v1.

boidem turns a built folder, a single HTML file, or a Markdown file into a URL at
`https://boidem.snirsh.codes/<slug>/` in one command. It has one tenant (Snir) and his agents.
It runs only on free tiers: Vercel Hobby for compute, Cloudflare R2 for storage.

Lineage. Shopify's Quick ([shopify.engineering/quick](https://shopify.engineering/quick))
contributes `init` (install agent skills, then let the agent publish), a small fixed
feature set we say no to growing, and rate limiting added after abuse. The rest is
boidem's own: the slug -> immutable deployment model, content-hash uploads, tar
validation rules, signed agent upload sessions, the pinned Markdown renderer, and the
CLI + remote MCP + stdio bridge surfaces.

## 1. Architecture

```
CLI / agent ──(manifest, finalize)──> Vercel Functions  ──> R2 (JSON metadata, blobs)
     └──────(presigned PUT, per blob)──────────────────────> R2
browser ──> boidem.snirsh.codes/<slug>/<path> ──> Vercel Function ──stream──> R2 blob
```

- **Serving and API**: one Vercel project on Hobby, Node.js functions, path routing via
  `vercel.json` rewrites. `/` (and its icon, `/favicon.svg`) goes to the showcase handler (section
  4a). `/<slug>/*` goes to the site handler. `/_b/*` is the app:
  API, passkey login, setup, MCP endpoint. No admin page and no framework.
- **Storage**: one R2 bucket for blobs, manifests, slug records, and archive state.
  No database.
- **Surfaces**: `boidem` CLI (`deploy`, `ls`, `rm`, `revive`, `device add`, `init`); a
  remote MCP server at `/_b/mcp` (tools: `publish`, `list`, `get`, `archive`, `revive`);
  a stdio bridge so local agents reach it; `boidem init` writes the agent skill and
  config into a project, never a credential.

## 2. Data model (all R2 objects)

| Key                            | Contents                                                                                                                                        | Mutability                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `blobs/<sha256>`               | file bytes, `Content-Type` set on PUT                                                                                                           | immutable, content-addressed   |
| `deployments/<deployId>.json`  | manifest: `{path: {sha256, contentType, size}}`, `kind` (`site`/`html`/`md`), `renderer` (`md@1`), `createdAt`, `deviceId`                      | immutable                      |
| `slugs/<slug>.json`            | `{current: deployId, previous: [deployId x2], visibility: public/private, listed?: bool, createdAt, lastSeen}`; a missing `listed` means listed | mutable, guarded by ETag       |
| `cards/<slug>/<deployId>.json` | `{title, description, image, deployedAt}` read from that deployment's `index.html` (section 4a)                                                 | immutable, derived             |
| `index/showcase.json`          | `{builtAt, sites: [{slug, title, description, image, deployedAt}]}` for public, listed slugs, or `{stale: true}`                                | mutable cache, guarded by ETag |
| `archive/slugs/<slug>.json`    | the slug record at archive time plus `archivedAt`                                                                                               | moved in/out                   |
| `devices.json`                 | `{deviceId: {name, createdAt, revoked}}`                                                                                                        | mutable, guarded by ETag       |
| `stats/<yyyy-mm-dd>.json`      | deploy count, bytes added                                                                                                                       | mutable, guarded by ETag       |

`deployId` is the SHA-256 of the canonical manifest JSON, so an identical redeploy is a
no-op.

Why R2 JSON instead of a database: there is no paid DB, the data set is a few hundred
small records, and every read on the serving path is a key lookup. R2 evaluates
`If-Match` / `If-None-Match` on `PutObject` atomically against committed state
([R2 S3 API](https://developers.cloudflare.com/r2/api/s3/api/)), which is the one
primitive we need:

- Create a slug: `PUT slugs/<slug>.json` with `If-None-Match: *` (412 means taken).
- Swap the pointer: `GET` record (ETag), then `PUT` with `If-Match: <etag>`. A 412 means
  a concurrent write; re-read and retry or report. This is the atomic pointer swap.
- Listing (`ls`, the sweeper) uses `ListObjects`, a Class A op, so only rare paths list.

## 3. Upload protocol

The function request body limit is 4.5 MB by default (20 MiB in beta)
([Vercel Functions limits](https://vercel.com/docs/functions/limitations)). Sites can be
100 MiB, so **file bytes never pass through a function**. They go straight to R2 on
presigned PUT URLs, and the server verifies afterwards.

1. **Pack.** The CLI walks the input into a tar in canonical order and computes the SHA-256
   of each entry and of the whole tar. The manifest lists each tar header:
   `path, type, size, sha256`. Single-file inputs: a lowercase `.html` file becomes
   `index.html` byte for byte; a `.md` file is stored as source with `renderer: md@1`.
2. **Propose.** `POST /_b/api/deploy` with the manifest and an upload-session token
   (section 6). The server validates the manifest:
   - total size <= 100 MiB; root `index.html` present (or the `md` kind);
   - only regular files and directories; reject symlinks, hardlinks, device, FIFO and
     any other tar type;
   - paths are relative, normalized, no `..` segment, no leading `/`, no backslash, no
     NUL, no duplicates after normalization;
   - slug matches `^[a-z0-9][a-z0-9-]{0,62}$` and is not reserved (section 5).
     The server `HEAD`s `blobs/<sha256>` for each entry and replies with the missing hashes,
     each with a presigned PUT URL valid for 10 minutes, bound to that exact key, length,
     and content type.
3. **Upload.** The CLI PUTs only the missing blobs to R2.
4. **Finalize.** `POST /_b/api/deploy/finalize`. For each newly uploaded blob, the server
   streams it from R2 and recomputes SHA-256 and size. A mismatch deletes the blob and
   fails the deploy. Then it writes `deployments/<deployId>.json` and swaps the slug
   pointer with `If-Match`. The pointer moves only after every blob is verified, so a
   visitor never sees a half-uploaded site.
5. Redeploying over an existing slug requires the CLI to send the deployId it expects
   to replace (or `--replace`), so an agent can't overwrite a site by accident.

The client-side tar exists to compute the digest and to make the walk match the server
rules. boidem does **not** store the original archive: the manifest plus blobs rebuild it.

## 4. Serving

The function streams the blob from R2 and does not redirect. Reasons: every response
must carry the sandbox CSP, private sites need an auth check, and a redirect to an R2 URL
would leave our origin and our headers. Function responses over 4.5 MB must be streamed
anyway. The cost: every uncached byte counts as Vercel Fast Origin Transfer (10 GB
included on Hobby). That is the tightest budget line, so caching matters.

Request flow for `/<slug>/<path>`: read the slug record (in-memory cache, 30 s), then the
manifest (cached by deployId forever, since it is immutable), resolve `<path>`
(`dir/` -> `dir/index.html`), then stream `blobs/<sha256>`. A `.md` deployment renders on
the server with the current `md@1` renderer, so stored pages get renderer fixes without
a redeploy.

Caching:

- Blobs are immutable by hash, so the instance cache never needs invalidation. The strong
  `ETag: "<sha256>.<first 8 hex of sha256(content type)>"` also covers the content type,
  because a 304 cannot change the type a browser has cached. A redeploy that maps an
  extension to a new type gets a new ETag even when the bytes are the same. The ETag uses the
  served type, so an `.mp3` is hashed with `audio/mpeg`.
- Public URLs are path-keyed, and the content behind a path changes on redeploy, so they
  can't be `immutable`. Use `Cache-Control: public, max-age=0, must-revalidate,
  s-maxage=60`: CDN hits cost no function call or origin transfer, browser revalidation
  returns a 304, and a redeploy shows up within about 60 s.
- Private sites: `Cache-Control: private, no-store`.

Headers on **every** response from site routes, including 404, 401 and errors:

```
Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals
  allow-downloads allow-popups-to-escape-sandbox
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
```

`/_b/*` app pages get a strict CSP with `frame-ancestors 'none'` instead.

The content type comes from the file extension (`contentType` in `src/rules.ts`), computed
by the server when it validates the manifest. The client never sends it. PDFs get the same
headers as every other file. A top-level PDF under this sandbox renders in Chrome's viewer,
and the viewer's download button works.

An `.mp3` file is served as `audio/mpeg` with `Content-Disposition: attachment`. The site
handler sets that type from the request path. The manifest keeps `.mp3` as
`application/octet-stream`, because the content type is hashed into the deployId, and
installed CLIs compute the deployId with the older table. Sites deployed before the change
get the new type with no redeploy. A sandboxed page has an opaque origin, so the browser
ignores `<a download>` on its links and navigates instead. In Chrome, a sandboxed media
document then fails to load its own file. With `attachment`, that navigation becomes a
download, and `<audio>` still plays the file.

## 4a. Showcase (`/`)

`/` lists every slug that is `public` and not `listed: false`, newest deploy first, as a card:
title, one-line description, an image or a drawn fallback, and a link to `/<slug>/`. A private
site never appears. `boidem deploy --unlisted` keeps a public site off the page (propose takes
`listed`, the ticket carries it, finalize writes it); `--listed` puts it back; no flag keeps the
slug's setting. The one rule for "on the page" is `entryFor` in `src/showcase/showcase.ts`.

**Cards.** At finalize, after the pointer swap, the server reads at most 64 KiB of the
deployment's `index.html` with a small bounded parser (no dependency): `<title>` (else
`og:title`), `meta name=description` (else `og:description`), and `og:image`. Text is
entity-decoded, stripped of control, bidi and zero-width characters, whitespace-collapsed and
cut to 80 / 160 characters. `og:image` counts only if it resolves to a file in this same
deployment under this same slug, with a raster content type (png, jpeg, webp, avif, gif; never
SVG) and at most 2 MiB; else a root `og.*`, `preview.*` or `still.*` does; else the card gets a
CSS-drawn kraft box labelled with the slug. Deployments older than cards (today's `hi`,
`specimen`) are backfilled lazily by the read side from their stored manifest and blob; nothing
is republished.

**Index and races.** The index is a cache; slug records stay the truth.

- Finalize re-derives its slug's entry with a compare-and-swap: read the index (ETag), _then_
  read the slug record and card, then `PUT If-Match`. Reading the index first means any writer
  that got in between fails the `If-Match`, so an older finalize cannot overwrite a newer one.
  Up to 4 attempts, then it writes `{stale: true}` unconditionally, which is safe because the
  index holds nothing a rebuild can't recompute. When the index is missing or already stale,
  finalize still writes `{stale: true}`: it never creates a partial index, and the new ETag makes
  any rebuild that read this slug before the change lose its write.
- The read side rebuilds when the index is missing, stale, malformed, or more than an hour old:
  `LIST slugs/`, read each record and card, then `PUT If-Match` (or `If-None-Match: *`) against the
  ETag it read first. A 412 means a finalize wrote after the rebuild started, so its snapshot may
  show a site that has since gone private: it is never served. A write that fails without an
  answer is treated the same way, since it may have landed or lost. The rebuild reads again, up to 3
  times, then falls back to the last good copy in memory or the calm note. Every finalize writes
  the index after its pointer swap, so no order of these steps can leave a private or unlisted
  site in the stored index. What remains is caching: a change reaches visitors within the 30 s
  memo plus the 60 s CDN window, the same as site pages. The hourly rebuild also picks up changes that
  bypass finalize (a future visibility command, sweeper or revive should still call
  `refreshShowcase`).
- Failures never fail a deploy: card and index work after the swap is logged and skipped, and
  the read side repairs it. A broken index is rebuilt; if storage is down the page shows a calm
  note (200, `no-store`) or the last good copy in memory, never a 500. A deployment with no R2
  config shows the same note, not an empty attic. Stored JSON is size-checked before it is read
  (index 1 MiB, records and cards 64 KiB, manifests 8 MiB).

**Headers.** The page never inlines or executes site content: every text field and attribute is
HTML-escaped, and images are only `<img src="/<slug>/<path>">`, served by the site handler with
the sandbox CSP like any site file. `/` gets its own policy, never the sandbox:

```
Content-Security-Policy: default-src 'none'; style-src 'sha256-…'; img-src 'self';
  base-uri 'none'; form-action 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cache-Control: public, max-age=0, s-maxage=60
```

No `stale-while-revalidate`: it would let the CDN keep showing a site for minutes after it went
private or unlisted.

No script, no web font, one hashed `<style>`.

**Cost per request** (N = public, listed sites):

| Case                                  | Function | Class A             | Class B                               |
| ------------------------------------- | -------- | ------------------- | ------------------------------------- |
| CDN hit (most traffic, `s-maxage=60`) | 0        | 0                   | 0                                     |
| Warm function, memo < 30 s            | 1        | 0                   | 0                                     |
| Cold or memo expired, index fresh     | 1        | 0                   | 1 (index)                             |
| Rebuild (missing, stale, or hourly)   | 1        | 2 (LIST, PUT index) | 1 + 2N (index, records, cards)        |
| First backfill of an old deployment   | +0       | +1 (PUT card)       | +2 (manifest, `index.html`)           |
| Added to each finalize                | 0        | 2 (card, index)     | 4 (`index.html`, index, record, card) |

Bound: the CDN lets through at most about one request a minute per region, about 43,000 a month
per region, each at most one Class B. Rebuilds run at most hourly: with N = 50 that is about
1,400 Class A and 73,000 Class B a month. Even at the 200-deploys/day cap, finalize adds about
12,000 Class A a month. All of it is a few percent of the 25% targets in section 8.

## 5. Isolation and auth

**Threat.** Sites and the app share the origin `boidem.snirsh.codes`. Site code is untrusted
(agent-generated). Without isolation, site JS could read app cookies or call
`/_b/api` with Snir's credentials.

- The CSP `sandbox` without `allow-same-origin` gives every site document an opaque
  origin. `document.cookie` and storage throw, and its requests to `/_b/api` are
  cross-origin: CORS blocks reading responses, `Origin: null` is rejected on every
  mutating endpoint, and `SameSite=Strict` cookies are not attached.
- Popups escape the sandbox (`allow-popups-to-escape-sandbox`). An inherited sandbox
  stops Chrome from showing a PDF opened with `target="_blank"`. Escaping does not
  weaken isolation. A top-level site document can already navigate itself to any URL,
  and the new document gets only the headers of its own response. Every site response
  carries the sandbox, so a site file in a popup is sandboxed by its own response. A popup
  that loads no URL (`about:blank`, `javascript:`, `blob:`) keeps the site's opaque origin.
  The opener cannot script a popup on the boidem origin. Navigations that the opener starts
  are cross-site, so they carry no `SameSite=Strict` cookie.
- Cookie `Path=/_b/` keeps the session cookie off site requests, but it is **not** a
  security boundary against same-origin JS. The sandbox is the boundary.
- The sandbox only protects responses that carry it. A site byte served by any route
  without the header (a raw-file route, an error page, a misconfigured rewrite) runs
  as `boidem.snirsh.codes` with full access. Rules: a single response helper sets the
  headers; there is no raw-blob route; a test asserts the header on 200/304/404/401/500
  for site routes.
- The app lives under `/_b/`, which no slug can claim (slugs must start with
  `[a-z0-9]`). Reserved list anyway: `_b`, `api`, `admin`, `login`, `static`,
  `favicon.ico`, `robots.txt`, `.well-known`.

**Passkey and session.** There is one WebAuthn credential, Snir's. Registration is open
only while the env var `SETUP_TOKEN` (which Snir sets himself) is present, and the token
must be presented at `/_b/setup`. After registration, Snir removes the token and the
setup route returns 404. Login issues a session cookie: `HttpOnly; Secure;
SameSite=Strict; Path=/_b/; Max-Age=43200` (12 h). Its value is an HMAC-signed
`{sub, iat, exp}` keyed by `SESSION_SIGNING_KEY` from env. No server-side session store.

**Private sites.** A `Path=/_b/` cookie never reaches `/<slug>/`, and subresource
requests from a sandboxed document are cross-site, so `SameSite` cookies are not sent
there either. Recommended: on a top-level visit, the site handler bounces through
`/_b/view` (which has the session) and redirects to `/<slug>/_v/<token>/`. `token` is
an HMAC over `{slug, exp: 12 h}`. Relative URLs carry the token with no cookie;
`Referrer-Policy: no-referrer` keeps it out of referers. The token is a scoped, expiring
capability; sharing the URL shares access until it expires.

**Agent auth.** `boidem device add` (run while logged in with the passkey) registers a
machine and shows a device key once. The key goes into the OS keychain. The device key
is `HMAC(UPLOAD_HMAC_KEY, deviceId)`, so the server stores only `devices.json` (names,
revocation). For each operation the CLI or stdio bridge mints a token:
`{deviceId, slug, action, exp <= 10 min, nonce}`, signed with the device key. It is
scoped to one slug and one action. The remote MCP endpoint accepts the same tokens
minted by the bridge. Credentials never go into site files, `boidem init` output,
manifests, or logs. Revoking a device is one ETag-guarded write.

## 6. Expiry, archive, GC

- **TTL 30 days, reset on visit.** The site handler writes `lastSeen` at most once per
  site per 24 h (conditional PUT; a 412 is dropped). Cost: at most one Class A per active
  site per day.
- **Sweeper.** A daily Vercel cron lists `slugs/` and moves records with
  `lastSeen > 30 d` to `archive/slugs/` (copy then delete). The URL then returns 404,
  with the CSP.
- **Revive.** `boidem revive <slug>` moves the record back if the slug is free and its
  blobs still exist. Same slug, same deployment.
- **GC.** A weekly cron builds the set of hashes referenced by live and archived
  manifests (the refcount) and deletes unreferenced blobs older than 24 h, to spare
  in-flight uploads. Each slug keeps its current deployment plus 2 previous ones; older
  manifests are deleted, and their `cards/<slug>/<deployId>.json` with them. Archived records past 90 days are deleted and their blobs fall
  to GC. Deletes are free ops on R2.

## 7. Rate limits

- **Edge:** Vercel WAF rate limiting is available on Hobby: 1 rule per project, fixed
  window 10 s to 10 min, keyed by IP/JA4, 1,000,000 allowed requests included
  ([docs](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting)). Use that
  one rule on `/_b/*` at 60 req/min per IP. It costs no R2 ops.
- **App:** no per-request counters in R2, since every counter bump is a Class A write.
  Keep coarse limits in `stats/<day>.json`, which finalize already writes: at most 200
  deploys per day, and no new deploys once tracked storage passes 5 GB.
- **Site visits** are not rate limited per IP. Vercel DDoS mitigation and the CDN absorb
  bursts. Hobby pauses features when a limit is hit instead of billing, which also caps
  the R2 reads that visits can cause (section 8).

## 8. Free-tier budget

Verified 2026-11-22 against [R2 pricing](https://developers.cloudflare.com/r2/pricing/),
[Vercel Hobby](https://vercel.com/docs/plans/hobby),
[Vercel limits](https://vercel.com/docs/limits), and
[Functions limits](https://vercel.com/docs/functions/limitations).

| Resource                          | Free per month                        | 25% target |
| --------------------------------- | ------------------------------------- | ---------- |
| R2 storage (Standard)             | 10 GB-month                           | 2.5 GB     |
| R2 Class A (PUT, Copy, List)      | 1,000,000                             | 250,000    |
| R2 Class B (GET, HEAD)            | 10,000,000                            | 2,500,000  |
| R2 egress                         | free                                  | n/a        |
| Vercel function invocations       | 1,000,000                             | 250,000    |
| Vercel active CPU                 | 4 CPU-hrs                             | 1 CPU-hr   |
| Vercel provisioned memory         | 360 GB-hrs                            | 90 GB-hrs  |
| Vercel Fast Data Transfer         | 100 GB                                | 25 GB      |
| Vercel Fast Origin Transfer       | 10 GB                                 | 2.5 GB     |
| Vercel CDN requests               | 1,000,000                             | 250,000    |
| WAF rate-limit allowed requests   | 1,000,000                             | n/a        |
| Function body / duration / memory | 4.5 MB req (20 MiB beta); 300 s; 2 GB | n/a        |

Watch-outs: R2 rounds usage up to the next billing unit, and R2 overage is billed, while
Vercel Hobby pauses instead. A 412 on a conditional PUT still counts as a Class A op.

Per-operation estimate (typical site: 20 files, 2 MB; redeploy changes 3 files):

| Operation           | Invocations      | Class A                          | Class B                                    | Notes                                   |
| ------------------- | ---------------- | -------------------------------- | ------------------------------------------ | --------------------------------------- |
| First deploy        | 2                | 22 (20 blobs, manifest, pointer) | 41 (record, 20 HEAD, 20 verify GET)        | presigned PUTs skip Vercel              |
| Redeploy, 3 changed | 2                | 5                                | 24                                         | dedupe skips 17 uploads                 |
| Visit, 1 request    | 1 (0 on CDN hit) | <= 1 per site per day            | 1-3 (blob; record/manifest usually cached) | uncached bytes hit Fast Origin Transfer |

Headroom at the 25% target: about 11,000 first deploys/month on Class A; about
250,000 uncached site requests/month on invocations (the binding limit with CDN
requests); Class B can't get past about 3M a month because Vercel pauses first; about
2.5 GB of origin transfer, roughly 1,250 cold 2 MB page loads, which is why public
responses get `s-maxage`; storage for about 1,250 typical sites, or 25 at the 100 MiB
cap. CPU: finalize hashing 100 MiB takes well under 1 s; serving is mostly I/O wait,
which doesn't count as active CPU.

## 9. What Snir needs to do

Only steps that need Snir's own accounts or secrets:

1. Enable R2 on his Cloudflare account (free tier). Create bucket `boidem` and an R2 API
   token scoped to that bucket with Object Read & Write.
2. Enter the R2 account id, access key id, secret, and bucket name into the Vercel
   project env himself, via the path vercel-keeper chose.
3. Generate (e.g. `openssl rand -base64 32`) and enter `SESSION_SIGNING_KEY`,
   `UPLOAD_HMAC_KEY`, and `SETUP_TOKEN` himself.
4. Register the passkey once at `/_b/setup`, then delete `SETUP_TOKEN` from env.
5. Run `boidem device add` on each machine that should publish.

Done by others: vercel-keeper creates the Vercel project and the `boidem.snirsh.codes` DNS
record, requested via sous-chef.

## 10. Out of scope

No top bar or preview shell, explorer, "my sites" list, dashboard or admin page. The one gallery
is the public showcase at `/` (section 4a): public, listed sites only, read-only, no private data.
No discovery, ranking, thumbnails, comments, drawings, analytics, browser SDK, Slack hooks,
or backend APIs for site code (no db, AI or websockets). No multi-user features, sharing,
forks, custom domains, anonymous publishing or anything paid. New feature asks first get
shown how the existing pieces already do it; anything new goes to Snir as a proposal.

## 11. Open questions

1. **Private-site auth: path token or `SameSite=None` view cookie?** Recommend the path
   token. Cookies from opaque-origin documents depend on browser third-party-cookie
   policy (Safari is the risk). Spike both on Safari and Chrome before building.
2. **Blob verification: server re-hash, or R2-checked SHA-256 on the presigned PUT?**
   Recommend server re-hash for v1. It is simple and verified to work. Switch only if R2
   is confirmed to enforce a signed `x-amz-checksum-sha256` on presigned PUTs.
3. **Rollback command?** Recommend no for v1. Keep 2 previous deployments so it can be
   added without migration.
4. **Archive retention before GC.** Recommend 90 days. Storage is cheap at this scale.
5. **Next.js or plain functions?** Recommend plain Node functions + `vercel.json`. Less
   code, cold starts, and surface.
6. **What does `boidem.snirsh.codes/` show?** Decided (Snir, 2026-11-23): the public showcase,
   section 4a. Previously recommended a CSP'd 404. The full list, private sites included,
   still belongs behind login at `/_b/`.
