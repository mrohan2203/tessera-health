# Phase 6: delivering pager, email and SMS (only when var.messaging is true).
# Email: Amazon SES from tessera@notify.<domain>, with DKIM, SPF (custom MAIL FROM) and DMARC in Route 53,
# and a configuration set that records delivery events. SMS and pager: Amazon SNS, transactional.
# Both are HIPAA-eligible under the AWS BAA. Message bodies carry tokens and fixed text only.
locals {
  notify_domain = "${var.notify_subdomain}.${var.domain}"
}
resource "aws_sesv2_email_identity" "notify" {
  count                  = var.messaging ? 1 : 0
  email_identity         = local.notify_domain
  configuration_set_name = aws_sesv2_configuration_set.notify[0].configuration_set_name
  dkim_signing_attributes { next_signing_key_length = "RSA_2048_BIT" }
}
resource "aws_route53_record" "dkim" {
  count   = var.messaging ? 3 : 0
  zone_id = var.route53_zone_id
  name    = "${aws_sesv2_email_identity.notify[0].dkim_signing_attributes[0].tokens[count.index]}._domainkey.${local.notify_domain}"
  type    = "CNAME"
  ttl     = 1800
  records = ["${aws_sesv2_email_identity.notify[0].dkim_signing_attributes[0].tokens[count.index]}.dkim.amazonses.com"]
}
resource "aws_sesv2_email_identity_mail_from_attributes" "notify" {
  count                  = var.messaging ? 1 : 0
  email_identity         = aws_sesv2_email_identity.notify[0].email_identity
  mail_from_domain       = "bounce.${local.notify_domain}"
  behavior_on_mx_failure = "REJECT_MESSAGE"
}
resource "aws_route53_record" "mail_from_mx" {
  count   = var.messaging ? 1 : 0
  zone_id = var.route53_zone_id
  name    = "bounce.${local.notify_domain}"
  type    = "MX"
  ttl     = 1800
  records = ["10 feedback-smtp.${var.region}.amazonses.com"]
}
resource "aws_route53_record" "mail_from_spf" {
  count   = var.messaging ? 1 : 0
  zone_id = var.route53_zone_id
  name    = "bounce.${local.notify_domain}"
  type    = "TXT"
  ttl     = 1800
  records = ["v=spf1 include:amazonses.com -all"]
}
resource "aws_route53_record" "dmarc" {
  count   = var.messaging ? 1 : 0
  zone_id = var.route53_zone_id
  name    = "_dmarc.${local.notify_domain}"
  type    = "TXT"
  ttl     = 1800
  records = ["v=DMARC1; p=reject; adkim=s; aspf=s"]
}
resource "aws_sesv2_configuration_set" "notify" {
  count                  = var.messaging ? 1 : 0
  configuration_set_name = "${local.name}-notify"
  delivery_options { tls_policy = "REQUIRE" } # never send over an unencrypted hop
  reputation_options { reputation_metrics_enabled = true }
  sending_options { sending_enabled = true }
  suppression_options { suppressed_reasons = ["BOUNCE", "COMPLAINT"] }
}
# SMS: transactional by default, with a monthly spend cap so a fault cannot run up a large bill
resource "aws_sns_sms_preferences" "sms" {
  count               = var.messaging ? 1 : 0
  default_sms_type    = "Transactional"
  monthly_spend_limit = 100
  default_sender_id   = ""
}

# Replies to texts (Phase 7). Register the origination number's two-way channel to this topic (DEPLOY.md
# step 9). SNS posts each reply to the API, which checks SNS's signature before acting. Encrypted with
# the data key; only AWS End User Messaging may publish.
resource "aws_sns_topic" "sms_inbound" {
  count             = var.messaging ? 1 : 0
  name              = "${local.name}-sms-inbound"
  kms_master_key_id = aws_kms_key.data.id
}
resource "aws_sns_topic_policy" "sms_inbound" {
  count = var.messaging ? 1 : 0
  arn   = aws_sns_topic.sms_inbound[0].arn
  policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Sid       = "EndUserMessagingPublishes", Effect = "Allow", Principal = { Service = "sms-voice.amazonaws.com" }, Action = "sns:Publish", Resource = aws_sns_topic.sms_inbound[0].arn,
    Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
  }] })
}
resource "aws_sns_topic_subscription" "sms_inbound" {
  count                  = var.messaging ? 1 : 0
  topic_arn              = aws_sns_topic.sms_inbound[0].arn
  protocol               = "https"
  endpoint               = "https://${local.api_host}/api/sms/inbound"
  endpoint_auto_confirms = true # the API confirms the subscription itself, after checking the signature
  raw_message_delivery   = false
}
