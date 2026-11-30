import unittest

from src.agents.resume_agent import ResumeAgent
from src.agents.resume_writer_agent import ResumeWriterAgent
from src.agents.research_agent import ResearchAgent
from src.agents.interview_agent import InterviewAgent
from src.agents.report_agent import ReportAgent
from src.agents.evaluation_agent import EvaluationAgent
from src.models import Difficulty
from src.offline.mock_provider import MockLLMProvider


class ResumeAgentTests(unittest.TestCase):
    def setUp(self) -> None:
        self.provider = MockLLMProvider()
        self.agent = ResumeAgent(self.provider, offline_mode=True)
        self.resume = self.agent.extract_resume(
            """Asha Rao
Skills: Python, SQL, Flask, Git
Projects
Built a Flask inventory API using SQL.
Experience
Python intern."""
        )
        self.job = self.agent.extract_job_requirements(
            "Required: Python, SQL, Git, REST API. Preferred: Docker.", "Python Developer"
        )

    def test_detects_explicit_skill_match_and_missing_skills(self) -> None:
        result = self.agent.analyze(self.resume, self.job)
        self.assertEqual(result["matched_skills"], ["git", "python", "sql"])
        self.assertEqual(result["missing_relevant_skills"], ["docker", "rest api"])

    def test_analysis_does_not_claim_missing_skills_are_candidate_facts(self) -> None:
        result = self.agent.analyze(self.resume, self.job)
        unsupported = [
            item for item in result["recommendations"] if item["support"] == "NOT_SUPPORTED"
        ]
        self.assertEqual(len(unsupported), 2)
        self.assertTrue(all("Do not add" in item["recommendation"] for item in unsupported))

    def test_score_has_expected_range_and_methodology(self) -> None:
        result = self.agent.analyze(self.resume, self.job)
        self.assertGreaterEqual(result["scores"]["overall_score"], 0)
        self.assertLessEqual(result["scores"]["overall_score"], 100)
        self.assertEqual(sum(result["methodology"]["weights"].values()), 100)

    def test_improved_resume_never_inserts_a_missing_skill(self) -> None:
        analysis = self.agent.analyze(self.resume, self.job)
        improved = ResumeWriterAgent().write(self.resume, analysis, "Python Developer")
        self.assertIn("python", improved.content.lower())
        self.assertNotIn("docker", improved.content.lower())

    def test_offline_research_yields_enough_deduplicated_questions(self) -> None:
        research, pool = ResearchAgent(self.provider, offline_mode=True).research(
            "Contoso", "Python Developer", Difficulty.BEGINNER, self.job, requested_count=15
        )
        self.assertGreaterEqual(len(pool), 15)
        self.assertTrue(any(note.get("mode") == "offline" for note in research))
        self.assertEqual(len({question.text for question in pool}), len(pool))

    def test_interview_evaluation_and_final_report_are_structured(self) -> None:
        _, pool = ResearchAgent(self.provider, offline_mode=True).research(
            "Contoso", "Python Developer", Difficulty.BEGINNER, self.job, requested_count=5
        )
        questions = pool[:2]
        answers = InterviewAgent(EvaluationAgent(self.provider, offline_mode=True)).conduct(
            questions, lambda _: "A list is mutable, while a tuple is immutable because it cannot change."
        )
        evaluations, batch = EvaluationAgent(self.provider, offline_mode=True).evaluate_batch(questions, answers)
        report = ReportAgent(self.provider, offline_mode=True).create_report(evaluations)
        self.assertEqual(len(answers), 2)
        self.assertIn("correctness", evaluations[0])
        self.assertIn("overall_score", batch)
        self.assertGreaterEqual(report["overall_score"], 0)
        self.assertLessEqual(report["overall_score"], 100)

    def test_evaluator_accepts_a_common_form_of_an_expected_concept(self) -> None:
        _, pool = ResearchAgent(self.provider, offline_mode=True).research(
            "Contoso", "Python Developer", Difficulty.BEGINNER, self.job, requested_count=5
        )
        questions = pool[:1]
        answers = InterviewAgent(EvaluationAgent(self.provider, offline_mode=True)).conduct(
            questions, lambda _: "A list is mutable but a tuple is immutable."
        )
        evaluations, _ = EvaluationAgent(self.provider, offline_mode=True).evaluate_batch(questions, answers)
        self.assertNotIn("mutability", evaluations[0]["missing_concepts"])


if __name__ == "__main__":
    unittest.main()
