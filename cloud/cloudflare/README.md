# Cloud runs on Cloudflare Containers

Connect it in **Settings → Cloud runners → Cloudflare**: click **Create the token** (Cloudflare's page opens with
Workers scripts and Containers to edit and the account to read ticked; if Containers isn't, tick it), create it, and
paste it. The hub, with that token (`hub/src/cloud/cloudflare.ts`):

1. copies binders-machine (linux/amd64) from GHCR into your account's Cloudflare registry, which is where Containers
   take their images from, with no Docker;
2. uploads its Worker, with a secret it makes and alone holds;
3. makes the Worker's container application (`standard-4`: 4 vCPUs, 12 GiB), pinned to the image's digest;
4. turns on its workers.dev address, and connects. By default the hub reaches each run's container through the Worker
   (`/relay`, a WebSocket, `cloud/README.md`), so the hub itself needn't be reachable from Cloudflare.

Containers need a Workers Paid plan. This setup is written from Cloudflare's API reference and hasn't yet been run
against a live account.

## By hand

The files here are the same Worker for wrangler, with the `@cloudflare/containers` package: `npm install`,
`npx wrangler secret put BINDERS_SECRET`, `npx wrangler deploy`, then set `BINDERS_CLOUD_CLOUDFLARE_URL` and
`BINDERS_CLOUD_CLOUDFLARE_SECRET` on the hub.
