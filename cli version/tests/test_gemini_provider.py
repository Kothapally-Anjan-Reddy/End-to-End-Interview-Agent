import unittest
import os
from types import SimpleNamespace
from unittest.mock import patch

from google.genai import types

from src.config import AppConfig
from src.providers.gemini_provider import GeminiProvider, _extract_sources, _friendly_error


class FakeModels:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.calls = []

    def generate_content(self, **kwargs):
        self.calls.append(kwargs)
        result = next(self.responses)
        if isinstance(result, Exception):
            raise result
        return result


class FakeError(Exception):
    def __init__(self, code, message="temporary failure"):
        super().__init__(message)
        self.code = code


class GeminiProviderTests(unittest.TestCase):
    def provider(self, responses, retries=0):
        provider = GeminiProvider.__new__(GeminiProvider)
        provider._client = SimpleNamespace(models=FakeModels(responses))
        provider._types = types
        provider._model = "test-model"
        provider._max_retries = retries
        return provider
    
    def test_web_research_separates_search_from_structured_output(self):
        research_response = SimpleNamespace(
            text="Found interview information from Boeing.",
            candidates=[
                SimpleNamespace(
                    grounding_metadata=SimpleNamespace(
                        grounding_chunks=[
                            SimpleNamespace(
                                web=SimpleNamespace(
                                    uri="https://example.com/boeing",
                                    title="Boeing Interview Guide",
                                )
                            )
                        ]
                    )
                )
            ],
        )

        structured_response = SimpleNamespace(
            text='{"questions": [{"text": "Explain Python generators.", "topic": "Python", "subtopic": "Generators", "question_type": "conceptual", "confidence": "HIGH", "source_url": "https://example.com/boeing", "expected_concepts": ["yield", "lazy evaluation"]}]}'
        )

        provider = self.provider(
            [research_response, structured_response]
        )

        schema = {
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "text": {"type": "string"},
                        },
                    },
                }
            },
        }

        result, sources = provider.web_research_json(
            "Research interviews",
            "Research Boeing Software Developer interviews",
            "test_research",
            schema,
        )

        self.assertEqual(
            result["questions"][0]["text"],
            "Explain Python generators.",
        )

        self.assertEqual(
            sources[0]["url"],
            "https://example.com/boeing",
        )

        self.assertEqual(len(provider._client.models.calls), 2)
        self.assertEqual(provider._client.models.calls[0]["model"], "test-model")
        self.assertEqual(provider._client.models.calls[1]["model"], "test-model")

        # First request must not request JSON output.
        first_config = provider._client.models.calls[0]["config"]
        self.assertIsNone(first_config.response_mime_type)

        # Second request must request structured JSON.
        second_config = provider._client.models.calls[1]["config"]
        self.assertEqual(
            second_config.response_mime_type,
            "application/json",
        )
        self.assertIsNotNone(
            second_config.response_json_schema
        )

    def test_structured_generation_uses_generate_content_json_configuration(self):
        provider = self.provider([SimpleNamespace(text='{"skills": ["Python"]}')])
        result = provider.generate_json("Extract skills", "Resume text", "skills", {
            "type": "object", "properties": {"skills": {"type": "array", "items": {"type": "string"}}},
            "required": ["skills"],
        })

        self.assertEqual(result, {"skills": ["Python"]})
        call = provider._client.models.calls[0]
        self.assertEqual(call["model"], "test-model")
        self.assertEqual(call["contents"], "Resume text")
        self.assertEqual(call["config"].response_mime_type, "application/json")
        self.assertEqual(call["config"].system_instruction, "Extract skills")
        self.assertIsNotNone(call["config"].response_json_schema)
        self.assertIsNone(call["config"].response_schema)

    def test_quota_error_retries_then_succeeds(self):
        provider = self.provider([FakeError(429, "Retry in 1s"), SimpleNamespace(text="done")], retries=1)
        with patch("src.providers.gemini_provider.time.sleep") as sleep:
            self.assertEqual(provider.generate("Instruction", "Prompt"), "done")
        sleep.assert_called_once_with(1)
        self.assertEqual(len(provider._client.models.calls), 2)

    def test_quota_error_has_actionable_message(self):
        provider = self.provider([FakeError(429)], retries=0)
        with self.assertRaisesRegex(RuntimeError, "quota.*HTTP 429"):
            provider.generate("Instruction", "Prompt")

    def test_long_quota_wait_does_not_retry(self):
        provider = self.provider([FakeError(429, "Retry in 61 seconds")], retries=3)
        with patch("src.providers.gemini_provider.time.sleep") as sleep:
            with self.assertRaisesRegex(RuntimeError, "HTTP 429"):
                provider.generate("Instruction", "Prompt")
        sleep.assert_not_called()
        self.assertEqual(len(provider._client.models.calls), 1)

    def test_research_keeps_verified_sources_after_structured_quota_error(self):
        research_response = SimpleNamespace(
            text="Public interview material.",
            candidates=[SimpleNamespace(grounding_metadata=SimpleNamespace(grounding_chunks=[
                SimpleNamespace(web=SimpleNamespace(uri="https://example.com/source", title="Source"))
            ]))],
        )
        provider = self.provider([research_response, FakeError(429, "Retry in 61 seconds")], retries=3)
        with self.assertRaisesRegex(RuntimeError, "HTTP 429") as raised:
            provider.web_research_json("Research", "Prompt", "test", {"type": "object"})
        self.assertEqual(
            raised.exception.partial_sources,
            [{"url": "https://example.com/source", "title": "Source"}],
        )

    def test_extract_sources_reads_grounding_metadata(self):
        response = SimpleNamespace(candidates=[SimpleNamespace(
            grounding_metadata=SimpleNamespace(grounding_chunks=[
                SimpleNamespace(web=SimpleNamespace(uri="https://example.com/a", title="Example A")),
                SimpleNamespace(web=SimpleNamespace(uri="https://example.com/a", title="Duplicate")),
            ])
        )])
        self.assertEqual(_extract_sources(response), [{"url": "https://example.com/a", "title": "Example A"}])

    def test_bad_request_message_distinguishes_it_from_quota(self):
        message = _friendly_error("structured request", FakeError(400), "test-model")
        self.assertIn("HTTP 400", message)
        self.assertNotIn("quota", message.lower())

    def test_model_configuration_uses_one_environment_variable(self):
        with patch.dict(
            os.environ,
            {"INTERVIEW_AGENT_MODEL": "gemini-3.8-flash"},
            clear=True,
        ):
            config = AppConfig.from_environment()

        self.assertEqual(config.model, "gemini-3.8-flash")
        self.assertFalse(hasattr(config, "research_model"))


if __name__ == "__main__":
    unittest.main()
