#!/usr/bin/env bash
# Binders: cloud runs on AWS Lambda MicroVMs, set up from AWS CloudShell in one paste.
#
# The hub hands this out with its address, a one-time code, the region and the machine image filled in (Settings →
# Cloud runs → AWS), as the line itself. In the account CloudShell is signed in to, it makes: a bucket with the Dockerfile of the MicroVM
# image (binders-machine, in its session mode), the roles the image's build and its MicroVMs use, the image, a way out
# to the internet for the MicroVMs where they reach the hub (a network connector in the default VPC; the hub reaching
# them, they keep Lambda's own), and an IAM user for the hub, allowed to run, reach and end those MicroVMs and nothing
# else; then it tells the hub, which connects, or ends with a line to paste back in it. Safe to run again.
#
# Written from AWS's Lambda MicroVMs launch documentation; not yet run against a live account.
set -euo pipefail

HUB='__HUB__'
CODE='__CODE__'
REGION='__REGION__'
IMAGE='__IMAGE__'
REACH='__REACH__'
SEAL='__SEAL__'
# Where the hub is, when its MicroVMs reach it (REACH=machine): its address, and, on EC2, its VPC, subnet and groups.
HUB_ADDRESS='__HUB_ADDRESS__'
HUB_VPC='__HUB_VPC__'
HUB_SUBNET='__HUB_SUBNET__'
HUB_GROUPS='__HUB_GROUPS__'
export AWS_DEFAULT_REGION="$REGION" AWS_PAGER=''

# __COMMON__
field() { python3 -c 'import json,sys; d=json.load(sys.stdin); [print(d[k]) for k in sys.argv[1:] if k in d][:1]' "$@"; }
trap 'fail "It stopped at line $LINENO of the setup. Run the line again to carry on from there."' ERR

command -v aws >/dev/null || fail 'This is for AWS CloudShell, where the AWS CLI is signed in already.'
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
say "Setting up cloud runs in account $ACCOUNT, $REGION"

BUCKET="binders-runs-$ACCOUNT-$REGION"
say "Putting the image's Dockerfile in s3://$BUCKET"
aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null || aws s3 mb "s3://$BUCKET" >/dev/null
WORK=$(mktemp -d)
printf 'FROM %s\nENV BINDERS_SESSION_PORT=8080\nEXPOSE 8080\n' "$IMAGE" > "$WORK/Dockerfile"
(cd "$WORK" && python3 -m zipfile -c binders-machine.zip Dockerfile)
aws s3 cp "$WORK/binders-machine.zip" "s3://$BUCKET/binders-machine.zip" >/dev/null

TRUST='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
role() {
  aws iam get-role --role-name "$1" --query Role.Arn --output text 2>/dev/null || aws iam create-role --role-name "$1" --assume-role-policy-document "$TRUST" --query Role.Arn --output text
}
say 'Making the roles for the image and its MicroVMs'
BUILD_ROLE=$(role binders-microvm-build)
aws iam put-role-policy --role-name binders-microvm-build --policy-name read-image --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"s3:GetObject\"],\"Resource\":\"arn:aws:s3:::$BUCKET/*\"}]}"
RUN_ROLE=$(role binders-microvm-run)
CONNECTOR_ROLE=$(role binders-microvm-network)
aws iam attach-role-policy --role-name binders-microvm-network --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole
sleep 10

say 'Building the MicroVM image of binders-machine (a few minutes)'
MICROVM_IMAGE=$(aws lambda-microvms list-microvm-images --output json 2>/dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); print(next((i.get("imageArn") or i.get("arn") or "" for i in d.get("images", d.get("microvmImages", [])) if i.get("name") == "binders-machine"), ""))' || true)
if [ -z "$MICROVM_IMAGE" ]; then
  MICROVM_IMAGE=$(aws lambda-microvms create-microvm-image --name binders-machine --code-artifact "uri=s3://$BUCKET/binders-machine.zip" \
    --base-image-arn "arn:aws:lambda:$REGION:aws:microvm-image:al2023-1" --build-role-arn "$BUILD_ROLE" \
    --resources '[{"minimumMemoryInMiB":4096}]' --output json | field imageArn arn imageIdentifier)
fi
for _ in $(seq 1 90); do
  STATE=$(aws lambda-microvms get-microvm-image --image-identifier "$MICROVM_IMAGE" --query state --output text)
  [ "$STATE" = CREATED ] && break
  [ "$STATE" = FAILED ] && fail 'AWS couldn’t build the MicroVM image: see Lambda → MicroVM images in the console.'
  sleep 10
done
[ "$STATE" = CREATED ] || fail 'The MicroVM image took too long to build: run the line again later to carry on.'

CONNECTOR=''
connector() {
  local subnets
  subnets=$(printf '"%s",' $1)
  aws lambda-core create-network-connector --name binders-runs --operator-role "$CONNECTOR_ROLE" \
    --configuration "{\"VpcEgressConfiguration\":{\"SubnetIds\":[${subnets%,}],\"SecurityGroupIds\":[\"$2\"],\"NetworkProtocol\":\"IPv4\",\"AssociatedComputeResourceTypes\":[\"MicroVm\"]}}" \
    --output json 2>/dev/null | field networkConnectorArn arn || true
}
if [ "$REACH" != hub ] && { [ -n "$HUB_VPC" ] || [ -n "${BINDERS_SUBNETS:-}" ]; }; then
  # Its MicroVMs reach the hub's private address: from the hub's own VPC (or subnets given), out through its NAT.
  VPC=${HUB_VPC:-$(aws ec2 describe-subnets --subnet-ids $(printf '%s' "$BINDERS_SUBNETS" | tr ',' ' ') --query 'Subnets[0].VpcId' --output text)}
  SUBNETS=$(printf '%s' "${BINDERS_SUBNETS:-$HUB_SUBNET}" | tr ',' ' ')
  say "Putting its MicroVMs in $VPC, beside the hub, with a security group of their own"
  GROUP=$(aws ec2 describe-security-groups --filters "Name=vpc-id,Values=$VPC" Name=group-name,Values=binders-runs --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null || true)
  if [ -z "$GROUP" ] || [ "$GROUP" = None ]; then
    GROUP=$(aws ec2 create-security-group --group-name binders-runs --description 'Binders cloud runs: MicroVMs that reach the hub' --vpc-id "$VPC" --query GroupId --output text)
  fi
  CONNECTOR=$(connector "$SUBNETS" "$GROUP")
  HUB_GROUP=${HUB_GROUPS%% *}
  if [ -n "$HUB_GROUP" ]; then
    HUB_PORT=$(printf '%s' "$HUB_ADDRESS" | sed -nE 's#^https?://[^/]*:([0-9]+).*#\1#p')
    HUB_PORT=${HUB_PORT:-$(case "$HUB_ADDRESS" in https:*) echo 443 ;; *) echo 80 ;; esac)}
    RULE="aws ec2 authorize-security-group-ingress --group-id $HUB_GROUP --protocol tcp --port $HUB_PORT --source-group $GROUP"
    say "The hub's security group needs to let its MicroVMs in, on TCP $HUB_PORT"
    printf '\n%s\n' "$RULE"
    ANSWER=n
    if { : < /dev/tty; } 2>/dev/null; then
      printf 'Add that rule now? [y/N] '
      read -r ANSWER < /dev/tty || ANSWER=n
    fi
    case "$ANSWER" in [yY]*) eval "$RULE" >/dev/null 2>&1 && say 'Added the rule to the hub’s security group' || say 'The rule is there already, or AWS refused it: see above' ;; *) say 'Left the hub’s security group as it is: add the rule above, or the MicroVMs won’t reach the hub' ;; esac
  fi
elif [ "$REACH" != hub ]; then
  say 'Giving its MicroVMs a way out to the internet (a network connector in the default VPC)'
  VPC=$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)
  [ "$VPC" != None ] || fail 'This region has no default VPC for the MicroVMs’ network connector.'
  SUBNETS=$(aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC" --query 'Subnets[].SubnetId' --output text)
  GROUP=$(aws ec2 describe-security-groups --filters "Name=vpc-id,Values=$VPC" Name=group-name,Values=default --query 'SecurityGroups[0].GroupId' --output text)
  CONNECTOR=$(connector "$SUBNETS" "$GROUP")
fi

say 'Making an IAM user for the hub, allowed to run, reach and end these MicroVMs alone'
USER_NAME=binders-hub-runs
aws iam get-user --user-name "$USER_NAME" >/dev/null 2>&1 || aws iam create-user --user-name "$USER_NAME" >/dev/null
aws iam put-user-policy --user-name "$USER_NAME" --policy-name binders-runs --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"lambda:RunMicrovm\",\"lambda:TerminateMicrovm\",\"lambda:CreateMicrovmAuthToken\",\"lambda:GetMicrovm\",\"lambda:GetMicrovmImage\"],\"Resource\":\"*\"},{\"Effect\":\"Allow\",\"Action\":\"iam:PassRole\",\"Resource\":\"$RUN_ROLE\"}]}"
read -r KEY SECRET < <(aws iam create-access-key --user-name "$USER_NAME" --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text)

finish "$(json region "$REGION" image "$MICROVM_IMAGE" role "$RUN_ROLE" connector "${CONNECTOR:-}" accessKeyId "$KEY" secretAccessKey "$SECRET")"
