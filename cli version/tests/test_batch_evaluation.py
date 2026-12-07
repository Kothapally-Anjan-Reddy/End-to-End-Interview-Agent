import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from src.agents.evaluation_agent import EvaluationAgent
from src.agents.interview_agent import InterviewAgent
from src.models import Difficulty, InterviewQuestion, InterviewState
from src.storage.local_storage import LocalStorage


def _question(question_id: str, topic: str, concepts: list[str]) -> InterviewQuestion:
    return InterviewQuestion(
        text=f"Explain {topic}.", company="Example", role="Python Developer", topic=topic,
        subtopic=topic, difficulty=Difficulty.INTERMEDIATE, question_type="technical",
        source="generated_from_researched_topic", source_url=None, confidence="HIGH",
        expected_concepts=concepts, level="Medium", grounding=["job description and researched topic"],
        question_id=question_id,
    )


class ExplodingEvaluator:
    def evaluate(self, *_):
        raise AssertionError("The interview loop must not evaluate an answer")


class RecordingProvider:
    def __init__(self, response: dict) -> None:
        self.response = response
        self.calls: list[tuple] = []

    def generate_json(self, *args):
        self.calls.append(args)
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


class BatchEvaluationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.questions = [
            _question("q1", "Python lists", ["mutable", "list"]),
            _question("q2", "SQL joins", ["inner join", "left join"]),
        ]

    def test_interview_collects_all_answers_without_evaluation_calls(self) -> None:
        answers = InterviewAgent(ExplodingEvaluator()).conduct(
            self.questions, lambda index: f"answer {index + 1}"
        )
        self.assertEqual([item["question_id"] for item in answers], ["q1", "q2"])
        self.assertEqual([item["answer"] for item in answers], ["answer 1", "answer 2"])

    def test_all_pairs_are_sent_to_one_batch_evaluation_request(self) -> None:
        provider = RecordingProvider({
            "evaluations": [
                {"question_id": "q1", "score": 7, "correctness": 7, "completeness": 6, "depth": 6, "reasoning": 7, "clarity": 8, "feedback": "Good explanation.", "strengths": ["mutability"], "missing_concepts": ["list"], "topics_to_prepare": ["Python lists"]},
                {"question_id": "q2", "score": 3, "correctness": 3, "completeness": 3, "depth": 3, "reasoning": 3, "clarity": 4, "feedback": "Review join behavior.", "strengths": [], "missing_concepts": ["left join"], "topics_to_prepare": ["SQL joins"]},
            ],
            "overall_score": 5.0, "strong_topics": ["Python lists"], "weak_topics": ["SQL joins"],
            "preparation_topics": ["SQL joins"], "summary": "Mixed technical performance.",
        })
        answers = [
            {"question_id": "q1", "answer": "A list is mutable."},
            {"question_id": "q2", "answer": "A join combines rows."},
        ]

        evaluations, batch = EvaluationAgent(provider, offline_mode=False).evaluate_batch(
            self.questions, answers, {"role": "Python Developer", "jd_topics": ["Python", "SQL"]}
        )

        self.assertEqual(len(provider.calls), 1)
        request = json.loads(provider.calls[0][1])
        self.assertEqual(len(request["question_answer_pairs"]), 2)
        self.assertEqual(request["question_answer_pairs"][1]["question_id"], "q2")
        self.assertEqual(len(evaluations), 2)
        self.assertEqual(evaluations[1]["feedback"], "Review join behavior.")
        self.assertEqual(batch["weak_topics"], ["SQL joins"])

    def test_offline_batch_score_calibration_handles_empty_and_strong_answers(self) -> None:
        question = _question("q1", "Python lists", ["mutable", "list"])
        agent = EvaluationAgent(RecordingProvider({}), offline_mode=True)
        evaluations, _ = agent.evaluate_batch(
            [question], [{"question_id": "q1", "answer": ""}]
        )
        self.assertEqual(evaluations[0]["score"], 0)

        evaluations, _ = agent.evaluate_batch(
            [question], [{"question_id": "q1", "answer": "A list is mutable, so it can be changed after creation."}]
        )
        self.assertGreaterEqual(evaluations[0]["score"], 7)
        self.assertLessEqual(evaluations[0]["score"], 10)

    def test_batch_evaluation_429_uses_local_fallback_for_a_complete_report(self) -> None:
        provider = RecordingProvider(RuntimeError("Gemini batch evaluation failed (HTTP 429)"))
        evaluations, batch = EvaluationAgent(provider, offline_mode=False).evaluate_batch(
            self.questions,
            [{"question_id": "q1", "answer": "A list is mutable."}, {"question_id": "q2", "answer": ""}],
        )
        self.assertEqual(len(provider.calls), 1)
        self.assertEqual(len(evaluations), 2)
        self.assertIn("temporarily unavailable", batch["summary"])

    def test_complete_pool_and_selected_questions_are_persisted_before_interview(self) -> None:
        with TemporaryDirectory() as directory:
            state = InterviewState(
                resume_path=Path("resume.txt"), jd_path=Path("job.txt"), company="Example",
                role="Python Developer", difficulty=Difficulty.INTERMEDIATE, num_questions=2,
            )
            state.question_pool = self.questions
            state.selected_questions = self.questions
            path = LocalStorage(Path(directory)).save_questions(state)
            saved = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(saved["pool_size"], 2)
        self.assertEqual(saved["selected_questions"][0]["question_id"], "q1")
        self.assertEqual(len(saved["question_pool"]), 2)


if __name__ == "__main__":
    unittest.main()
