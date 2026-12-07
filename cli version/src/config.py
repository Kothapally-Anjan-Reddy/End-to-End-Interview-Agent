"""Application configuration loaded once at the CLI boundary."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv


@dataclass(frozen=True)
class AppConfig:
    offline_mode: bool
    llm_provider: str
    api_key: str | None
    model: str
    max_retries: int
    output_dir: Path
    input_dir: Path

    @classmethod
    def from_environment(cls, offline_mode: bool = False) -> "AppConfig":
        load_dotenv()
        return cls(
            offline_mode=offline_mode,
            llm_provider=os.getenv("INTERVIEW_AGENT_LLM_PROVIDER", "gemini").lower(),
            api_key=os.getenv("GEMINI_API_KEY") or None,
            model=os.getenv("INTERVIEW_AGENT_MODEL", "gemini-3.8-flash"),
            max_retries=_positive_int(os.getenv("INTERVIEW_AGENT_MAX_RETRIES", "3")),
            output_dir=Path(os.getenv("INTERVIEW_AGENT_OUTPUT_DIR", "output")),
            input_dir=Path(os.getenv("INTERVIEW_AGENT_INPUT_DIR", "input_files")),
        )

    def validate(self) -> None:
        if self.offline_mode:
            return
        if self.llm_provider != "gemini":
            raise ValueError("Online mode currently supports INTERVIEW_AGENT_LLM_PROVIDER=gemini.")
        if not self.api_key:
            raise ValueError(
                "Online mode requires GEMINI_API_KEY in .env. Add the key, save .env, and run again."
            )


def _positive_int(value: str) -> int:
    """Read retry configuration defensively so a typo cannot disable requests."""
    try:
        return max(0, min(int(value), 5))
    except ValueError:
        return 3
