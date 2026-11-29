# Linger infrastructure

Terraform manages the Pages projects, custom domains, DNS records, and the D1 and KV resources. Terraform seeds the Pages settings when creating a project. For existing projects, Wrangler manages compatibility settings and runtime bindings through `wrangler.toml` and `wrangler.staging.toml`. The Pages dashboard manages Web Analytics, and Pages secrets are set through the dashboard or `wrangler pages secret put`.

Review a plan before changing either Pages project. If a binding changes, update the matching Wrangler configuration and deploy it to the intended environment.

## Initialize and plan

Use Terraform 1.11 or newer. CI validates with Terraform 1.16.1 and the checked-in provider lock file.

Copy `infra/backend.s3.tfbackend.example` to `infra/backend.s3.tfbackend` and fill in the state bucket name and its AWS account ID. Git ignores this local file. Authenticate to that account using your AWS profile. Create `infra/terraform.tfvars` from `infra/terraform.tfvars.example` and fill in the Cloudflare account, zone, and API token. Run these commands from the repository root. If your checkout still holds the local state, follow [Migrate existing local state](#migrate-existing-local-state) before running a plan.

```sh
terraform -chdir=infra init -backend-config=backend.s3.tfbackend -lockfile=readonly
terraform -chdir=infra plan -lock-timeout=60s
```

If a checkout was initialized with the bucket and account in `main.tf`, add `-reconfigure` to the `init` command to use the local file with the same bucket. The S3 backend stores the default workspace state in `us-east-1` at `linger/infra/terraform.tfstate`. Terraform appends `.tflock` to that key for state locking. Keep saved plans out of Git because they include backend settings.

For routine Terraform runs, grant `s3:ListBucket` on the bucket, `s3:GetObject` and `s3:PutObject` on the state key, and `s3:GetObject`, `s3:PutObject`, and `s3:DeleteObject` on the lock key. For recovery, also allow `s3:GetBucketVersioning` and `s3:ListBucketVersions` on the bucket and `s3:GetObjectVersion` on the state key. [S3 backend permissions](https://developer.hashicorp.com/terraform/language/backend/s3#permissions-required)

## Migrate existing local state

Pause Terraform runs and perform this once from the checkout containing the current `infra/terraform.tfstate`. Confirm the destination key is empty before copying the state. If the state has already been migrated, use the regular initialization steps to connect other checkouts to S3.

```sh
state_backup_dir=$(mktemp -d) && cp infra/terraform.tfstate "$state_backup_dir/terraform.tfstate"
```

Keep the backup directory private because state can contain secrets. Once the backup succeeds, initialize with `-migrate-state` and confirm the copy when prompted. [Terraform backend migration](https://developer.hashicorp.com/terraform/language/backend#change-configuration)

```sh
terraform -chdir=infra init -migrate-state -backend-config=backend.s3.tfbackend -lockfile=readonly
terraform -chdir=infra state list
terraform -chdir=infra plan -lock-timeout=60s
```

Verify that the remote state lists the existing resources and that the plan does not propose recreating them before resuming Terraform runs.

## Restore an earlier state version

Pause Terraform runs that can use this backend and discard saved plans. Verify bucket versioning is enabled and the lock key is absent before restoring state. Use the bucket and account from `infra/backend.s3.tfbackend` in these commands. Run them in Bash with the recovery AWS profile active.

```bash
state_bucket='YOUR_TERRAFORM_STATE_BUCKET'
state_key='linger/infra/terraform.tfstate'
state_region='us-east-1'
state_account='YOUR_AWS_ACCOUNT_ID'

s3_state() {
  aws s3api "$@" --bucket "$state_bucket" --region "$state_region" \
    --expected-bucket-owner "$state_account" --no-cli-pager
}

s3_state get-bucket-versioning --query Status --output text
s3_state list-objects-v2 --prefix "$state_key.tflock" \
  --query "Contents[?Key=='${state_key}.tflock'].Key" --output json
s3_state list-object-versions --prefix "$state_key" --output json \
  --query "{Versions: Versions[?Key=='${state_key}'].{ID:VersionId,Modified:LastModified,Current:IsLatest}, DeleteMarkers: DeleteMarkers[?Key=='${state_key}'].{ID:VersionId,Modified:LastModified,Current:IsLatest}}"
```

Choose the last known-good state version from `Versions` and note the current version ID for rollback. Copy the chosen version over the state key to create a new current version while keeping the other versions. The ETag condition stops the copy if the current state content changes before the write. [Restore a previous S3 object version](https://docs.aws.amazon.com/AmazonS3/latest/userguide/RestoringPreviousVersions.html) · [S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)

```bash
previous_version='REPLACE_WITH_A_STATE_VERSION_ID'
encoded_version=$(python3 -c 'import sys; from urllib.parse import quote; print(quote(sys.argv[1], safe=""))' "$previous_version")
current_etag=$(s3_state head-object --key "$state_key" --query ETag --output text) &&
  s3_state copy-object --key "$state_key" \
    --copy-source "$state_bucket/$state_key?versionId=$encoded_version" \
    --expected-source-bucket-owner "$state_account" \
    --if-match "$current_etag" --server-side-encryption AES256 \
    --query VersionId --output text
```

If `DeleteMarkers` shows a current delete marker, skip the `head-object` command and use `--if-none-match '*'` in the copy command. Use the new version ID returned by the copy to confirm that the restored version is current. Then run `terraform -chdir=infra state list` to check resource addresses and review a fresh `terraform -chdir=infra plan` before resuming Terraform writes. State files and saved plans can contain secrets. [Terraform sensitive data](https://developer.hashicorp.com/terraform/language/manage-sensitive-data)
