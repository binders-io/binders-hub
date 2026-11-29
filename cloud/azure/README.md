# Cloud runs on Azure

Connect it in **Settings → Cloud runners → Azure**: choose a region and click **Open Azure Cloud Shell**, then paste
the line the hub put on your clipboard. The line runs the hub's setup script
(`hub/src/cloud/scripts/azure.sh`) with `az`, as you. With several subscriptions it asks which (Enter keeps the one
Cloud Shell is in; `BINDERS_SUBSCRIPTION` names one without asking).

**The hub reaches them** (the default) is **Azure Container Instances**: a container group of binders-machine for each
run, which the hub makes when the run starts and removes when it ends, billed by the second while it runs and nothing
between runs (about $0.0405 a vCPU-hour and $0.00445 a GB-hour in East US at list price; a medium run is 2 vCPUs and
4 GB). The line:

1. makes the resource group `binders-runs`;
2. registers Container Instances (`Microsoft.ContainerInstance`) in the subscription;
3. gives the hub the **Contributor** role on that resource group alone, to make and remove its runs' containers there:
   the hub's own managed identity when it runs on an Azure VM with one, else a service principal made for it alone;
4. tells the hub, which connects (waiting the few minutes a new role takes to arrive), or, where Cloud Shell can't
   reach the hub, ends with a line to paste back on the page.

Each run's container has a public address, which the hub alone may use: the hub makes a certificate for the run, gives
it to the container as a secret, and pins it, so the machine serves HTTPS that only the hub trusts, and every request
must carry a key of the run's own (also a secret). The hub reaches it over that (the relay, `cloud/README.md`), so a hub
on a private network needs nothing opened to Azure. A start takes a minute or two: Azure pulls binders-machine for each.

Clouds set up before as a session pool keep working, but cost: session pools of custom containers are billed on Azure's
Dedicated plan, by whole E16 nodes (16 vCPU, 128 GiB, about $1.55 an hour at list price), and a pool keeps one for its
ready session, about $37 a day with nothing running. Settings → Cloud runners shows it under This month.

**They reach the hub** sets up a Container Apps job instead, which runs nothing between runs: a network peered with the
hub's VM's (or the subnet in `BINDERS_SUBNET`), the hub's firewall checked for that range on its port (the rule printed,
and added only if you say so), an environment in that subnet, a manual job of binders-machine (8 hours at most, no
retries), and the **Container Apps Jobs Operator** role on the job for the hub. Peering the hub's network back needs the
right to peer it (Network Contributor there); without it the line says who to ask.

You need to be able to make resource groups and assign roles in the subscription (Owner, or Contributor with User
Access Administrator), and, without a hub identity, to register applications in the tenant.
