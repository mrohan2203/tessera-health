# Postgres 15, Multi-AZ, encrypted, TLS forced, 35 days of point-in-time recovery, deletion-protected.
# The master (admin) password is created and rotated by RDS in Secrets Manager; only the one-off admin
# task (migrations, account creation) receives it. The API connects as tessera_app.
resource "aws_db_subnet_group" "db" {
  name       = local.name
  subnet_ids = aws_subnet.db[*].id
}
resource "aws_db_parameter_group" "pg" {
  name   = "${local.name}-pg15"
  family = "postgres15"
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
  parameter {
    name  = "log_connections"
    value = "1"
  }
  parameter {
    name  = "log_disconnections"
    value = "1"
  }
  parameter {
    name         = "shared_preload_libraries"
    value        = "pg_stat_statements"
    apply_method = "pending-reboot"
  }
}
resource "aws_db_instance" "pg" {
  identifier                          = local.name
  engine                              = "postgres"
  engine_version                      = "15"
  instance_class                      = var.db_instance_class
  allocated_storage                   = 50
  max_allocated_storage               = 500
  storage_type                        = "gp3"
  storage_encrypted                   = true
  kms_key_id                          = aws_kms_key.data.arn
  db_name                             = "postgres"
  username                            = "tessera_admin"
  manage_master_user_password         = true
  master_user_secret_kms_key_id       = aws_kms_key.data.arn
  multi_az                            = true
  db_subnet_group_name                = aws_db_subnet_group.db.name
  vpc_security_group_ids              = [aws_security_group.db.id]
  publicly_accessible                 = false
  parameter_group_name                = aws_db_parameter_group.pg.name
  backup_retention_period             = 35
  backup_window                       = "09:00-10:00" # 01:00-02:00 Pacific
  maintenance_window                  = "sun:10:30-sun:11:30"
  copy_tags_to_snapshot               = true
  deletion_protection                 = true
  skip_final_snapshot                 = false
  final_snapshot_identifier           = "${local.name}-final"
  auto_minor_version_upgrade          = true
  performance_insights_enabled        = true
  performance_insights_kms_key_id     = aws_kms_key.data.arn
  enabled_cloudwatch_logs_exports     = ["postgresql"]
  iam_database_authentication_enabled = false
}
