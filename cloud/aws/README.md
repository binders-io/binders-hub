# Cloud runs on AWS Lambda MicroVMs

Connect it in **Settings → Cloud runners → AWS**: choose a region and click **Open AWS CloudShell**, then paste the line
the hub put on your clipboard. The line runs the hub's setup script (`hub/src/cloud/scripts/aws.sh`) with the AWS CLI,
as you, in the account CloudShell is in:

1. puts a Dockerfile of binders-machine (in its session mode) in a bucket `binders-runs-<account>-<region>`;
2. makes the roles the image's build, its MicroVMs and their network connector use;
3. builds the MicroVM image (a few minutes); where its MicroVMs reach the hub, a network connector too: in the hub's
   own VPC when the hub runs on EC2 (or in `BINDERS_SUBNETS`), with a `binders-runs` security group the hub's may let
   in (the rule printed, and added only if you say so), else in the default VPC; the hub reaching them, by default,
   they keep Lambda's own way to the internet;
4. makes an IAM user `binders-hub-runs` that may only run, reach and end MicroVMs and pass their role, and its key;
5. tells the hub, which keeps the key sealed and starts each run's MicroVM through AWS's SDK, or, where CloudShell
   can't reach the hub, ends with a line to paste back on the page. The hub reaching them, it opens each run's relay
   (`cloud/README.md`) as a WebSocket through the MicroVM's proxy.

This setup and the backend are written from AWS's Lambda MicroVMs documentation and SDK and haven't yet been run
against a live account.
