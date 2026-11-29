# Cloud runs on a cloud

A cloud agent's jobs each run on a machine that exists only while its job does (docs/DESIGN.md, Cloud runs). Connect
somewhere for them to run from **Settings → Cloud runners → Connect**, in one click and one paste:

| | You do | The hub then |
|---|---|---|
| **Azure** | choose a region, click **Open Azure Cloud Shell**, paste the line (it's on your clipboard) | the line makes a resource group `binders-runs` with a Container Apps environment and a session pool of binders-machine (Azure keeps one session of it ready), lets the hub start sessions there (its own Azure identity, or a service principal made for it), and connects |
| **AWS** | choose a region, click **Open AWS CloudShell**, paste the line | the line makes a bucket, a MicroVM image of binders-machine, a way out to the internet, and an IAM user that can only start and stop those MicroVMs, and connects |
| **Cloudflare** | click **Create the token** (its permissions ticked), paste it | copies binders-machine into your Cloudflare registry, deploys its Worker, makes its container application, turns on its address, and connects |
| **A machine of yours** | click **Make the line**, run it on the machine | the machine links and hosts each job in a container (`binders host`) |

What runs cost: Settings → Cloud runners shows what's running now, each month's runs, their time and estimated cost by
cloud, agent and Binder, and each run with how it ended, at each cloud's list prices or the ones you give it (Prices).
Mind Azure's session pools: they keep a 16-core node running between runs (`cloud/azure/README.md`).

Each line is good for an hour and for one setup, and safe to paste again if it stops partway: it carries on. The line
is the whole script (gzipped, in base64; **See what it runs** shows it), so the shell needs nothing from the hub to run
it. A shell that can't reach the hub ends with one more line, `binders-setup:…`, to paste back on the page: what it
made, sealed to a key the hub made for that setup alone, so even a secret in it is never in the shell in the clear.
The line names binders-machine by its digest as the registry has it then (`binders-machine@sha256:…`), not by a tag a
cloud may keep an old image under: set a cloud up again to give it a newer binders-machine.

## How machines and the hub talk

A machine asks the hub for its job, its models and its tools' MCP as it works. Each cloud is set up one of two ways:

| | Use it when | How |
|---|---|---|
| **The hub reaches them** (the default) | the hub is on a private network, or anywhere the machines can't reach | the hub opens a channel to each run's machine, through the cloud's own way in, and everything the machine asks of the hub comes back over it (the relay, `shared/relay.ts`). Nothing of the hub is opened to the machines, and only what a machine asks of a hub gets through |
| **They reach the hub** | the machines can reach the hub's address, its public one or its private one from a network of their own | each machine calls the hub at the address the page proposes: its private one when the hub runs on Azure or EC2 (from its machine's own metadata), else `BINDERS_CLOUD_HUB_URL` or its public one. On Azure that's a **Container Apps job** (nothing runs between runs) in a network peered with the hub's, and on AWS MicroVMs in the hub's own VPC |

Through the relay the machine's runner, tools and links call a proxy on the machine as their hub, and the hub answers
each request as if it had come to it directly: a WebSocket to the machine on AWS and Cloudflare, plain POSTs on Azure,
whose session pools aren't said to pass WebSockets. Each run's channel has a key of its own, and the hub counts each
run apart. A machine of yours works the same way: `binders host --listen 4410` (Settings → Cloud runners → A machine of
yours → The hub reaches it) listens for the hub on that port, gives a line to paste back on the page (where it is, and
the key only the hub may open its channel with), and joins, links and hosts runs through the hub's channel to it. Its
line fetches the runner from Binders' own release, as it can't reach the hub for it, and the hub keeps it current from
then on.

A private network, on Azure: the line makes a network `binders-runs` with a range clear of the hub's network and those
peered with it, peers it both ways with the hub's (or uses `BINDERS_SUBNET`, a subnet you have that reaches the hub),
asks Azure whether the hub's firewall lets that range in on the hub's port (Network Watcher's IP flow check), and if it
doesn't, prints the rule and adds it only when you say so. Then a workload-profiles environment in that subnet (internal,
its way out Azure's own) and a manual job of binders-machine, which the hub starts an execution of for each run with the
**Container Apps Jobs Operator** role on it. On AWS: a `binders-runs` security group in the hub's VPC (or
`BINDERS_SUBNETS`), its MicroVMs' network connector in the hub's subnet, and the rule letting that group reach the hub,
printed and added only when you say so.

The AWS and Cloudflare setups are written from each cloud's documentation and haven't yet been run against a live
account. Azure's has run against stand-ins of its CLI in the tests.

## By hand

A hub's environment can set a cloud up too (`deploy/hub.env.example`, `BINDERS_CLOUD_AZURE_*`, `BINDERS_CLOUD_AWS_*`,
`BINDERS_CLOUD_CLOUDFLARE_*`), and `cloud/cloudflare` is the Worker to deploy with wrangler yourself. Its machines
reach the hub at its public address (`BINDERS_CLOUD_HUB_URL` overrides it), or, with `BINDERS_CLOUD_<AZURE|AWS|CLOUDFLARE>_REACH=hub`,
the hub reaches them.
