# Cloud runs on Azure Container Apps dynamic sessions

Each run is a session of a custom-container session pool: allocated by the hub's first request, by the run's id, and
stopped when the run ends (or when its container exits). Sessions run in Hyper-V isolation, start from a pool of ready
instances, and cost nothing between runs beyond the ready instances you keep.

## Make the pool

In a Container Apps environment of yours (one with workload profiles, in a region that has dynamic sessions):

```sh
az containerapp sessionpool create \
  --name binders-runs --resource-group <rg> --environment <environment> --location <region> \
  --container-type CustomContainer \
  --image ghcr.io/binders-io/binders-machine:latest \
  --target-port 8080 --env-vars BINDERS_SESSION_PORT=8080 \
  --cpu 2 --memory 4Gi \
  --lifecycle-type OnContainerExit --max-alive-period 28800 \
  --network-status EgressEnabled \
  --max-sessions 20 --ready-sessions 1
```

`--lifecycle-type OnContainerExit` ends a session when its machine does, which is when its run is done.
`--network-status EgressEnabled` lets it reach the hub and GitHub. Every session gets the pool's cores and memory, so
make one pool for each size you want, each set on its own hub, or choose the size that suits most of your work. A
session goes up to 2 cores and 4 GiB (`az containerapp sessionpool create --help` says what your CLI allows).

## Let the hub in

The hub calls the pool's data plane with a Microsoft Entra token for `https://dynamicsessions.io`. Give the identity
it signs in with the **Azure ContainerApps Session Executor** role on the pool:

```sh
az role assignment create --role "Azure ContainerApps Session Executor" \
  --assignee <principal-id> --scope $(az containerapp sessionpool show -n binders-runs -g <rg> --query id -o tsv)
```

Then, on the hub:

```sh
BINDERS_CLOUD_AZURE_ENDPOINT=$(az containerapp sessionpool show -n binders-runs -g <rg> --query properties.poolManagementEndpoint -o tsv)
BINDERS_CLOUD_AZURE_IDENTITY=managed   # a hub on an Azure VM with a managed identity (BINDERS_CLOUD_AZURE_CLIENT_ID for a user-assigned one)
# or a service principal: BINDERS_CLOUD_AZURE_TENANT_ID, BINDERS_CLOUD_AZURE_CLIENT_ID, BINDERS_CLOUD_AZURE_CLIENT_SECRET
```
