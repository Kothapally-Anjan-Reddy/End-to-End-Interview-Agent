"""Stable boundary that future agents use instead of a provider SDK directly."""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any


class LLMProvider(ABC):
    @abstractmethod
    def generate(self, instructions: str, prompt: str) -> str:
        """Generate text from a prompt."""

    @abstractmethod
    def generate_json(
        self, instructions: str, prompt: str, schema_name: str, schema: dict[str, Any]
    ) -> dict[str, Any]:
        """Generate schema-constrained structured data."""

    @abstractmethod
    def web_research_json(
        self, instructions: str, prompt: str, schema_name: str, schema: dict[str, Any]
    ) -> tuple[dict[str, Any], list[dict[str, str]]]:
        """Research on the public web and return structured output plus cited sources."""
