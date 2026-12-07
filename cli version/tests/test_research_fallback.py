import unittest

from src.agents.research_agent import ResearchAgent
from src.models import Difficulty, JobRequirements


def _question(number: int) -> dict:
    return {
        "text": f"Explain Python concept {number}.",
        "topic": "Python",
        "subtopic": f"Concept {number}",
        "question_type": "conceptual",
        "confidence": "HIGH",
        "source_url": "",
        "expected_concepts": [f"concept {number}"],
    }


class ResearchProviderStub:
    def __init__(self, web_result=None, web_error=None, generated_questions=None):
        self.web_result = web_result
        self.web_error = web_error
        self.generated_questions = generated_questions or []
        self.generation_calls = 0
        self.generation_requests = []

    def web_research_json(self, *_):
        if self.web_error:
            raise self.web_error
        return self.web_result

    def generate_json(self, *_):
        self.generation_calls += 1
        self.generation_requests.append(_)
        return {"questions": self.generated_questions}


class ResearchFallbackTests(unittest.TestCase):
    def setUp(self) -> None:
        self.job = JobRequirements(
            role="Python Developer",
            skills=["Python", "SQL"],
            required_skills=["Python"],
            preferred_skills=["SQL"],
            technical_skills=["Python", "SQL"],
            keywords=["API"],
        )

    def test_successful_web_research_preserves_sources(self) -> None:
        provider = ResearchProviderStub(web_result=(
            {"summary": "Public interview research", "questions": [_question(1), _question(2)]},
            [{"url": "https://example.com/interviews", "title": "Interview guide"}],
        ))

        research, questions = ResearchAgent(provider, offline_mode=False).research(
            "Example", "Python Developer", Difficulty.BEGINNER, self.job, requested_count=2
        )

        self.assertEqual(research[0]["mode"], "online")
        self.assertEqual(research[0]["sources"][0]["url"], "https://example.com/interviews")
        self.assertEqual(len(questions), 2)
        self.assertEqual(provider.generation_calls, 0)

    def test_http_429_uses_generated_questions_without_sources(self) -> None:
        provider = ResearchProviderStub(
            web_error=RuntimeError("Gemini web research failed (HTTP 429)"),
            generated_questions=[_question(1), _question(1), _question(2), _question(3)],
        )

        research, questions = ResearchAgent(provider, offline_mode=False).research(
            "Example", "Python Developer", Difficulty.INTERMEDIATE, self.job, requested_count=3
        )

        self.assertEqual(research[0]["mode"], "online_unavailable")
        self.assertEqual(research[0]["sources"], [])
        self.assertEqual(research[0]["source_count"], 0)
        self.assertIn("quota", research[0]["reason"].lower())
        self.assertEqual(provider.generation_calls, 1)
        self.assertEqual(len(questions), 3)
        self.assertEqual(len({question.text for question in questions}), 3)
        self.assertTrue(all(question.source == "llm_generated_fallback" for question in questions))
        self.assertTrue(all(question.source_url is None for question in questions))

    def test_http_429_preserves_sources_collected_before_later_failure(self) -> None:
        error = RuntimeError("Gemini structured research failed (HTTP 429)")
        error.partial_sources = [{"url": "https://example.com/public-guide", "title": "Public guide"}]
        provider = ResearchProviderStub(
            web_error=error,
            generated_questions=[_question(1), _question(2)],
        )

        research, questions = ResearchAgent(provider, offline_mode=False).research(
            "Example", "Python Developer", Difficulty.BEGINNER, self.job, requested_count=2
        )

        self.assertEqual(research[0]["mode"], "online_partially_available")
        self.assertEqual(research[0]["sources"][0]["url"], "https://example.com/public-guide")
        self.assertTrue(all(question.source == "llm_generated_fallback" for question in questions))
        self.assertTrue(all(question.source_url is None for question in questions))

    def test_non_429_web_research_error_is_not_hidden(self) -> None:
        provider = ResearchProviderStub(web_error=RuntimeError("Gemini web research failed (HTTP 400)"))

        with self.assertRaisesRegex(RuntimeError, "HTTP 400"):
            ResearchAgent(provider, offline_mode=False).research(
                "Example", "Python Developer", Difficulty.BEGINNER, self.job, requested_count=2
            )
        self.assertEqual(provider.generation_calls, 0)

    def test_five_question_interview_builds_a_larger_candidate_pool(self) -> None:
        provider = ResearchProviderStub(
            web_result=({"summary": "Research", "questions": [_question(index) for index in range(1, 6)]}, []),
            generated_questions=[_question(index) for index in range(6, 21)],
        )

        _, questions = ResearchAgent(provider, offline_mode=False).research(
            "Example", "Python Developer", Difficulty.BEGINNER, self.job, requested_count=5
        )

        self.assertEqual(provider.generation_calls, 1)
        self.assertGreaterEqual(len(questions), 20)


if __name__ == "__main__":
    unittest.main()
