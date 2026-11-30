#!/usr/bin/env bash
# Binders: cloud runs taken out of Azure, from Azure Cloud Shell in one paste (azure.sh made them).
#
# The hub hands this out when an admin removes an Azure cloud with its cleanup (Settings → Cloud runners → Remove), with
# what it knows of that cloud filled in. It deletes what the setup made, and nothing else: the peering it made on the
# hub's network and the firewall rule it may have added there (both named by it), the resource group binders-runs
# (the containers, or the job, its environment and its network, and the roles given on them), and the service principal
# it made for the hub, if it made one. While another Azure cloud on the hub is in the same group (every one in a
# subscription is), the group and what they share stay (KEEP_GROUP), and the hub's firewall rule stays while another
# job needs it (KEEP_RULE). It leaves the subscription's registered providers, which other things use. Then it tells
# the hub, which forgets the cloud, or ends with a line to paste back. Safe to run again.
set -euo pipefail

HUB='__HUB__'
CODE='__CODE__'
SEAL='__SEAL__'
SUBSCRIPTION='__SUBSCRIPTION__'
RG='__GROUP__'
# 1: another Azure cloud on the hub is in this group too, and still needs it.
KEEP_GROUP='__KEEP_GROUP__'
# 1: another Azure cloud on the hub has a job whose machines the hub's firewall rule lets in.
KEEP_RULE='__KEEP_RULE__'
# The service principal the setup made for the hub, when the hub had no Azure identity of its own.
CLIENT_ID='__CLIENT_ID__'
# The hub's VM, when the hub's own network was peered with the cloud's (its machines reaching the hub).
HUB_VM='__HUB_VM__'

# __COMMON__
trap 'fail "It stopped at line $LINENO. Run the line again to carry on from there."' ERR

command -v az >/dev/null || fail 'This is for Azure Cloud Shell (shell.azure.com), where az is signed in already.'
NAMED=$(az account list --query "[?id=='$SUBSCRIPTION' && state=='Enabled'].id | [0]" -o tsv)
[ -n "$NAMED" ] || fail "This shell isn't signed in to the subscription the cloud is in ($SUBSCRIPTION): sign in to it, then run the line again."
az account set --subscription "$NAMED"
say "Taking cloud runs out of $(az account show --query name -o tsv)"

if [ -n "$HUB_VM" ] && az vm show --ids "$HUB_VM" -o none 2>/dev/null; then
  HUB_NIC=$(az vm show --ids "$HUB_VM" --query 'networkProfile.networkInterfaces[0].id' -o tsv)
  HUB_SUBNET=$(az network nic show --ids "$HUB_NIC" --query 'ipConfigurations[0].subnet.id' -o tsv)
  HUB_VNET=${HUB_SUBNET%/subnets/*}
  HUB_SUB=$(printf '%s' "$HUB_VNET" | cut -d/ -f3)
  HUB_VNET_RG=$(printf '%s' "$HUB_VNET" | cut -d/ -f5)
  # The peerings the setup made on the hub's network: named binders-runs-…, reaching this subscription's binders-runs.
  PEERINGS=$(az network vnet peering list --vnet-name "${HUB_VNET##*/}" --resource-group "$HUB_VNET_RG" --subscription "$HUB_SUB" \
    --query "[?starts_with(name, 'binders-runs-') && contains(to_lower(remoteVirtualNetwork.id), to_lower('/subscriptions/$NAMED/resourceGroups/$RG/'))].name" -o tsv 2>/dev/null || true)
  for PEERING in $PEERINGS; do
    say "Taking the peering $PEERING off the hub's network"
    az network vnet peering delete --name "$PEERING" --vnet-name "${HUB_VNET##*/}" --resource-group "$HUB_VNET_RG" --subscription "$HUB_SUB" -o none \
      || say "The peering $PEERING couldn't be taken off from here: ask whoever runs the hub's network to delete it."
  done
  # The rule the setup may have added to the hub's firewall, by its name.
  NSG=$(az network nic show --ids "$HUB_NIC" --query networkSecurityGroup.id -o tsv 2>/dev/null || true)
  [ -n "$NSG" ] || NSG=$(az network vnet subnet show --ids "$HUB_SUBNET" --query networkSecurityGroup.id -o tsv 2>/dev/null || true)
  if [ "$KEEP_RULE" = 1 ]; then
    say "Keeping the rule AllowBindersRuns in the hub's firewall: another cloud's job needs it"
  elif [ -n "$NSG" ] && az network nsg rule show --nsg-name "${NSG##*/}" --resource-group "$(printf '%s' "$NSG" | cut -d/ -f5)" --subscription "$(printf '%s' "$NSG" | cut -d/ -f3)" --name AllowBindersRuns -o none 2>/dev/null; then
    say "Taking the rule AllowBindersRuns out of the hub's firewall"
    az network nsg rule delete --nsg-name "${NSG##*/}" --resource-group "$(printf '%s' "$NSG" | cut -d/ -f5)" --subscription "$(printf '%s' "$NSG" | cut -d/ -f3)" --name AllowBindersRuns -o none \
      || say "The rule couldn't be taken out from here: ask whoever runs the hub's firewall to delete AllowBindersRuns."
  fi
fi

if [ "$KEEP_GROUP" = 1 ]; then
  say "Keeping the resource group $RG: another Azure cloud on the hub is in it"
elif [ "$(az group exists --name "$RG")" = true ]; then
  say "Deleting the resource group $RG and everything in it (a few minutes)"
  az group delete --name "$RG" --yes -o none
else
  say "The resource group $RG is gone already"
fi

if [ -n "$CLIENT_ID" ]; then
  if az ad app show --id "$CLIENT_ID" -o none 2>/dev/null; then
    say 'Deleting the service principal the setup made for the hub'
    az ad app delete --id "$CLIENT_ID" -o none || say "The hub's service principal ($CLIENT_ID) couldn't be deleted from here: delete it in Entra ID."
  fi
fi

finish '{"removed":"azure"}'
