output "ecr_repository" { value = aws_ecr_repository.api.repository_url }
output "app_url" { value = "https://${local.app_host}" }
output "api_url" { value = "https://${local.api_host}" }
output "app_bucket" { value = aws_s3_bucket.app.id }
output "app_distribution" { value = aws_cloudfront_distribution.app.id }
output "worm_bucket" { value = aws_s3_bucket.worm.id }
output "master_key_alias" { value = aws_kms_alias.master.name }
output "kek_secret" { value = aws_secretsmanager_secret.manual["kek_ciphertext"].name }
output "oidc_secret" { value = aws_secretsmanager_secret.manual["oidc_client_secret"].name }
output "cluster" { value = aws_ecs_cluster.main.name }
output "admin_task" { value = aws_ecs_task_definition.admin.family }
output "private_subnets" { value = join(",", aws_subnet.private[*].id) }
output "api_security_group" { value = aws_security_group.api.id }
output "oidc_redirect_uri" { value = "https://${local.api_host}/api/auth/oidc/callback" }
output "audit_signing_key" {
  description = "KMS key that signs audit checkpoints. Auditors verify with its public key (aws kms get-public-key)."
  value       = aws_kms_alias.audit.name
}
output "notify_domain" {
  value = var.messaging ? local.notify_domain : "(messaging off)"
}
output "sms_inbound_topic" {
  description = "Set the origination number's two-way SMS channel to this topic (DEPLOY.md step 9)."
  value       = var.messaging ? aws_sns_topic.sms_inbound[0].arn : "(messaging off)"
}
