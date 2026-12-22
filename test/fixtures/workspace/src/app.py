import os

# FAKE test values only - not real credentials.
aws_key = "AKIAIOSFODNN7EXAMPLE"
github = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"
suppressed = "AKIAIOSFODNN7EXAMPLE"  # secretshield:ignore
safe = os.environ.get("API_KEY")
