# Cloud runs on a cloud

A cloud agent's jobs each run on a machine that exists only while its job does (docs/DESIGN.md, Cloud runs). Connect
somewhere for them to run from **Settings → Cloud runs → Connect**, in one click and one paste:

| | You do | The hub then |
|---|---|---|
| **Azure** | choose a region, click **Open Azure Cloud Shell**, paste the line (it's on your clipboard) | the line makes a resource group `binders-runs` with a Container Apps environment and a session pool of binders-machine that keeps nothing running between jobs, lets the hub start sessions there (its own Azure identity, or a service principal made for it), and connects |
| **AWS** | choose a region, click **Open AWS CloudShell**, paste the line | the line makes a bucket, a MicroVM image of binders-machine, a way out to the internet, and an IAM user that can only start and stop those MicroVMs, and connects |
| **Cloudflare** | click **Create the token** (its permissions ticked), paste it | copies binders-machine into your Cloudflare registry, deploys its Worker, makes its container application, turns on its address, and connects |
| **A machine of yours** | click **Make the line**, run it on the machine | the machine links and hosts each job in a container (`binders host`) |

Each line is good for an hour and for one setup, and safe to paste again if it stops partway: it carries on.

The AWS and Cloudflare setups are written from each cloud's documentation and haven't yet been run against a live
account. Azure's has run against stand-ins of its CLI in the tests.

## By hand

A hub's environment can set a cloud up too (`deploy/hub.env.example`, `BINDERS_CLOUD_AZURE_*`, `BINDERS_CLOUD_AWS_*`,
`BINDERS_CLOUD_CLOUDFLARE_*`), and `cloud/cloudflare` is the Worker to deploy with wrangler yourself. Each machine
reaches the hub at its public address (`BINDERS_CLOUD_HUB_URL` overrides it).
