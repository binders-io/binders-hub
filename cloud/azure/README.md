# Cloud runs on Azure Container Apps dynamic sessions

Connect it in **Settings → Cloud runners → Azure**: choose a region and click **Open Azure Cloud Shell**, then paste
the line the hub put on your clipboard. The line runs the hub's setup script
(`hub/src/cloud/scripts/azure.sh`) with `az`, as you. With several subscriptions it asks which (Enter keeps the one
Cloud Shell is in; `BINDERS_SUBSCRIPTION` names one without asking). Then it:

1. registers Container Apps (`Microsoft.App`) in the subscription;
2. makes the resource group `binders-runs`;
3. makes a Container Apps environment with workload profiles and no log workspace;
4. makes a custom-container session pool of `ghcr.io/binders-io/binders-machine` (port 8080, 2 cores, 4 GiB, ends a
   session when its container exits, egress on; Azure keeps one session of it ready, as a pool won't keep none);
5. gives the hub the **Azure ContainerApps Session Executor** role on the pool: the hub's own managed identity when
   it runs on an Azure VM with one, else a service principal made for it alone;
6. tells the hub, which connects (waiting the few minutes a new role takes to arrive), or, where Cloud Shell can't
   reach the hub, ends with a line to paste back on the page.

By default the hub reaches each session through the pool (the relay, `cloud/README.md`), so a hub on a private network
needs nothing opened to Azure.

**What it costs.** Session pools of custom containers are billed on Azure's Dedicated plan, by whole E16 nodes
(16 vCPU, 128 GiB, about $1.55 an hour in East US at list price), and a pool keeps at least one for its ready session:
about $37 a day with nothing running. Settings → Cloud runners shows it under This month. A Container Apps job
(**They reach the hub**) runs nothing between runs.

**They reach the hub** sets up a Container Apps job instead, which runs nothing between runs: a network peered with the
hub's VM's (or the subnet in `BINDERS_SUBNET`), the hub's firewall checked for that range on its port (the rule printed,
and added only if you say so), an environment in that subnet, a manual job of binders-machine (8 hours at most, no
retries), and the **Container Apps Jobs Operator** role on the job for the hub. Peering the hub's network back needs the
right to peer it (Network Contributor there); without it the line says who to ask.

You need to be able to make resource groups and assign roles in the subscription (Owner, or Contributor with User
Access Administrator), and, without a hub identity, to register applications in the tenant.
