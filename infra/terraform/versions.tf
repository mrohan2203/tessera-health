# Tessera Health on AWS (Phase 5b). Region us-west-2. See infra/DEPLOY.md for the runbook.
terraform {
  required_version = ">= 1.6"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 5.70" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
  # State lives in an encrypted, versioned S3 bucket with locking. Create it once (DEPLOY.md, step 1),
  # then: terraform init -backend-config=backend.hcl
  backend "s3" {}
}

provider "aws" {
  region = var.region
  default_tags { tags = { app = "tessera", env = var.env, data = "phi" } }
}
# CloudFront certificates must live in us-east-1
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
  default_tags { tags = { app = "tessera", env = var.env, data = "phi" } }
}

data "aws_caller_identity" "me" {}
data "aws_availability_zones" "az" { state = "available" }
locals {
  name     = "tessera-${var.env}"
  azs      = slice(data.aws_availability_zones.az.names, 0, 2)
  account  = data.aws_caller_identity.me.account_id
  app_host = "${var.app_subdomain}.${var.domain}"
  api_host = "${var.api_subdomain}.${var.domain}"
}
