# boidem

single-tenant publish-in-one-step static hosting at boidem.snirsh.codes

Production runs on Vercel Hobby with Cloudflare R2 for storage. A fork is not this deployment. It needs its own Vercel project, R2 bucket, secrets and domain.

## Setup

Requires Node 22 or later.

```sh
git clone https://github.com/snirsh/boidem.git
cd boidem
npm i
npm test
npm run typecheck
npm run build:cli   # builds the CLI into dist/cli; the bin is dist/cli/cli/bin.js
```

## Environment variables

Names only. Never commit values. `.env*` files, `.vercel/` and `*.pem` are gitignored.

Host (Vercel functions):

- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`: storage, read by `r2ConfigFromEnv` / `storeFromEnv`.
- `UPLOAD_HMAC_KEY`: master key that `api/deploy` uses to verify device-signed uploads.

CLI:

- `BOIDEM_URL`: base URL to deploy to. Defaults to `SITE_ORIGIN`.
- `BOIDEM_DEVICE_ID`, `BOIDEM_DEVICE_KEY`: device credentials. Set both or neither. They normally live in the local device file that `boidem device keygen <deviceId>` writes under `~/.config/boidem`, not in the repo and not in env.
- `XDG_CONFIG_HOME`, `HOME` (optional): used only to locate `~/.config/boidem`.

Live integration tests (optional, `test/integration/r2-live.test.ts`; skipped when unset):

- `BOIDEM_IT_S3_ENDPOINT`, `BOIDEM_IT_S3_ACCESS_KEY_ID`, `BOIDEM_IT_S3_SECRET_ACCESS_KEY`, `BOIDEM_IT_S3_BUCKET`, `BOIDEM_IT_S3_REGION`

## Forking

The site origin is hardcoded. A fork must change both places:

- `src/serve/site.ts:17`: `SITE_ORIGIN = 'https://boidem.snirsh.codes'`
- `api/home.ts:11`: `new Request('https://boidem.snirsh.codes/', ...)`

## Fonts

`examples/city/index.html` embeds Instrument Serif as a woff2 `@font-face`. The font is licensed under the SIL Open Font License 1.1. The license text is in [OFL.txt](OFL.txt).
