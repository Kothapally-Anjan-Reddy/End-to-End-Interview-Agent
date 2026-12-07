"""Offline placeholder for the provider interface."""

from __future__ import annotations

from typing import Any

from src.providers.base import LLMProvider


class MockLLMProvider(LLMProvider):
    def generate(self, instructions: str, prompt: str) -> str:
        return "Offline mode does not call an LLM."

    def generate_json(
        self, instructions: str, prompt: str, schema_name: str, schema: dict[str, Any]
    ) -> dict[str, Any]:
        raise RuntimeError("Structured LLM generation is unavailable in offline mode.")

    def web_research_json(
        self, instructions: str, prompt: str, schema_name: str, schema: dict[str, Any]
    ) -> tuple[dict[str, Any], list[dict[str, str]]]:
        raise RuntimeError("Web research is unavailable in offline mode.")
