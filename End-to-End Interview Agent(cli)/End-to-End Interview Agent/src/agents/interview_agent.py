"""CLI interview runner that collects answers without making LLM calls."""

from __future__ import annotations

from collections.abc import Callable

from src.agents.evaluation_agent import EvaluationAgent
from src.models import InterviewQuestion


class InterviewAgent:
    # ``evaluator`` is accepted only for source compatibility with callers of
    # the earlier design. It is intentionally never invoked from this loop.
    def __init__(self, evaluator: EvaluationAgent | None = None) -> None:
        self._legacy_evaluator = evaluator

    def conduct(
        self, questions: list[InterviewQuestion], answer_provider: Callable[[int], str]
    ) -> list[dict]:
        answers: list[dict] = []
        print("\n--- Mock Interview ---")
        for index, question in enumerate(questions, start=1):
            print(f"\nINTERVIEWER ({index}/{len(questions)}): {question.text}")
            answer = answer_provider(index - 1)
            answers.append({
                "question_id": question.question_id or f"q{index}",
                "question": question.text,
                "topic": question.topic,
                "answer": answer,
            })
        return answers
