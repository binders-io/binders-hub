# Cloud runs on AWS Lambda MicroVMs

Connect it in **Settings → Cloud runs → AWS**: choose a region and click **Open AWS CloudShell**, then paste the line
the hub put on your clipboard. The line runs the hub's setup script (`hub/src/cloud/scripts/aws.sh`) with the AWS CLI,
as you, in the account CloudShell is in:

1. puts a Dockerfile of binders-machine (in its session mode) in a bucket `binders-runs-<account>-<region>`;
2. makes the roles the image's build, its MicroVMs and their network connector use;
3. builds the MicroVM image (a few minutes) and a network connector in the default VPC, for the MicroVMs to reach the
   hub and GitHub;
4. makes an IAM user `binders-hub-runs` that may only run, reach and end MicroVMs and pass their role, and its key;
5. tells the hub, which keeps the key sealed and starts each run's MicroVM through AWS's SDK.

This setup and the backend are written from AWS's Lambda MicroVMs documentation and SDK and haven't yet been run
against a live account.
