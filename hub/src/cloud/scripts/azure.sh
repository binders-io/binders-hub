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
# Who reaches whom: the hub its machines (hub: a session pool, the hub opening the relay through it), or they the hub
# (machine: a Container Apps job, nothing running between runs, at HUB_ADDRESS, from a network peered with the hub's
# VM's when HUB_VM says which, or from BINDERS_SUBNET). The hub's public key, to seal a paste-back.
REACH='__REACH__'
SEAL='__SEAL__'
HUB_ADDRESS='__HUB_ADDRESS__'
HUB_VM='__HUB_VM__'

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

if [ "$REACH" = machine ]; then
  # A job, for its machines to reach the hub; nothing running between runs.
  JOBS_ENVIRONMENT=binders-jobs
  JOB=bindersjob
  SUBNET_ID="${BINDERS_SUBNET:-}"
  if [ -z "$SUBNET_ID" ] && [ -n "$HUB_VM" ]; then
    say "Finding the hub's network"
    HUB_NIC=$(az vm show --ids "$HUB_VM" --query 'networkProfile.networkInterfaces[0].id' -o tsv)
    HUB_SUBNET=$(az network nic show --ids "$HUB_NIC" --query 'ipConfigurations[0].subnet.id' -o tsv)
    HUB_VNET=${HUB_SUBNET%/subnets/*}
    TAKEN=$(az network vnet show --ids "$HUB_VNET" --query '[addressSpace.addressPrefixes[], virtualNetworkPeerings[].remoteAddressSpace.addressPrefixes[]][]' -o tsv)
    # A /24 of 10.240.0.0/12 that overlaps neither the hub's network nor those peered with it, and a /27 of it for jobs.
    read -r RANGE JOBS_RANGE < <(python3 -c '
import ipaddress, sys
taken = [ipaddress.ip_network(t, strict=False) for t in sys.argv[1].split() if t]
for net in ipaddress.ip_network("10.240.0.0/12").subnets(new_prefix=24):
    if not any(net.overlaps(t) for t in taken):
        print(net, next(net.subnets(new_prefix=27))); break
' "$TAKEN") || true
    [ -n "$RANGE" ] || fail 'There’s no free range beside the hub’s network: give a subnet that reaches the hub (BINDERS_SUBNET).'
    if ! az network vnet show --name binders-runs --resource-group "$RG" -o none 2>/dev/null; then
      say "Making the network binders-runs ($RANGE), peered with the hub's"
      az network vnet create --name binders-runs --resource-group "$RG" --location "$REGION" --address-prefixes "$RANGE" --subnet-name jobs --subnet-prefixes "$JOBS_RANGE" -o none
      az network vnet subnet update --name jobs --vnet-name binders-runs --resource-group "$RG" --delegations Microsoft.App/environments -o none
    fi
    OUR_VNET=$(az network vnet show --name binders-runs --resource-group "$RG" --query id -o tsv)
    RANGE=$(az network vnet show --name binders-runs --resource-group "$RG" --query 'addressSpace.addressPrefixes[0]' -o tsv)
    az network vnet peering create --name to-hub --vnet-name binders-runs --resource-group "$RG" --remote-vnet "$HUB_VNET" --allow-vnet-access -o none 2>/dev/null || true
    HUB_SUB=$(printf '%s' "$HUB_VNET" | cut -d/ -f3)
    HUB_VNET_RG=$(printf '%s' "$HUB_VNET" | cut -d/ -f5)
    az network vnet peering create --name "binders-runs-$(printf '%s' "$OUR_VNET" | cut -d/ -f3 | cut -c1-8)" --vnet-name "${HUB_VNET##*/}" --resource-group "$HUB_VNET_RG" --subscription "$HUB_SUB" --remote-vnet "$OUR_VNET" --allow-vnet-access -o none 2>/dev/null \
      || say "The hub's network couldn't be peered back from here: ask whoever runs it to peer ${HUB_VNET##*/} with binders-runs ($RANGE)."
    SUBNET_ID="$OUR_VNET/subnets/jobs"
    # The hub's own firewall: does it let the jobs in, on its port?
    HUB_IP=$(printf '%s' "$HUB_ADDRESS" | sed -E 's#^https?://\[?([^]/:]+)\]?.*#\1#')
    HUB_PORT=$(printf '%s' "$HUB_ADDRESS" | sed -nE 's#^https?://[^/]*:([0-9]+).*#\1#p')
    HUB_PORT=${HUB_PORT:-$(case "$HUB_ADDRESS" in https:*) echo 443 ;; *) echo 80 ;; esac)}
    FIRST=$(python3 -c 'import ipaddress,sys; print(next(ipaddress.ip_network(sys.argv[1]).hosts()))' "$JOBS_RANGE")
    ACCESS=$(az network watcher test-ip-flow --vm "$HUB_VM" --direction Inbound --protocol TCP --local "$HUB_IP:$HUB_PORT" --remote "$FIRST:50000" --query access -o tsv 2>/dev/null || echo Unknown)
    if [ "$ACCESS" != Allow ]; then
      NSG=$(az network nic show --ids "$HUB_NIC" --query networkSecurityGroup.id -o tsv 2>/dev/null)
      [ -n "$NSG" ] || NSG=$(az network vnet subnet show --ids "$HUB_SUBNET" --query networkSecurityGroup.id -o tsv 2>/dev/null)
      RULE="az network nsg rule create --nsg-name ${NSG##*/} --resource-group $(printf '%s' "$NSG" | cut -d/ -f5) --subscription $(printf '%s' "$NSG" | cut -d/ -f3) --name AllowBindersRuns --priority 300 --direction Inbound --access Allow --protocol Tcp --source-address-prefixes $RANGE --destination-address-prefixes $HUB_IP --destination-port-ranges $HUB_PORT"
      say "The hub's firewall may not let the jobs in ($ACCESS): it needs a rule letting $RANGE reach $HUB_IP on TCP $HUB_PORT"
      printf '\n%s\n' "$RULE"
      ANSWER=n
      if [ -n "$NSG" ] && { : < /dev/tty; } 2>/dev/null; then
        printf 'Add that rule now? [y/N] '
        read -r ANSWER < /dev/tty || ANSWER=n
      fi
      case "$ANSWER" in [yY]*) eval "$RULE -o none" && say 'Added the rule to the hub’s firewall' ;; *) say 'Left the hub’s firewall as it is: add the rule above, or the jobs won’t reach the hub' ;; esac
    fi
  fi
  if ! az containerapp env show --name "$JOBS_ENVIRONMENT" --resource-group "$RG" -o none 2>/dev/null; then
    say "Making the Container Apps environment for jobs${SUBNET_ID:+, in the network that reaches the hub} (a few minutes)"
    az containerapp env create --name "$JOBS_ENVIRONMENT" --resource-group "$RG" --location "$REGION" --enable-workload-profiles --logs-destination none \
      ${SUBNET_ID:+--infrastructure-subnet-resource-id "$SUBNET_ID" --internal-only true} -o none
  fi
  if ! az containerapp job show --name "$JOB" --resource-group "$RG" -o none 2>/dev/null; then
    say 'Making the job of binders-machine (each run an execution of it, nothing running between them)'
    az containerapp job create --name "$JOB" --resource-group "$RG" --environment "$JOBS_ENVIRONMENT" --trigger-type Manual \
      --replica-timeout 28800 --replica-retry-limit 0 --parallelism 1 --replica-completion-count 1 \
      --image "$IMAGE" --cpu 2 --memory 4Gi --workload-profile-name Consumption -o none
  fi
  JOB_ID=$(az containerapp job show --name "$JOB" --resource-group "$RG" --query id -o tsv)
  JOB_ROLE='Container Apps Jobs Operator'
  if [ -n "$HUB_PRINCIPAL" ]; then
    say "Letting the hub's own Azure identity start the job's executions"
    az role assignment create --assignee-object-id "$HUB_PRINCIPAL" --assignee-principal-type ServicePrincipal --role "$JOB_ROLE" --scope "$JOB_ID" -o none 2>/dev/null || true
    finish "$(json job "$JOB_ID" identity managed region "$REGION")"
  else
    say "Making a service principal for the hub, allowed to start the job's executions alone"
    read -r APP SECRET TENANT < <(az ad sp create-for-rbac --name "binders-hub-runs-$CODE" --role "$JOB_ROLE" --scopes "$JOB_ID" --query '[appId, password, tenant]' -o tsv)
    finish "$(json job "$JOB_ID" identity principal tenant "$TENANT" clientId "$APP" secret "$SECRET" region "$REGION")"
  fi
  exit 0
fi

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
