#!/usr/bin/env bash
# Binders: cloud runs taken out of AWS, from AWS CloudShell in one paste (aws.sh made them).
#
# The hub hands this out when an admin removes an AWS cloud with its cleanup (Settings → Cloud runners → Remove), with
# what it knows of that cloud filled in. It deletes what the setup made in that region, and nothing else: any MicroVM of
# binders-machine still running, the network connector binders-runs, the MicroVM image binders-machine, the security
# group binders-runs and the rule that lets it reach the hub, and the bucket binders-runs-<account>-<region>. The roles
# and the hub's IAM user are the account's, shared by every region set up in it: they go too unless the hub has another
# AWS cloud in the same account (KEEP_IAM). Then it tells the hub, which forgets the cloud, or ends with a line to paste
# back. Safe to run again.
set -euo pipefail

HUB='__HUB__'
CODE='__CODE__'
SEAL='__SEAL__'
REGION='__REGION__'
ACCOUNT_WANTED='__ACCOUNT__'
# 1: another AWS cloud on the hub is in the same account, and still needs the roles and the IAM user.
KEEP_IAM='__KEEP_IAM__'
export AWS_DEFAULT_REGION="$REGION" AWS_PAGER=''

# __COMMON__
trap 'fail "It stopped at line $LINENO. Run the line again to carry on from there."' ERR
gone() { "$@" >/dev/null 2>&1 || true; }

command -v aws >/dev/null || fail 'This is for AWS CloudShell, where the AWS CLI is signed in already.'
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
[ -z "$ACCOUNT_WANTED" ] || [ "$ACCOUNT" = "$ACCOUNT_WANTED" ] || fail "This shell is signed in to account $ACCOUNT, and the cloud is in $ACCOUNT_WANTED: sign in to that one, then run the line again."
say "Taking cloud runs out of account $ACCOUNT, $REGION"

IMAGE=$(aws lambda-microvms list-microvm-images --output json 2>/dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); print(next((i.get("imageArn") or "" for i in d.get("items", []) if i.get("name") == "binders-machine"), ""))' || true)
if [ -n "$IMAGE" ]; then
  # Any MicroVM of the image still on (a run the hub lost track of): ended first, or the image can't go.
  RUNNING=$(aws lambda-microvms list-microvms --output json 2>/dev/null | python3 -c 'import json,sys
d=json.load(sys.stdin)
for m in d.get("items", []):
    if m.get("imageArn") == sys.argv[1] and m.get("state") != "TERMINATED":
        print(m.get("microvmId") or "")' "$IMAGE" || true)
  for VM in $RUNNING; do
    [ -n "$VM" ] || continue
    say "Ending the MicroVM $VM"
    gone aws lambda-microvms terminate-microvm --microvm-identifier "$VM"
  done
fi

# The network connector, by its name: deleted in the background, its network interfaces with it, so the security group
# below can only go once it's gone.
connector() { aws lambda-core list-network-connectors --output json 2>/dev/null | python3 -c 'import json,sys
d=json.load(sys.stdin)
items=next((v for k, v in d.items() if k.lower() in ("networkconnectors", "items") and isinstance(v, list)), [])
print(next((c.get("state") or c.get("State") or "ACTIVE" for c in items if (c.get("name") or c.get("Name")) == "binders-runs"), ""))' || true; }
if [ -n "$(connector)" ]; then
  say 'Deleting the network connector binders-runs (its network interfaces go with it: a few minutes)'
  aws lambda-core delete-network-connector --identifier binders-runs >/dev/null || say "AWS didn't take the network connector's deletion: see Lambda → Network connectors."
  for _ in $(seq 1 60); do
    STATE=$(connector)
    [ -z "$STATE" ] && break
    [ "$STATE" = DELETE_FAILED ] && { say "AWS couldn't delete the network connector: see Lambda → Network connectors, then run the line again."; break; }
    sleep 10
  done
fi

if [ -n "$IMAGE" ]; then
  say 'Deleting the MicroVM image binders-machine'
  aws lambda-microvms delete-microvm-image --image-identifier "$IMAGE" >/dev/null || say "The MicroVM image couldn't be deleted yet: run the line again in a few minutes."
fi

# The security group its MicroVMs had beside the hub, and the rule in the hub's own group that lets it in.
for GROUP in $(aws ec2 describe-security-groups --filters Name=group-name,Values=binders-runs --query 'SecurityGroups[].GroupId' --output text 2>/dev/null || true); do
  # The groups with a rule letting it in (the hub's, given one by the setup), and those rules.
  for INTO in $(aws ec2 describe-security-groups --filters "Name=ip-permission.group-id,Values=$GROUP" --query 'SecurityGroups[].GroupId' --output text 2>/dev/null || true); do
    for RULE in $(aws ec2 describe-security-group-rules --filters "Name=group-id,Values=$INTO" --query "SecurityGroupRules[?ReferencedGroupInfo.GroupId=='$GROUP' && !IsEgress].SecurityGroupRuleId" --output text 2>/dev/null || true); do
      say "Taking the rule that let binders-runs in out of $INTO"
      gone aws ec2 revoke-security-group-ingress --group-id "$INTO" --security-group-rule-ids "$RULE"
    done
  done
  say "Deleting the security group binders-runs ($GROUP)"
  aws ec2 delete-security-group --group-id "$GROUP" >/dev/null || say "The security group $GROUP couldn't be deleted yet (its network connector may still be going): run the line again in a few minutes."
done

BUCKET="binders-runs-$ACCOUNT-$REGION"
if aws s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1; then
  say "Deleting the bucket $BUCKET"
  aws s3 rb "s3://$BUCKET" --force >/dev/null
fi

if [ "$KEEP_IAM" = 1 ]; then
  say 'Keeping the roles and the hub’s IAM user: another AWS cloud on the hub is in this account'
else
  USER_NAME=binders-hub-runs
  if aws iam get-user --user-name "$USER_NAME" >/dev/null 2>&1; then
    say "Deleting the hub's IAM user $USER_NAME and its keys"
    for KEY in $(aws iam list-access-keys --user-name "$USER_NAME" --query 'AccessKeyMetadata[].AccessKeyId' --output text); do gone aws iam delete-access-key --user-name "$USER_NAME" --access-key-id "$KEY"; done
    for POLICY in $(aws iam list-user-policies --user-name "$USER_NAME" --query 'PolicyNames[]' --output text); do gone aws iam delete-user-policy --user-name "$USER_NAME" --policy-name "$POLICY"; done
    aws iam delete-user --user-name "$USER_NAME" >/dev/null
  fi
  for ROLE in binders-microvm-build binders-microvm-run binders-microvm-network; do
    aws iam get-role --role-name "$ROLE" >/dev/null 2>&1 || continue
    say "Deleting the role $ROLE"
    for POLICY in $(aws iam list-role-policies --role-name "$ROLE" --query 'PolicyNames[]' --output text); do gone aws iam delete-role-policy --role-name "$ROLE" --policy-name "$POLICY"; done
    for ARN in $(aws iam list-attached-role-policies --role-name "$ROLE" --query 'AttachedPolicies[].PolicyArn' --output text); do gone aws iam detach-role-policy --role-name "$ROLE" --policy-arn "$ARN"; done
    aws iam delete-role --role-name "$ROLE" >/dev/null || say "The role $ROLE couldn't be deleted yet: run the line again in a few minutes."
  done
fi

finish '{"removed":"aws"}'
