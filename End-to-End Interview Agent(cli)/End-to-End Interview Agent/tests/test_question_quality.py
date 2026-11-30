import unittest

from src.agents.report_agent import ReportAgent
from src.agents.research_agent import ResearchAgent
from src.models import Difficulty, InterviewQuestion, JobRequirements, ResumeProfile
from src.offline.question_bank import fallback_questions
from src.research.question_selector import QuestionSelector


def _question(topic: str, level: str, text: str | None = None) -> InterviewQuestion:
    return InterviewQuestion(
        text=text or f"Explain the {topic} fundamentals.", company="Example", role="Python Developer",
        topic=topic, subtopic=topic, difficulty=Difficulty.INTERMEDIATE,
        question_type="technical", source="llm_generated_fallback", source_url=None,
        confidence="HIGH", expected_concepts=[topic], level=level,
        grounding=["job description and role requirements"],
    )


class ProviderStub:
    def __init__(self, result):
        self.result = result

    def web_research_json(self, *_):
        return self.result

    def generate_json(self, *_):
        raise AssertionError("Generation should not be needed for this test")


class NoSearchProvider:
    def web_research_json(self, *_):
        raise AssertionError("Final report must not start a second web search")


class QuestionQualityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.selector = QuestionSelector()
        self.skills = ["Python", "SQL", "REST API", "Git"]
        self.pool = [
            _question("python", "Easy"), _question("sql", "Easy"), _question("rest api", "Easy"),
            _question("git", "Medium"), _question("testing", "Medium"), _question("database", "Medium"),
            _question("debugging", "Advanced"), _question("data structures", "Advanced"),
            _question("algorithms", "Advanced"),
        ]

    def test_beginner_distribution_prefers_easy_and_medium(self) -> None:
        selected = self.selector.select(self.pool, self.skills, 5, Difficulty.BEGINNER)
        self.assertEqual([question.level for question in selected].count("Easy"), 3)
        self.assertEqual([question.level for question in selected].count("Medium"), 2)
        self.assertEqual([question.level for question in selected].count("Advanced"), 0)

    def test_intermediate_distribution_is_mostly_medium(self) -> None:
        selected = self.selector.select(self.pool, self.skills, 5, Difficulty.INTERMEDIATE)
        self.assertEqual([question.level for question in selected].count("Easy"), 1)
        self.assertEqual([question.level for question in selected].count("Medium"), 3)
        self.assertEqual([question.level for question in selected].count("Advanced"), 1)

    def test_advanced_distribution_prefers_advanced_questions(self) -> None:
        selected = self.selector.select(self.pool, self.skills, 5, Difficulty.ADVANCED)
        self.assertEqual([question.level for question in selected].count("Easy"), 0)
        self.assertEqual([question.level for question in selected].count("Medium"), 2)
        self.assertEqual([question.level for question in selected].count("Advanced"), 3)

    def test_unsupported_technology_is_rejected(self) -> None:
        csharp = _question(
            "c#", "Easy", "Explain C# boxing and unboxing and their performance effect."
        )
        selected = self.selector.select([csharp, _question("python", "Easy")], self.skills, 1, Difficulty.BEGINNER)
        self.assertEqual(len(selected), 1)
        self.assertEqual(selected[0].topic, "python")

    def test_company_claim_without_verified_research_is_rejected(self) -> None:
        company_question = _question(
            "company", "Easy", "Which Boeing engineering platform would you work on?"
        )
        company_question.grounding = ["company context"]
        selected = self.selector.select(
            [company_question], self.skills, 1, Difficulty.BEGINNER,
            company="Boeing", role="Python Developer",
        )
        self.assertEqual(selected, [])

    def test_ungrounded_question_is_rejected(self) -> None:
        ungrounded = _question("python", "Easy")
        ungrounded.grounding = []
        selected = self.selector.select([ungrounded], self.skills, 1, Difficulty.BEGINNER)
        self.assertEqual(selected, [])

    def test_beginner_never_uses_advanced_as_a_quota_fallback(self) -> None:
        pool = [_question("python", "Advanced", "Describe advanced Python runtime internals.")]
        selected = self.selector.select(pool, ["Python"], 5, Difficulty.BEGINNER)
        self.assertEqual(selected, [])

    def test_offline_pool_has_levels_that_honor_beginner_policy(self) -> None:
        pool = fallback_questions(
            "Example", "Python Developer", Difficulty.BEGINNER,
            ["Python", "SQL", "Flask", "Git"], minimum=15,
        )
        selected = self.selector.select(pool, ["Python", "SQL", "Flask", "Git"], 5, Difficulty.BEGINNER)
        self.assertEqual(len(selected), 5)
        self.assertEqual(sum(question.level == "Easy" for question in selected), 3)
        self.assertEqual(sum(question.level == "Medium" for question in selected), 2)
        self.assertEqual(sum(question.level == "Advanced" for question in selected), 0)

    def test_relevant_narrow_pool_still_fills_requested_question_count(self) -> None:
        pool = [
            _question("python", "Easy", f"Explain Python concept {index}.")
            for index in range(5)
        ]
        selected = self.selector.select(pool, ["Python"], 5, Difficulty.BEGINNER)
        self.assertEqual(len(selected), 5)

    def test_resume_questions_do_not_dominate_a_balanced_pool(self) -> None:
        resume_questions = [_question(f"resume {index}", "Easy") for index in range(3)]
        for question in resume_questions:
            question.source = "resume"
            question.grounding = ["resume project"]
        jd_questions = [_question(topic, "Easy") for topic in ["python", "sql", "rest api", "git"]]
        selected = self.selector.select(
            resume_questions + jd_questions, self.skills, 5, Difficulty.BEGINNER
        )
        self.assertLessEqual(sum(question.source == "resume" for question in selected), 1)

    def test_selected_questions_are_ordered_from_easy_to_hard(self) -> None:
        selected = self.selector.select(self.pool, self.skills, 5, Difficulty.INTERMEDIATE)
        levels = {"Easy": 0, "Medium": 1, "Advanced": 2}
        self.assertEqual([levels[question.level] for question in selected], sorted(levels[question.level] for question in selected))

    def test_resume_evidence_becomes_a_resume_grounded_question(self) -> None:
        resume = ResumeProfile(
            name="Asha", contacts=[], sections={}, skills=["Python"], programming_languages=["Python"],
            frameworks=[], databases=[], tools=[], projects=["Built a Python inventory API"], experience=[],
            education=[], certifications=[], achievements=[],
        )
        job = JobRequirements("Python Developer", ["Python"], ["Python"], [], ["Python"], ["API"])
        provider = ProviderStub((
            {"summary": "Role research", "questions": [{
                "text": "What is a REST API?", "topic": "rest api", "subtopic": "http",
                "question_type": "technical", "confidence": "HIGH", "source_url": "",
                "expected_concepts": ["resource", "http"], "level": "Easy", "grounding": ["job description"],
            }]}, [],
        ))
        _, questions = ResearchAgent(provider, offline_mode=False).research(
            "Example", "Python Developer", Difficulty.BEGINNER, job, 2, resume
        )
        self.assertTrue(any(question.source == "resume" for question in questions))
        self.assertTrue(any("Built a Python inventory API" in question.text for question in questions))
        self.assertTrue(any("job description" in question.grounding for question in questions))

    def test_final_report_reuses_sources_without_searching_again(self) -> None:
        report = ReportAgent(NoSearchProvider(), offline_mode=False).create_report(
            [{"question": "What is SQL?", "topic": "SQL", "score": 3, "missing_concepts": ["query"]}],
            [{
                "mode": "online_unavailable", "sources": [], "source_count": 0,
                "summary": "", "reason": "Google Search grounding quota/rate limit reached",
            }],
        )
        self.assertEqual(report["research_availability"], "online_unavailable")
        self.assertIn("temporarily unavailable", report["research_note"])
        self.assertEqual(report["recommended_resources"][0]["url"], "")

    def test_final_report_reuses_a_matching_collected_source(self) -> None:
        report = ReportAgent(NoSearchProvider(), offline_mode=False).create_report(
            [{"question": "What is SQL?", "topic": "SQL", "score": 3, "missing_concepts": ["query"]}],
            [{
                "mode": "online", "sources": [{"title": "SQL learning guide", "url": "https://example.com/sql"}],
                "source_count": 1, "summary": "",
            }],
        )
        self.assertEqual(report["recommended_resources"][0]["url"], "https://example.com/sql")


if __name__ == "__main__":
    unittest.main()
