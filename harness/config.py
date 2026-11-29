"""Configuration loading: env vars override config file overrides defaults."""

import json
import os
from pathlib import Path

DEFAULTS = {
    "provider": "anthropic",
    "model": "claude-sonnet-4-20250514",
    "max_iterations": 40,
    "auto_approve": False,
    "max_output_bytes": 20000,
}

CONFIG_DIR = Path.home() / ".harness"
CONFIG_FILE = CONFIG_DIR / "config.json"


class Config:
    def __init__(self, data):
        self.provider = data["provider"]
        self.model = data["model"]
        self.max_iterations = int(data["max_iterations"])
        self.auto_approve = bool(data["auto_approve"])
        self.max_output_bytes = int(data["max_output_bytes"])
        self.api_key = os.environ.get("ANTHROPIC_API_KEY", "") if self.provider == "anthropic" \
            else os.environ.get("OPENAI_API_KEY", "")
        self.base_url = data.get("base_url") or (
            "https://api.anthropic.com/v1" if self.provider == "anthropic"
            else "https://api.openai.com/v1"
        )


def load_config():
    data = dict(DEFAULTS)
    if CONFIG_FILE.exists():
        try:
            data.update(json.loads(CONFIG_FILE.read_text()))
        except (json.JSONDecodeError, OSError):
            pass
    for key in ("HARNESS_PROVIDER", "HARNESS_MODEL"):
        env_val = os.environ.get(key)
        if env_val:
            data[key.split("_", 1)[1].lower()] = env_val
    if os.environ.get("HARNESS_AUTO_APPROVE"):
        data["auto_approve"] = True
    return Config(data)
