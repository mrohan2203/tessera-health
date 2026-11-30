# Secrets Manager, encrypted with the data key. ECS injects them into the containers at start; nothing is
# baked into the image. Two values are set by hand (DEPLOY.md), never by Terraform:
#   kek_ciphertext      - the master key as KMS ciphertext (made by KMS; its plaintext never exists here)
#   oidc_client_secret  - from Okta or Entra ID
resource "random_password" "owner" {
  length  = 40
  special = false
}
resource "random_password" "app" {
  length  = 40
  special = false
}
resource "random_id" "index_key" { byte_length = 32 }
resource "random_id" "pepper" { byte_length = 32 }
resource "random_id" "audit_sign" { byte_length = 32 }

locals {
  generated = {
    owner_password     = random_password.owner.result
    app_password       = random_password.app.result
    index_key_hex      = random_id.index_key.hex
    session_pepper_hex = random_id.pepper.hex
    audit_signing_hex  = random_id.audit_sign.hex
  }
  manual = ["kek_ciphertext", "oidc_client_secret"]
}
resource "aws_secretsmanager_secret" "gen" {
  for_each                = local.generated
  name                    = "${local.name}/${each.key}"
  kms_key_id              = aws_kms_key.data.arn
  recovery_window_in_days = 30
}
resource "aws_secretsmanager_secret_version" "gen" {
  for_each      = local.generated
  secret_id     = aws_secretsmanager_secret.gen[each.key].id
  secret_string = each.value
}
resource "aws_secretsmanager_secret" "manual" {
  for_each                = toset(local.manual)
  name                    = "${local.name}/${each.key}"
  kms_key_id              = aws_kms_key.data.arn
  recovery_window_in_days = 30
}
