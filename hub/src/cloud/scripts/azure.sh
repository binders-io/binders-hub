#!/usr/bin/env bash
# Binders: cloud runs on Azure Container Apps dynamic sessions, set up from Azure Cloud Shell in one paste.
#
# The hub hands this out with its address, a one-time code, the region and the machine image filled in (Settings →
# Cloud runs → Azure). It makes, in the subscription Cloud Shell is in: a resource group, a Container Apps environment
# (workload profiles, no log workspace), and a session pool of binders-machine with nothing kept running; gives the hub
# the right to start sessions there (its own Azure identity when it has one, else a service principal made for it);
# and tells the hub, which connects. Safe to run again: what's there already is kept.
set -euo pipefail

HUB='__HUB__'
CODE='__CODE__'
REGION='__REGION__'
IMAGE='__IMAGE__'
# The hub's own managed identity, when it runs on Azure: given the role, and no secret is made.
HUB_PRINCIPAL='__PRINCIPAL__'

RG=binders-runs
ENVIRONMENT=binders-runs
POOL=bindersruns
ROLE='Azure ContainerApps Session Executor'

json() { python3 -c 'import json,sys; print(json.dumps(dict(zip(sys.argv[1::2], sys.argv[2::2]))))' "$@"; }
tell() { curl -fsS -m 30 -X POST "$HUB/api/cloud/setup/$CODE/report" -H 'content-type: application/json' --data "$1" >/dev/null || true; }
say() { printf '\n\033[1m%s\033[0m\n' "$*"; tell "$(json step "$*")"; }
fail() { printf '\n\033[31m%s\033[0m\n' "$*" >&2; tell "$(json failed "$*")"; exit 1; }
trap 'fail "It stopped at line $LINENO of the setup. Run the line again to carry on from there."' ERR

command -v az >/dev/null || fail 'This is for Azure Cloud Shell (shell.azure.com), where az is signed in already.'
# Which subscription: one named (BINDERS_SUBSCRIPTION), or chosen from a list when there are several, else the one
# Cloud Shell is in.
if [ -n "${BINDERS_SUBSCRIPTION:-}" ]; then
  az account set --subscription "$BINDERS_SUBSCRIPTION"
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

say 'Telling the hub'
tell "{\"result\":$RESULT}"
printf '\n\033[32m%s\033[0m\n' 'Done. The hub connects to the pool now: Settings → Cloud runs says when it’s ready.'
