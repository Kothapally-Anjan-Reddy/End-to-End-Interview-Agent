"""Centralized provider selection; agents never import a concrete SDK."""

from __future__ import annotations

from src.config import AppConfig
from src.providers.base import LLMProvider
from src.offline.mock_provider import MockLLMProvider


def create_llm_provider(config: AppConfig) -> LLMProvider:
    if config.offline_mode:
        return MockLLMProvider()
    if config.llm_provider == "gemini":
        from src.providers.gemini_provider import GeminiProvider
        return GeminiProvider(config)
    raise ValueError(f"Provider '{config.llm_provider}' is not installed.")
