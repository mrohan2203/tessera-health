variable "region" {
  type    = string
  default = "us-west-2"
}
variable "env" {
  description = "prod, or staging: a separate stack whose database may hold synthetic patients only (DEPLOY.md, staging)."
  type        = string
  default     = "prod"
  validation {
    condition     = contains(["prod", "staging"], var.env)
    error_message = "env must be prod or staging."
  }
}
variable "domain" {
  description = "Registrable domain you control in Route 53, e.g. bayview-health.org. App and API must share it (the session cookie is SameSite=Strict)."
  type        = string
}
variable "route53_zone_id" {
  type = string
}
variable "app_subdomain" {
  type    = string
  default = "app"
}
variable "api_subdomain" {
  type    = string
  default = "api"
}
variable "image_tag" {
  description = "Tag of the tessera-api image in ECR (immutable tags)."
  type        = string
}
variable "oidc_issuer" {
  description = "Okta or Entra ID issuer URL, e.g. https://bayview.okta.com/oauth2/default"
  type        = string
}
variable "oidc_client_id" {
  type = string
}
variable "alarm_email" {
  description = "Where CloudWatch alarms are emailed."
  type        = string
}
variable "db_instance_class" {
  type    = string
  default = "db.t4g.medium"
}
variable "api_desired_count" {
  type    = number
  default = 2
}
variable "nat_gateways" {
  description = "1 is cheaper; 2 keeps egress (identity provider) working if an availability zone fails."
  type        = number
  default     = 2
}
variable "worm_retention_days" {
  description = "Audit checkpoints cannot be deleted or changed for this long (HIPAA documentation: six years)."
  type        = number
  default     = 2190
}
variable "messaging" {
  description = "Deliver pager, email and SMS through Amazon SES and SNS. Turn on only once the AWS BAA is signed and SES production access is granted (DEPLOY.md). Off: messages stay queued in the database."
  type        = bool
  default     = false
}
variable "notify_subdomain" {
  description = "Email is sent from tessera@<notify_subdomain>.<domain>, with DKIM records in Route 53."
  type        = string
  default     = "notify"
}

variable "audit_signing_key_arn" {
  description = "Optional: ARN of an ECC P-256 signing key in a separate security account (created with ../security-account). Empty signs with the key in this account."
  type        = string
  default     = ""
  validation {
    condition     = var.audit_signing_key_arn == "" || can(regex("^arn:aws:kms:us-west-2:[0-9]{12}:key/[0-9a-f-]{36}$", var.audit_signing_key_arn))
    error_message = "audit_signing_key_arn must be a KMS key ARN (not an alias) in us-west-2."
  }
}
