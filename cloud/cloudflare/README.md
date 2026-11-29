# Cloud runs on Cloudflare Containers

Each run is a container instance of binders-machine behind a Worker of yours: the hub reaches it through the Worker,
with a secret both hold, by the run's id. Containers need a Workers Paid plan. An instance is `standard-4` (4 vCPUs,
12 GiB) unless you change `instance_type` in `wrangler.jsonc`.

```sh
cd cloud/cloudflare
npm install
npx wrangler secret put BINDERS_SECRET     # a long random secret; the same goes on the hub
npx wrangler deploy
```

Then, on the hub:

```sh
BINDERS_CLOUD_CLOUDFLARE_URL=https://binders-machines.<your-subdomain>.workers.dev
BINDERS_CLOUD_CLOUDFLARE_SECRET=<the same secret>
```

Cloudflare builds the image for linux/amd64 from `Dockerfile` here, which starts from binders-machine.
