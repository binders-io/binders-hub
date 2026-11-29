# Cloud runs on AWS Lambda MicroVMs

Each run is a Firecracker MicroVM of its own, started from a MicroVM image of binders-machine, reached at its own HTTPS
endpoint with a short-lived proxy token, and terminated when the run ends. A MicroVM lasts up to eight hours.

This backend is written from AWS's launch material and third-party write-ups and hasn't yet been run against a live
account: check each step against the Lambda MicroVMs developer guide, and tell us what differs.

## Make the image

MicroVM images are built from a Dockerfile and code in S3. Put this Dockerfile in a folder and upload it as a zip:

```Dockerfile
FROM ghcr.io/binders-io/binders-machine:latest
ENV BINDERS_SESSION_PORT=8080
EXPOSE 8080
```

```sh
aws lambda-microvms create-microvm-image --name binders-machine \
  --code-artifact uri=s3://<bucket>/binders-machine.zip \
  --base-image-arn arn:aws:lambda:<region>:aws:microvm-image:al2023-1 \
  --build-role-arn arn:aws:iam::<account>:role/<build-role> \
  --resources '[{"minimumMemoryInMiB":4096}]'
aws lambda-microvms get-microvm-image --image-identifier <image-arn>   # until its state is CREATED
```

MicroVMs run on Graviton (arm64); binders-machine is built for arm64 too. Give them a way out to the internet (an
egress network connector, `create-network-connector`) so they reach the hub and GitHub.

## Let the hub in

The hub runs the AWS CLI (2.35.10 or newer) on its own machine, with that machine's credentials, which need
`lambda:RunMicrovm`, `lambda:CreateMicrovmAuthToken` and `lambda:TerminateMicrovm`, and `iam:PassRole` on the
MicroVMs' execution role. Then, on the hub:

```sh
BINDERS_CLOUD_AWS_REGION=<region>
BINDERS_CLOUD_AWS_IMAGE=<image-arn>            # BINDERS_CLOUD_AWS_IMAGE_VERSION=1.0 by default
BINDERS_CLOUD_AWS_ROLE=arn:aws:iam::<account>:role/<execution-role>
BINDERS_CLOUD_AWS_CONNECTOR=<network-connector-arn>
BINDERS_CLOUD_AWS_PORT=8080                    # the port its session server listens on
```
