# The API on Fargate: two tasks across two availability zones behind the load balancer, read-only root
# file system, non-root user, secrets injected by ECS from Secrets Manager.
resource "aws_ecr_repository" "api" {
  name                 = "${local.name}-api"
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration { scan_on_push = true }
  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = aws_kms_key.data.arn
  }
}
resource "aws_ecs_cluster" "main" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}
resource "aws_cloudwatch_log_group" "api" {
  name              = "/${local.name}/api"
  retention_in_days = 400 # request logs carry route templates only, never patient data
  kms_key_id        = aws_kms_key.data.arn
}

# Execution role: pulls the image, writes logs, reads the secrets it injects
resource "aws_iam_role" "exec" {
  name               = "${local.name}-exec"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "ecs-tasks.amazonaws.com" }, Action = "sts:AssumeRole" }] })
}
resource "aws_iam_role_policy_attachment" "exec" {
  role       = aws_iam_role.exec.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}
resource "aws_iam_role_policy" "exec_secrets" {
  role = aws_iam_role.exec.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = concat([for s in aws_secretsmanager_secret.gen : s.arn], [for s in aws_secretsmanager_secret.manual : s.arn], [aws_db_instance.pg.master_user_secret[0].secret_arn]) },
    { Effect = "Allow", Action = "kms:Decrypt", Resource = aws_kms_key.data.arn },
  ] })
}
# Task role: what the running API may do. Unwrap the master key (with its encryption context, see
# kms.tf), sign and write audit checkpoints, and (when messaging is on) send email from the notify
# domain and SMS. Nothing else.
resource "aws_iam_role" "task" {
  name               = "${local.name}-task"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "ecs-tasks.amazonaws.com" }, Action = "sts:AssumeRole" }] })
}
resource "aws_iam_role_policy" "task" {
  role = aws_iam_role.task.id
  policy = jsonencode({ Version = "2012-10-17", Statement = concat([
    { Effect = "Allow", Action = "kms:Decrypt", Resource = aws_kms_key.master.arn, Condition = { StringEquals = { "kms:EncryptionContext:app" = "tessera", "kms:EncryptionContext:purpose" = "master-key" } } },
    { Effect = "Allow", Action = ["s3:PutObject", "s3:GetObject"], Resource = "${aws_s3_bucket.worm.arn}/checkpoint-*" },
    { Effect = "Allow", Action = "s3:ListBucket", Resource = aws_s3_bucket.worm.arn },
    { Effect = "Allow", Action = ["kms:GenerateDataKey", "kms:Decrypt"], Resource = aws_kms_key.data.arn, Condition = { StringEquals = { "kms:ViaService" = "s3.${var.region}.amazonaws.com" } } },
    { Effect = "Allow", Action = ["kms:Sign", "kms:GetPublicKey"], Resource = local.audit_key_arn },
    { Effect = "Allow", Action = ["kms:GetPublicKey"], Resource = aws_kms_key.audit.arn }, # verifies checkpoints signed before a move to another account
    ], [for st in [
      { Effect = "Allow", Action = "ses:SendEmail", Resource = [aws_sesv2_email_identity.notify[0].arn, aws_sesv2_configuration_set.notify[0].arn],
      Condition = { StringLike = { "ses:FromAddress" = "*@${local.notify_domain}" } } },
      # SMS publishes to phone numbers, which have no ARN; denying topics keeps this to direct SMS
      { Effect = "Allow", Action = "sns:Publish", NotResource = "arn:aws:sns:*:*:*" },
  ] : st if var.messaging]) })
}

locals {
  secret_env = merge(
    { OWNER_PASSWORD     = aws_secretsmanager_secret.gen["owner_password"].arn, APP_PASSWORD = aws_secretsmanager_secret.gen["app_password"].arn,
      INDEX_KEY_HEX      = aws_secretsmanager_secret.gen["index_key_hex"].arn, SESSION_PEPPER_HEX = aws_secretsmanager_secret.gen["session_pepper_hex"].arn,
      KEK_KMS_CIPHERTEXT = aws_secretsmanager_secret.manual["kek_ciphertext"].arn,
    OIDC_CLIENT_SECRET = aws_secretsmanager_secret.manual["oidc_client_secret"].arn },
  )
  plain_env = {
    PGHOST                = aws_db_instance.pg.address, PGPORT = tostring(aws_db_instance.pg.port), PG_ADMIN_USER = "tessera_admin",
    APP_ORIGIN            = "https://${local.app_host}", PUBLIC_API = "https://${local.api_host}",
    OIDC_ISSUER           = var.oidc_issuer, OIDC_CLIENT_ID = var.oidc_client_id, OIDC_REDIRECT = "https://${local.api_host}/api/auth/oidc/callback",
    WORM_BUCKET           = aws_s3_bucket.worm.id, WORM_RETENTION_DAYS = tostring(var.worm_retention_days), AWS_REGION = var.region,
    AUDIT_SIGNING_KMS_KEY = local.audit_key_arn, AUDIT_VERIFY_KMS_KEYS = local.external_audit_key ? aws_kms_key.audit.arn : "", DEPLOYMENT = var.env == "staging" ? "staging" : "production",
    OUTBOX_TRANSPORT      = var.messaging ? "aws" : "off", OUTBOX_EMAIL_FROM = var.messaging ? "Tessera <tessera@${local.notify_domain}>" : "",
    OUTBOX_SES_CONFIG_SET = var.messaging ? aws_sesv2_configuration_set.notify[0].configuration_set_name : "",
    SMS_INBOUND_TOPIC_ARN = var.messaging ? aws_sns_topic.sms_inbound[0].arn : "",
  }
  container = {
    image                  = "${aws_ecr_repository.api.repository_url}:${var.image_tag}"
    essential              = true
    readonlyRootFilesystem = true
    user                   = "tessera"
    portMappings           = [{ containerPort = 8787, protocol = "tcp" }]
    environment            = [for k, v in local.plain_env : { name = k, value = v }]
    mountPoints            = [{ sourceVolume = "tmp", containerPath = "/tmp" }]
    linuxParameters        = { initProcessEnabled = true }
    logConfiguration       = { logDriver = "awslogs", options = { "awslogs-group" = aws_cloudwatch_log_group.api.name, "awslogs-region" = var.region, "awslogs-stream-prefix" = "api" } }
  }
}
resource "aws_ecs_task_definition" "api" {
  family                   = "${local.name}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.exec.arn
  task_role_arn            = aws_iam_role.task.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }
  volume { name = "tmp" }
  container_definitions = jsonencode([merge(local.container, {
    name    = "api"
    secrets = [for k, v in local.secret_env : { name = k, valueFrom = v }]
  })])
}
# One-off administration (migrations, account creation, audit verification): the only task that receives
# the database admin password. Run with: aws ecs run-task ... --overrides command=[...] (DEPLOY.md)
resource "aws_ecs_task_definition" "admin" {
  family                   = "${local.name}-admin"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.exec.arn
  task_role_arn            = aws_iam_role.task.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }
  volume { name = "tmp" }
  container_definitions = jsonencode([merge(local.container, {
    name         = "admin"
    portMappings = []
    command      = ["node", "src/migrate.ts"]
    secrets = concat([for k, v in local.secret_env : { name = k, valueFrom = v }],
    [{ name = "PG_ADMIN_PASSWORD", valueFrom = "${aws_db_instance.pg.master_user_secret[0].secret_arn}:password::" }])
  })])
}
resource "aws_ecs_service" "api" {
  name                               = "api"
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = aws_ecs_task_definition.api.arn
  desired_count                      = var.api_desired_count
  launch_type                        = "FARGATE"
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = 30
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.api.id]
    assign_public_ip = false
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = 8787
  }
}
