"""Gemini API adapter with schema-constrained output and quota-aware retries."""

from __future__ import annotations

import json
import re
import time
from collections.abc import Callable
from typing import Any

from src.config import AppConfig
from src.providers.base import LLMProvider


class GeminiProvider(LLMProvider):
    """Use the current Google Gen AI ``generate_content`` API."""

    def __init__(self, config: AppConfig) -> None:
        try:
            from google import genai
            from google.genai import types
        except ImportError as error:
            raise RuntimeError("Gemini support is missing. Run: python -m pip install -r requirements.txt") from error
        if not config.api_key:
            raise ValueError("GEMINI_API_KEY is required for online mode.")
        self._client = genai.Client(api_key=config.api_key)
        self._types = types
        self._model = config.model
        self._max_retries = config.max_retries

    def generate(self, instructions: str, prompt: str) -> str:
        response = self._request(
            "text generation",
            lambda: self._client.models.generate_content(
                model=self._model,
                contents=prompt,
                config=self._types.GenerateContentConfig(system_instruction=instructions),
            ),
        )
        return _response_text(response)

    def generate_json(
        self, instructions: str, prompt: str, schema_name: str, schema: dict[str, Any]
    ) -> dict[str, Any]:
        response = self._request(
            f"structured request ({schema_name})",
            lambda: self._client.models.generate_content(
                model=self._model,
                contents=prompt,
                config=self._types.GenerateContentConfig(
                    system_instruction=instructions,
                    response_mime_type="application/json",
                    response_json_schema=schema,
                ),
            ),
        )
        return _load_output_json(response)

    def web_research_json(
        self, instructions: str, prompt: str, schema_name: str, schema: dict[str, Any]
    ) -> tuple[dict[str, Any], list[dict[str, str]]]:
        """
        Perform web research first, then convert the research into
        structured JSON in a separate Gemini request.

        Google Search grounding cannot be combined with JSON response
        configuration, so these operations intentionally happen separately.
        """

        # Step 1: Search the web and get normal text output.
        research_response = self._request(
            f"web research ({schema_name})",
            lambda: self._client.models.generate_content(
                model=self._model,
                contents=prompt,
                config=self._types.GenerateContentConfig(
                    system_instruction=instructions,
                    tools=[
                        self._types.Tool(
                            google_search=self._types.GoogleSearch()
                        )
                    ],
                ),
            ),
        )

        research_text = _response_text(research_response)
        sources = _extract_sources(research_response)

        # Step 2: Convert the research into structured JSON.
        structured_prompt = json.dumps(
            {
                "original_request": prompt,
                "web_research": research_text,
                "verified_sources": sources,
            },
            ensure_ascii=False,
        )

        try:
            structured_response = self._request(
                f"structured research extraction ({schema_name})",
                lambda: self._client.models.generate_content(
                    model=self._model,
                    contents=structured_prompt,
                    config=self._types.GenerateContentConfig(
                        system_instruction=(
                            f"{instructions}\n\n"
                            "Convert the supplied web research into the required "
                            "structured JSON format. Use only URLs present in "
                            "verified_sources. Never invent URLs."
                        ),
                        response_mime_type="application/json",
                        response_json_schema=schema,
                    ),
                ),
            )
        except Exception as error:
            # A Search response may have succeeded before a later model quota
            # failure. Preserve the verified URLs for the report; callers still
            # must not label fallback questions as being sourced from them.
            setattr(error, "partial_sources", sources)
            raise

        return _load_output_json(structured_response), sources

    def _request(self, operation: str, request: Callable[[], Any]) -> Any:
        for attempt in range(self._max_retries + 1):
            try:
                return request()
            except Exception as error:
                if not _is_retryable(error) or attempt >= self._max_retries:
                    raise RuntimeError(_friendly_error(operation, error, self._model)) from error
                delay = _retry_delay(error, attempt)
                print(
                    f"Gemini temporarily rejected {operation} ({_status_code(error) or 'temporary error'}). "
                    f"Retrying in {delay:g}s ({attempt + 1}/{self._max_retries})...",
                    flush=True,
                )
                time.sleep(delay)
        raise AssertionError("unreachable")


def _response_text(response: Any) -> str:
    output = getattr(response, "text", "") or getattr(response, "output_text", "") or ""
    if not isinstance(output, str) or not output.strip():
        raise RuntimeError("Gemini returned no text output.")
    return output.strip()


def _load_output_json(response: Any) -> dict[str, Any]:
    output = getattr(response, "text", "") or getattr(response, "output_text", "") or ""

    if not isinstance(output, str) or not output.strip():
        raise RuntimeError(
            "Gemini returned no text for structured output. "
            f"Response type: {type(response).__name__}; "
            f"Response: {response!r}"
        )

    output = output.strip()

    try:
        payload = json.loads(output)
    except json.JSONDecodeError as error:
        raise RuntimeError(
            "Gemini returned non-JSON structured output.\n"
            f"Raw response:\n{output}\n"
        ) from error

    if not isinstance(payload, dict):
        raise RuntimeError(
            f"Gemini structured output was not a JSON object: {type(payload).__name__}"
        )

    return payload


def _extract_sources(response: Any) -> list[dict[str, str]]:
    """Read URLs from Generate Content grounding metadata without inventing sources."""
    metadata = getattr(response, "grounding_metadata", None)
    # The current SDK stores grounding metadata on each response candidate.
    # Accept a root-level value as well to keep this boundary compatible with
    # lightweight test doubles and future SDK response wrappers.
    if metadata is None:
        candidates = getattr(response, "candidates", None)
        if candidates:
            metadata = getattr(candidates[0], "grounding_metadata", None)
    chunks = getattr(metadata, "grounding_chunks", None) if metadata is not None else None
    if chunks is None and isinstance(metadata, dict):
        chunks = metadata.get("grounding_chunks") or metadata.get("groundingChunks")
    sources: dict[str, dict[str, str]] = {}
    for chunk in chunks or []:
        web = getattr(chunk, "web", None)
        if web is None and isinstance(chunk, dict):
            web = chunk.get("web")
        url = _field(web, "uri")
        if url:
            sources.setdefault(url, {"url": url, "title": _field(web, "title") or url})
    return list(sources.values())


def _field(value: Any, name: str) -> str:
    candidate = value.get(name, "") if isinstance(value, dict) else getattr(value, name, "")
    return candidate if isinstance(candidate, str) else ""


def _status_code(error: Exception) -> int | None:
    for name in ("code", "status_code", "status"):
        value = getattr(error, name, None)
        if isinstance(value, int):
            return value
        if isinstance(value, str) and value.isdigit():
            return int(value)
    match = re.search(r"\b(400|401|403|404|408|409|429|500|502|503|504)\b", str(error))
    return int(match.group(1)) if match else None


def _is_retryable(error: Exception) -> bool:
    code = _status_code(error)

    if code in {408, 409, 500, 502, 503, 504}:
        return True

    if code == 429:
        delay = _retry_delay_seconds(error)
        return delay is None or delay <= 30

    return False

def _retry_delay_seconds(error: Exception) -> float | None:
    message = str(error)
    patterns = (
        r"(?:retry|reset)(?:\s+(?:after|in))?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(?:s|sec|seconds)\b",
        r"retry[_\s-]*delay\D{0,30}(\d+(?:\.\d+)?)\s*(?:s|sec|seconds)\b",
    )
    for pattern in patterns:
        match = re.search(pattern, message, re.I)
        if match:
            return float(match.group(1))
    return None


def _retry_delay(error: Exception, attempt: int) -> float:
    """Use a server retry hint when present, otherwise a small capped backoff."""
    delay = _retry_delay_seconds(error)
    if delay is not None:
        return min(max(delay, 1), 30)
    return min(2 ** (attempt + 1), 16)


def _friendly_error(operation: str, error: Exception, model: str) -> str:
    code = _status_code(error)
    detail = " ".join(str(error).split())
    if code == 429:
        return (
            f"Gemini rate limit or quota was reached while {operation} (HTTP 429). "
            f"Wait for the quota window to reset, check billing/quota for model '{model}', "
            "or choose a model available to this API key in .env."
        )
    if code == 400:
        return (
            f"Gemini rejected the {operation} request (HTTP 400). "
            f"This usually indicates an invalid model request or structured-output schema. "
            f"Model: '{model}'. Details: {detail}"
        )
    return f"Gemini {operation} failed{f' (HTTP {code})' if code else ''}: {detail}"
