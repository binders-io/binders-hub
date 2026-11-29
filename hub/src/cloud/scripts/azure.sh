#!/usr/bin/env bash
# Binders: cloud runs on Azure Container Apps dynamic sessions, set up from Azure Cloud Shell in one paste.
#
# The hub hands this out with its address, a one-time code, the region and the machine image filled in (Settings →
# Cloud runs → Azure), as the line itself, so a hub this shell can't reach gives it all the same. It makes, in the subscription Cloud Shell is in: a resource group, a Container Apps environment
# (workload profiles, no log workspace), and a session pool of binders-machine with nothing kept running; gives the hub
# the right to start sessions there (its own Azure identity when it has one, else a service principal made for it);
# and tells the hub, which connects: or, where this shell can't reach the hub, ends with a line to paste back in it. Safe
# to run again: what's there already is kept.
set -euo pipefail

HUB='__HUB__'
CODE='__CODE__'
REGION='__REGION__'
IMAGE='__IMAGE__'
# The hub's own managed identity, when it runs on Azure: given the role, and no secret is made.
HUB_PRINCIPAL='__PRINCIPAL__'
# Who reaches whom: the hub its machines (hub), or they the hub (machine). The hub's public key, to seal a paste-back.
REACH='__REACH__'
SEAL='__SEAL__'

RG=binders-runs
ENVIRONMENT=binders-runs
POOL=bindersruns
ROLE='Azure ContainerApps Session Executor'

# __COMMON__
trap 'fail "It stopped at line $LINENO of the setup. Run the line again to carry on from there."' ERR

command -v az >/dev/null || fail 'This is for Azure Cloud Shell (shell.azure.com), where az is signed in already.'
# Which subscription: one named (BINDERS_SUBSCRIPTION), or chosen from a list when there are several, else the one
# Cloud Shell is in.
if [ -n "${BINDERS_SUBSCRIPTION:-}" ]; then
  # By id or by name: of several by one name (a disabled one beside it), the one that's enabled.
  NAMED=$(az account list --query "[?(id=='$BINDERS_SUBSCRIPTION' || name=='$BINDERS_SUBSCRIPTION') && state=='Enabled'].id | [0]" -o tsv)
  [ -n "$NAMED" ] || fail "There's no enabled subscription $BINDERS_SUBSCRIPTION here."
  az account set --subscription "$NAMED"
else
  SUBSCRIPTIONS=$(az account list --query "[?state=='Enabled'].[id, name]" -o tsv)
  if [ "$(printf '%s\n' "$SUBSCRIPTIONS" | grep -c .)" -gt 1 ] && { : < /dev/tty; } 2>/dev/null; then
    printf '\nWhich subscription? Press Enter for %s.\n' "$(az account show --query name -o tsv)"
    printf '%s\n' "$SUBSCRIPTIONS" | awk -F'\t' '{ printf "  %d) %s\n", NR, $2 }'
    read -r PICK < /dev/tty || PICK=''
    CHOSEN=$(printf '%s\n' "$SUBSCRIPTIONS" | sed -n "${PICK:-0}p" | cut -f1)
    if [ -n "$CHOSEN" ]; then az account set --subscription "$CHOSEN"; fi
  fi
fi
SUBSCRIPTION=$(az account show --query name -o tsv)
say "Setting up cloud runs in $SUBSCRIPTION, $REGION"

say 'Registering Container Apps in the subscription'
az provider register --namespace Microsoft.App --wait -o none

say 'Making the resource group binders-runs'
az group create --name "$RG" --location "$REGION" -o none

if ! az containerapp env show --name "$ENVIRONMENT" --resource-group "$RG" -o none 2>/dev/null; then
  say 'Making the Container Apps environment (a few minutes)'
  az containerapp env create --name "$ENVIRONMENT" --resource-group "$RG" --location "$REGION" --enable-workload-profiles --logs-destination none -o none
fi

if ! az containerapp sessionpool show --name "$POOL" --resource-group "$RG" -o none 2>/dev/null; then
  say 'Making the session pool of binders-machine'
  pool() { az containerapp sessionpool create --name "$POOL" --resource-group "$RG" --location "$REGION" --environment "$ENVIRONMENT" \
    --container-type CustomContainer --image "$IMAGE" --target-port 8080 --env-vars BINDERS_SESSION_PORT=8080 \
    --cpu 2 --memory 4Gi --lifecycle-type OnContainerExit --max-alive-period 28800 --network-status EgressEnabled \
    --max-sessions 20 --ready-sessions "$1" -o none; }
  # Nothing kept running between jobs, where the pool allows it; else one session kept ready.
  pool 0 2>/dev/null || pool 1
fi
POOL_ID=$(az containerapp sessionpool show --name "$POOL" --resource-group "$RG" --query id -o tsv)
ENDPOINT=$(az containerapp sessionpool show --name "$POOL" --resource-group "$RG" --query properties.poolManagementEndpoint -o tsv)

if [ -n "$HUB_PRINCIPAL" ]; then
  say "Letting the hub's own Azure identity start sessions in the pool"
  az role assignment create --assignee-object-id "$HUB_PRINCIPAL" --assignee-principal-type ServicePrincipal --role "$ROLE" --scope "$POOL_ID" -o none 2>/dev/null || true
  RESULT=$(json endpoint "$ENDPOINT" identity managed region "$REGION")
else
  say 'Making a service principal for the hub, allowed to start sessions in the pool alone'
  read -r APP SECRET TENANT < <(az ad sp create-for-rbac --name "binders-hub-runs-$CODE" --role "$ROLE" --scopes "$POOL_ID" --query '[appId, password, tenant]' -o tsv)
  RESULT=$(json endpoint "$ENDPOINT" identity principal tenant "$TENANT" clientId "$APP" secret "$SECRET" region "$REGION")
fi

finish "$RESULT"
