# Tessera audit signing key in a separate AWS security account (Phase 8, optional).
#
# Why: a key in the same account as the application can be re-pointed by anyone who administers that
# account (they can rewrite its key policy and then sign a forged audit checkpoint). Here the key lives
# in an account the application's administrators do not control. Only the API's task role in the
# workload account may sign; anyone may read the public key, so auditors can verify without signing.
#
# Run this with credentials for the SECURITY account, before or after the main stack:
#   terraform init -backend-config=backend.hcl   (a state bucket in the security account)
#   terraform apply -var workload_account_id=111122223333 -var env=staging
# Then set audit_signing_key_arn in the main stack's terraform.tfvars to the output and apply it.
terraform {
  required_version = ">= 1.6"
  required_providers { aws = { source = "hashicorp/aws", version = "~> 5.70" } }
  backend "s3" {}
}
provider "aws" {
  region = "us-west-2"
  default_tags { tags = { app = "tessera", env = var.env, purpose = "audit-signing" } }
}

variable "workload_account_id" {
  description = "The AWS account that runs Tessera (the main stack)."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.workload_account_id))
    error_message = "workload_account_id must be a 12-digit AWS account id."
  }
}
variable "env" {
  type = string
  validation {
    condition     = contains(["prod", "staging"], var.env)
    error_message = "env must be prod or staging."
  }
}

data "aws_caller_identity" "me" {}
locals {
  # The main stack names its task role tessera-<env>-task (infra/terraform/ecs.tf). Matching on the
  # principal ARN lets this key exist before that role does.
  task_role = "arn:aws:iam::${var.workload_account_id}:role/tessera-${var.env}-task"
}

resource "aws_kms_key" "audit" {
  description              = "tessera-${var.env} audit checkpoint signing (cross-account)"
  customer_master_key_spec = "ECC_NIST_P256"
  key_usage                = "SIGN_VERIFY"
  deletion_window_in_days  = 30
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      # Security-account administrators manage the key but cannot sign with it
      { Sid = "SecurityAccountAdmin", Effect = "Allow", Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.me.account_id}:root" },
      Action = ["kms:Create*", "kms:Describe*", "kms:Enable*", "kms:List*", "kms:Put*", "kms:Update*", "kms:Revoke*", "kms:Disable*", "kms:Get*", "kms:TagResource", "kms:UntagResource", "kms:ScheduleKeyDeletion", "kms:CancelKeyDeletion", "kms:Verify"], Resource = "*" },
      # Only the Tessera API's task role signs, and only with ECDSA SHA-256
      { Sid = "ApiSignsCheckpoints", Effect = "Allow", Principal = { AWS = "arn:aws:iam::${var.workload_account_id}:root" }, Action = ["kms:Sign"], Resource = "*",
      Condition = { ArnEquals = { "aws:PrincipalArn" = local.task_role }, StringEquals = { "kms:SigningAlgorithm" = "ECDSA_SHA_256" } } },
      # The public key is not secret: anyone in the workload account (auditors included) may read it and verify
      { Sid = "WorkloadVerifies", Effect = "Allow", Principal = { AWS = "arn:aws:iam::${var.workload_account_id}:root" }, Action = ["kms:GetPublicKey", "kms:Verify", "kms:DescribeKey"], Resource = "*" },
    ]
  })
}
resource "aws_kms_alias" "audit" {
  name          = "alias/tessera-${var.env}-audit"
  target_key_id = aws_kms_key.audit.key_id
}

output "audit_signing_key_arn" {
  description = "Set this as audit_signing_key_arn in infra/terraform/terraform.tfvars."
  value       = aws_kms_key.audit.arn
}
