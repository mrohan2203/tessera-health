# Customer-managed keys. master and data rotate yearly; audit is asymmetric (rotation does not apply).
#   master - wraps only Tessera's master key (KEK). Only the API task role may Decrypt, and only with the
#            encryption context app=tessera, purpose=master-key. Every use is in CloudTrail.
#   data   - encryption at rest for the database, S3, logs, secrets and alarms.
#   audit  - signs the write-once audit checkpoints (Phase 6). ECC P-256; the private half never leaves
#            KMS. The API may Sign; anyone given kms:GetPublicKey can verify, without being able to forge.
resource "aws_kms_key" "master" {
  description             = "${local.name} master key wrap"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "AccountAdmin", Effect = "Allow", Principal = { AWS = "arn:aws:iam::${local.account}:root" },
      Action = ["kms:Create*", "kms:Describe*", "kms:Enable*", "kms:List*", "kms:Put*", "kms:Update*", "kms:Revoke*", "kms:Disable*", "kms:Get*", "kms:Delete*", "kms:TagResource", "kms:UntagResource", "kms:ScheduleKeyDeletion", "kms:CancelKeyDeletion", "kms:GenerateDataKeyWithoutPlaintext"], Resource = "*" },
      { Sid = "ApiUnwrapsMasterKey", Effect = "Allow", Principal = { AWS = aws_iam_role.task.arn }, Action = "kms:Decrypt", Resource = "*",
      Condition = { StringEquals = { "kms:EncryptionContext:app" = "tessera", "kms:EncryptionContext:purpose" = "master-key" } } },
    ]
  })
}
resource "aws_kms_alias" "master" {
  name          = "alias/${local.name}-master"
  target_key_id = aws_kms_key.master.key_id
}

resource "aws_kms_key" "data" {
  description             = "${local.name} data at rest"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "AccountAdmin", Effect = "Allow", Principal = { AWS = "arn:aws:iam::${local.account}:root" }, Action = "kms:*", Resource = "*" },
      { Sid    = "CloudWatchLogs", Effect = "Allow", Principal = { Service = "logs.${var.region}.amazonaws.com" },
        Action = ["kms:Encrypt*", "kms:Decrypt*", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:Describe*"], Resource = "*",
      Condition = { ArnLike = { "kms:EncryptionContext:aws:logs:arn" = "arn:aws:logs:${var.region}:${local.account}:*" } } },
      { Sid = "AlarmsAndTrail", Effect = "Allow", Principal = { Service = ["sns.amazonaws.com", "cloudwatch.amazonaws.com", "cloudtrail.amazonaws.com", "sms-voice.amazonaws.com"] },
      Action = ["kms:GenerateDataKey*", "kms:Decrypt"], Resource = "*" },
    ]
  })
}
resource "aws_kms_alias" "data" {
  name          = "alias/${local.name}-data"
  target_key_id = aws_kms_key.data.key_id
}

resource "aws_kms_key" "audit" {
  description              = "${local.name} audit checkpoint signing"
  customer_master_key_spec = "ECC_NIST_P256"
  key_usage                = "SIGN_VERIFY"
  deletion_window_in_days  = 30
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      # No kms:Sign for administrators: only the running API signs checkpoints
      { Sid = "AccountAdmin", Effect = "Allow", Principal = { AWS = "arn:aws:iam::${local.account}:root" },
      Action = ["kms:Create*", "kms:Describe*", "kms:Enable*", "kms:List*", "kms:Put*", "kms:Update*", "kms:Revoke*", "kms:Disable*", "kms:Get*", "kms:TagResource", "kms:UntagResource", "kms:ScheduleKeyDeletion", "kms:CancelKeyDeletion", "kms:Verify"], Resource = "*" },
      { Sid = "ApiSignsCheckpoints", Effect = "Allow", Principal = { AWS = aws_iam_role.task.arn }, Action = ["kms:Sign", "kms:GetPublicKey"], Resource = "*",
      Condition = { StringEquals = { "kms:SigningAlgorithm" = "ECDSA_SHA_256" } } },
    ]
  })
}
resource "aws_kms_alias" "audit" {
  name          = "alias/${local.name}-audit"
  target_key_id = aws_kms_key.audit.key_id
}
