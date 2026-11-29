# Cloud runs on a cloud

A cloud agent's jobs each run on a machine that exists only while its job does (docs/DESIGN.md, Cloud runs). Besides
your own machines (`binders host`), a hub can start them on three clouds. Each runs `ghcr.io/binders-io/binders-machine`
in its session mode: the machine waits for the hub's start, with the run's variables in its body, runs that one job, and
ends.

| Cloud | What a run gets | Set up |
|---|---|---|
| Azure Container Apps dynamic sessions | a session of a custom-container pool (Hyper-V isolated), the pool's size | [azure](azure/README.md) |
| AWS Lambda MicroVMs | a Firecracker MicroVM, up to 8 hours | [aws](aws/README.md) |
| Cloudflare Containers | a container instance behind a Worker of yours | [cloudflare](cloudflare/README.md) |

Each is set on the hub by its environment (below). Once one is there, an agent's Run it in the cloud offers it, and an
agent that names none gets your own machines first, then a cloud.

```sh
# Azure: the pool's management endpoint, and how the hub signs in to it.
BINDERS_CLOUD_AZURE_ENDPOINT=https://<pool>.<environment-id>.<region>.azurecontainerapps.io
BINDERS_CLOUD_AZURE_IDENTITY=managed            # the hub's VM's own identity; or, with a service principal:
BINDERS_CLOUD_AZURE_TENANT_ID=… BINDERS_CLOUD_AZURE_CLIENT_ID=… BINDERS_CLOUD_AZURE_CLIENT_SECRET=…

# AWS: the MicroVM image and the role a MicroVM runs as; the hub uses the AWS CLI (2.35.10+) on its machine.
BINDERS_CLOUD_AWS_REGION=eu-west-1 BINDERS_CLOUD_AWS_IMAGE=arn:aws:lambda:…:microvm-image:binders-machine
BINDERS_CLOUD_AWS_ROLE=arn:aws:iam::…:role/binders-microvm BINDERS_CLOUD_AWS_CONNECTOR=arn:…   # egress, optional

# Cloudflare: the Worker's address and the secret both ends hold.
BINDERS_CLOUD_CLOUDFLARE_URL=https://binders-machines.<account>.workers.dev BINDERS_CLOUD_CLOUDFLARE_SECRET=…
```

Each machine reaches the hub at its public address (`BINDERS_CLOUD_HUB_URL` overrides it), so the hub must be
reachable from the cloud, and the machine needs outbound internet for GitHub and the hub.
