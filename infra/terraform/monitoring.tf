# Alarms emailed to var.alarm_email; CloudTrail for every AWS API call (including each KMS unwrap of the
# master key), with log-file validation.
resource "aws_sns_topic" "alarms" {
  name              = "${local.name}-alarms"
  kms_master_key_id = aws_kms_key.data.id
}
resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

# From the API's structured logs
resource "aws_cloudwatch_log_metric_filter" "checkpoint_failed" {
  name           = "audit-checkpoint-failed"
  log_group_name = aws_cloudwatch_log_group.api.name
  pattern        = "{ $.msg = \"audit checkpoint failed\" }"
  metric_transformation {
    name      = "AuditCheckpointFailed"
    namespace = "Tessera"
    value     = "1"
  }
}
resource "aws_cloudwatch_log_metric_filter" "server_errors" {
  name           = "api-5xx"
  log_group_name = aws_cloudwatch_log_group.api.name
  pattern        = "{ $.msg = \"request\" && $.status >= 500 }"
  metric_transformation {
    name      = "Api5xx"
    namespace = "Tessera"
    value     = "1"
  }
}
resource "aws_cloudwatch_log_metric_filter" "outbox_failed" {
  name           = "outbox-delivery-failed"
  log_group_name = aws_cloudwatch_log_group.api.name
  pattern        = "{ $.msg = \"outbox delivery failed\" }"
  metric_transformation {
    name      = "OutboxDeliveryFailed"
    namespace = "Tessera"
    value     = "1"
  }
}
locals {
  alarms = {
    outbox-failed    = { ns = "Tessera", metric = "OutboxDeliveryFailed", stat = "Sum", threshold = 0, period = 300, dims = {} }
    audit-checkpoint = { ns = "Tessera", metric = "AuditCheckpointFailed", stat = "Sum", threshold = 0, period = 300, dims = {} }
    api-5xx          = { ns = "Tessera", metric = "Api5xx", stat = "Sum", threshold = 10, period = 300, dims = {} }
    unhealthy-hosts  = { ns = "AWS/ApplicationELB", metric = "UnHealthyHostCount", stat = "Maximum", threshold = 0, period = 60, dims = { TargetGroup = aws_lb_target_group.api.arn_suffix, LoadBalancer = aws_lb.api.arn_suffix } }
    db-cpu           = { ns = "AWS/RDS", metric = "CPUUtilization", stat = "Average", threshold = 80, period = 300, dims = { DBInstanceIdentifier = aws_db_instance.pg.identifier } }
    db-storage-low   = { ns = "AWS/RDS", metric = "FreeStorageSpace", stat = "Minimum", threshold = -1, period = 300, dims = { DBInstanceIdentifier = aws_db_instance.pg.identifier } }
    waf-signin-block = { ns = "AWS/WAFV2", metric = "BlockedRequests", stat = "Sum", threshold = 200, period = 300, dims = { WebACL = aws_wafv2_web_acl.api.name, Region = var.region, Rule = "signin-rate" } }
  }
}
resource "aws_cloudwatch_metric_alarm" "a" {
  for_each            = local.alarms
  alarm_name          = "${local.name}-${each.key}"
  namespace           = each.value.ns
  metric_name         = each.value.metric
  statistic           = each.value.stat
  period              = each.value.period
  evaluation_periods  = 1
  comparison_operator = each.key == "db-storage-low" ? "LessThanThreshold" : "GreaterThanThreshold"
  threshold           = each.key == "db-storage-low" ? 5368709120 : each.value.threshold # 5 GB free
  dimensions          = each.value.dims
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}

resource "aws_cloudtrail" "main" {
  name                          = local.name
  s3_bucket_name                = aws_s3_bucket.logs.id
  s3_key_prefix                 = "trail"
  is_multi_region_trail         = true
  include_global_service_events = true
  enable_log_file_validation    = true
  kms_key_id                    = aws_kms_key.data.arn
  depends_on                    = [aws_s3_bucket_policy.logs]
}
