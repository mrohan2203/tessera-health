# Deploying Tessera Health to AWS (us-west-2)

This runbook takes Tessera from this repository to a running service at `https://app.<your-domain>` and `https://api.<your-domain>`. Every step is a command you run (or approve). Nothing here runs by itself.

## Before you start: decisions and agreements

| | |
|---|---|
| **Business associate agreements** | Sign the AWS BAA (AWS Artifact, in the console) and BAAs with your identity provider and any messaging provider **before any real patient data** is loaded. Synthetic data needs none. |
| **HIPAA-eligible services only** | Everything this uses is on AWS's HIPAA-eligible list: ECS Fargate, ECR, RDS, S3, KMS, Secrets Manager, ALB, WAF, CloudFront, CloudWatch, CloudTrail, Route 53, ACM, AWS Backup and SNS. |
| **Domain** | A domain in Route 53 that you control, e.g. `bayview-health.org`. The app and API must share it (`app.` and `api.`), because the session cookie is SameSite=Strict. |
| **Messaging (optional)** | Pager, email and SMS stay queued until you turn on `messaging` (step 9). That needs the AWS BAA, SES production access and, for US SMS, a registered toll-free or 10DLC number. |
| **Identity provider** | An OpenID Connect app in Okta or Entra ID: a web app with authorization code and PKCE, redirect URI `https://api.<domain>/api/auth/oidc/callback`, `preferred_username` set to the Tessera username, and MFA required, so the token's `amr` includes `mfa`. |
| **Who runs this** | Someone with administrator rights in the AWS account, using short-lived credentials (AWS IAM Identity Center / SSO), not access keys. |

## What gets built

```
            Internet
               │ HTTPS (TLS 1.2/1.3)
   ┌───────────┴────────────┐
   │ CloudFront + headers   │──▶ S3 (web app, private, CloudFront-only)
   │ WAF ─▶ Load balancer   │
   └───────────┬────────────┘
     public subnets │ 8787
   ┌────────────────┴──────────────┐
   │ ECS Fargate: tessera-api ×2   │──▶ KMS (unwrap master key, sign audit checkpoints), Secrets Manager,
   │ private subnets, no public IP │    S3 Object Lock, CloudWatch, SES/SNS: all through VPC endpoints
   └────────────────┬──────────────┘──▶ NAT ─▶ identity provider (only egress to the internet)
                    │ 5432 (TLS forced)
   ┌────────────────┴──────────────┐
   │ RDS Postgres 15, Multi-AZ     │──▶ AWS Backup vault (locked), 35 days point-in-time recovery
   │ database subnets, no route out│
   └───────────────────────────────┘
```

## Staging first (synthetic patients only)

Run the whole runbook once with a staging stack before production. Staging is the same code and the same safeguards (KMS, TLS, write-once audit, WAF), with synthetic patients and no BAA needed.

| Setting | Staging |
|---|---|
| `terraform.tfvars` | `env = "staging"`, `app_subdomain = "staging-app"`, `api_subdomain = "staging-api"`, `nat_gateways = 1`, `db_instance_class = "db.t4g.small"`, `api_desired_count = 1` |
| `backend.hcl` | `key = "staging/terraform.tfstate"` (a separate state from production) |
| Identity provider | A separate Okta or Entra ID app (or a free developer tenant), with test users named like the synthetic staff: `elena.cardio`, `grace.rn`, `sofia.frontdesk`, `dana.admin`, `leo.admin`, … (`backend/seed/synthetic.json` lists them) |

After step 6, load the synthetic data with the admin task: `--overrides '{"containerOverrides":[{"name":"admin","command":["node","src/seed.ts"]}]}'`.

The safeguards against mixing the two up:
- The first migration marks the database as staging or production, permanently.
- The API refuses to start against a database marked differently from its settings.
- The seed refuses unless both the settings and the database say staging.
- Staging shows an orange "Staging · synthetic patients only" ribbon on every screen.

Expect roughly US$120–180 a month while it runs. `terraform destroy` removes it, except the write-once audit bucket, which Object Lock keeps by design.

## 1. One-time: the Terraform state bucket

```bash
export AWS_REGION=us-west-2
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
aws s3api create-bucket --bucket tessera-tfstate-$ACCOUNT --create-bucket-configuration LocationConstraint=us-west-2
aws s3api put-bucket-versioning --bucket tessera-tfstate-$ACCOUNT --versioning-configuration Status=Enabled
aws s3api put-bucket-encryption --bucket tessera-tfstate-$ACCOUNT --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"aws:kms"}}]}'
aws s3api put-public-access-block --bucket tessera-tfstate-$ACCOUNT --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
```

Create `infra/terraform/backend.hcl`:

```hcl
bucket       = "tessera-tfstate-<ACCOUNT>"
key          = "prod/terraform.tfstate"
region       = "us-west-2"
encrypt      = true
use_lockfile = true
```

The state holds generated secrets (database role passwords, keys), so keep the bucket restricted to administrators.

## 2. Settings

Copy `infra/terraform/terraform.tfvars.example` to `terraform.tfvars` and fill it in. It is git-ignored.

## 3. Build and push the API image

```bash
cd backend
TAG=$(git rev-parse --short HEAD)
docker build --platform linux/arm64 -t tessera-api:$TAG .
```

The first apply creates the ECR repository, so on a first deployment run step 4 with `-target=aws_ecr_repository.api` first, then:

```bash
REPO=$(terraform -chdir=../infra/terraform output -raw ecr_repository)
aws ecr get-login-password | docker login --username AWS --password-stdin ${REPO%/*}
docker tag tessera-api:$TAG $REPO:$TAG && docker push $REPO:$TAG
```

## 4. Create the infrastructure

```bash
cd infra/terraform
terraform init -backend-config=backend.hcl
terraform plan -var image_tag=$TAG -out tessera.plan    # read it
terraform apply tessera.plan
```

The API service will not become healthy until steps 5 and 6 are done: it refuses to start without the master key.

## 5. The two secrets Terraform never sees

**Master key.** KMS creates a 256-bit key and returns it only encrypted, so the plaintext never exists outside KMS and the running API:

```bash
KEY=$(terraform output -raw master_key_alias)
CIPHER=$(aws kms generate-data-key-without-plaintext --key-id $KEY --key-spec AES_256 \
  --encryption-context app=tessera,purpose=master-key --query CiphertextBlob --output text)
aws secretsmanager put-secret-value --secret-id $(terraform output -raw kek_secret) --secret-string "$CIPHER"
```

**Identity provider client secret**, from Okta or Entra ID:

```bash
aws secretsmanager put-secret-value --secret-id $(terraform output -raw oidc_secret) --secret-string '<client secret>'
```

## 6. Database: migrations and the first administrator

These run as one-off tasks. The admin task is the only one that receives the database admin password.

```bash
CLUSTER=$(terraform output -raw cluster); TASK=$(terraform output -raw admin_task)
NET="awsvpcConfiguration={subnets=[$(terraform output -raw private_subnets)],securityGroups=[$(terraform output -raw api_security_group)],assignPublicIp=DISABLED}"
aws ecs run-task --cluster $CLUSTER --task-definition $TASK --launch-type FARGATE --network-configuration "$NET"
aws ecs run-task --cluster $CLUSTER --task-definition $TASK --launch-type FARGATE --network-configuration "$NET" \
  --overrides '{"containerOverrides":[{"name":"admin","command":["node","src/create-user.ts","--username","<idp username>","--name","<Full Name>","--role","admin"]}]}'
```

The first command runs the migrations. Follow progress in CloudWatch Logs, group `/tessera-prod/api`, stream prefix `api`. The seed command refuses to run in production: no synthetic patients reach this database.

Then restart the API so it picks up the master key:

```bash
aws ecs update-service --cluster $CLUSTER --service api --force-new-deployment
```

## 7. Publish the web app

```bash
cd ../..
sh infra/build-web.sh https://api.<domain>          # writes dist/web with config.js pointing at the API
aws s3 sync dist/web s3://$(terraform -chdir=infra/terraform output -raw app_bucket) --delete
aws cloudfront create-invalidation --distribution-id $(terraform -chdir=infra/terraform output -raw app_distribution) --paths '/*'
```

## 8. Check it

- `https://api.<domain>/api/health` returns `{"ok":true}`. The load balancer itself checks `/api/ready` (database, keys and audit) on every task.
- `https://app.<domain>` shows "Sign in with your organisation". Sign in as the administrator from step 6.
- In the app, open **Audit log → Verify chain**: the chain is intact and checkpoints match. The first checkpoint is written within five minutes.
- In CloudTrail, find the `Decrypt` event on the master key from the task role, once per task start, and a `Sign` event on the audit key every five minutes.
- An auditor can check the checkpoints without signing rights: `npm run audit:verify` needs only `kms:GetPublicKey` on `$(terraform output -raw audit_signing_key)`.
- Confirm the alarm-email subscription SNS sent you.

## 9. Turn on messaging (when the BAA covers it)

1. In the SES console (us-west-2), request production access, so mail is not limited to verified addresses.
2. For US SMS, register an origination identity in AWS End User Messaging (toll-free number or 10DLC campaign), then raise the SNS SMS spending limit if the $100 a month cap in `messaging.tf` is too low.
3. Set `messaging = true` in `terraform.tfvars` and apply. This creates the `notify.<domain>` sending identity with DKIM, SPF and DMARC records, the configuration set, the SES and SNS endpoints and the task permissions. It also switches the API to `OUTBOX_TRANSPORT=aws`.
4. Give staff contact details. Administrators edit email and mobile under Users & roles, or use `create-user --email --sms`.
5. Check: Audit log shows `message-send` rows. Queued messages from before step 3 go out within a minute.
6. Replies: in AWS End User Messaging, open the origination number, turn on two-way SMS, and choose the SNS topic `$(terraform output -raw sms_inbound_topic)`. A patient who answers an appointment reminder with C then shows as "Confirmed by text" at the front desk. Every reply is audited without the phone number.

## 10. The iPhone app (live build)

```bash
cd ios
xcodebuild -project TesseraHealth.xcodeproj -scheme TesseraHealth -configuration Release TESSERA_LIVE_URL=https://app.<domain> archive -archivePath build/Tessera.xcarchive
```

The live build opens `https://app.<domain>` with nothing stored on the phone. Distribute it through Apple Business Manager (custom app) or TestFlight for the pilot; App Store review needs a demo account on a test environment.

## 11. Connecting outside apps (SMART on FHIR)

Apps find the endpoints at `https://api.<domain>/fhir/r4/.well-known/smart-configuration`. To add an app:
1. An administrator registers it in Hospital configuration → Data exchange → **Register an app…**, with its name, who uses it, what it may read, its exact return addresses, and whether it may stay connected (refresh tokens, up to 30 days).
2. Complete the security review.
3. A second administrator approves it. Changing an approved app's scopes or addresses sends it back to review.

Patients and clinicians then connect it from the app's own sign-in button, see a consent screen, and can disconnect it under Connected apps. Population exports use `GET /fhir/r4/Patient/$export` with an approved app's token, and `_since` for changes after a moment. They cover only what that user may see, and the files are deleted after 24 hours.

## Optional: the audit signing key in a separate account

By default the key that signs audit checkpoints is in the same account as everything else, so an administrator of that account could rewrite its policy. For stronger separation, put it in a security account (for example one in your AWS Organization that only security staff can reach):

1. With credentials for the security account: `cd infra/security-account && terraform init -backend-config=backend.hcl && terraform apply -var workload_account_id=<this account> -var env=staging`.
2. In `infra/terraform/terraform.tfvars`, set `audit_signing_key_arn` to the output, and apply the main stack.

After the switch, this account's key stays, without permission to sign, so checkpoints it signed still verify. The verifier trusts it only for checkpoints written before the new key's first, and trusts no key it was not configured with.

## Day 2

| Task | How |
|---|---|
| **Deploy a new version** | Build and push with a new tag, then `terraform apply -var image_tag=<tag>`. ECS rolls tasks over one by one and rolls back by itself if they fail health checks. |
| **New migrations** | Re-run the admin task from step 6 (its default command is `migrate`). |
| **Add staff** | Administrators add accounts in the app. A role change needs a second administrator. |
| **Restore drill** (quarterly) | Restore the latest AWS Backup snapshot to a new instance and run `npm run drill`-style checks against it (chain verifies, counts match, a record decrypts). Record the time it took. |
| **Suspected key compromise** | Make a new master key ciphertext (step 5), then run `rotate-kek` as an admin task with both old and new keys. |
| **Penetration test** | Before go-live, commission an independent test. `backend/test/probe.test.ts` is a regression check, not a substitute. |

## What this does not do yet

- **App Store distribution of the iPhone app:** the live build is ready (step 10); publishing it needs your Apple developer account.
- **SMS replies beyond C, R and X:** anything else is recorded as not understood; STOP and HELP are handled by AWS.
- **`_since` exports do not report deletions** (Bulk Data allows this).
- **Infrastructure cost:** two NAT gateways, a Multi-AZ RDS instance and two Fargate tasks come to roughly **US$300–400 a month** before traffic. Use `nat_gateways = 1` and a smaller database class to cut that for a pilot.
