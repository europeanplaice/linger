resource "aws_s3_bucket" "diary" {
  bucket = var.bucket_name

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "diary" {
  bucket = aws_s3_bucket.diary.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_public_access_block" "diary" {
  bucket                  = aws_s3_bucket.diary.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "diary" {
  bucket = aws_s3_bucket.diary.id
  rule {
    apply_server_side_encryption_by_default {
      # SSE-S3 (AES256). `bucket_key_enabled` is intentionally omitted: it only
      # affects SSE-KMS (where it enables the S3 bucket key to reduce KMS cost)
      # and is silently ignored for AES256, so setting it here would just mislead.
      sse_algorithm = "AES256"
    }
  }
}

# Versioning keeps every PutObject version (so a stale concurrent write can be
# recovered). Old versions are kept indefinitely; only their storage class is
# managed, moving them to S3 Intelligent-Tiering so long-lived versions cost
# less without any deletion risk.
resource "aws_s3_bucket_lifecycle_configuration" "diary" {
  bucket = aws_s3_bucket.diary.id
  rule {
    id     = "noncurrent-to-intelligent-tiering"
    status = "Enabled"
    filter {
      prefix = "diary-"
    }
    noncurrent_version_transition {
      noncurrent_days = 7
      storage_class   = "INTELLIGENT_TIERING"
    }
  }
}

data "aws_iam_policy_document" "diary_tls_only" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    resources = [
      aws_s3_bucket.diary.arn,
      "${aws_s3_bucket.diary.arn}/*",
    ]

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "diary_tls_only" {
  bucket = aws_s3_bucket.diary.id
  policy = data.aws_iam_policy_document.diary_tls_only.json
}

resource "aws_s3_bucket_cors_configuration" "diary" {
  bucket = aws_s3_bucket.diary.id

  cors_rule {
    allowed_origins = var.linger_origins
    allowed_methods = ["GET", "HEAD", "PUT", "DELETE"]
    allowed_headers = ["Authorization", "Content-Type", "If-Match", "If-None-Match", "x-amz-*"]
    expose_headers  = ["ETag", "x-amz-meta-linger-version", "x-amz-meta-linger-file-id"]
    max_age_seconds = 600
  }
}
