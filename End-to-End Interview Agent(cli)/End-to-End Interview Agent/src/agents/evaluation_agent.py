"""One-pass structured evaluation after the complete interview."""

from __future__ import annotations

import json
import re
from typing import Any

from src.models import InterviewQuestion
from src.offline.evaluation import evaluate as offline_evaluate
from src.providers.base import LLMProvider


class EvaluationAgent:
    def __init__(self, provider: LLMProvider, offline_mode: bool) -> None:
        self._provider = provider
        self._offline_mode = offline_mode

    def evaluate_batch(
        self,
        questions: list[InterviewQuestion],
        answers: list[dict[str, Any]],
        context: dict[str, Any] | None = None,
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        """Evaluate every stored answer with one online LLM request.

        Offline mode mirrors the result shape locally and makes no provider
        calls, so the interview flow stays the same in both modes.
        """
        pairs = _question_answer_pairs(questions, answers)
        if self._offline_mode:
            evaluations = [_offline_record(question, answer, question_id) for question, answer, question_id in pairs]
            return evaluations, _batch_summary(evaluations, "offline batch expected-concept evaluation")

        try:
            payload = self._provider.generate_json(
                _INSTRUCTIONS,
                json.dumps({
                    "candidate_context": context or {},
                    "question_answer_pairs": [
                        {
                            "question_id": question_id,
                            "question": question.text,
                            "topic": question.topic,
                            "level": question.level,
                            "grounding": question.grounding,
                            "expected_concepts": question.expected_concepts,
                            "candidate_answer": answer,
                        }
                        for question, answer, question_id in pairs
                    ],
                }, ensure_ascii=False),
                "batch_answer_evaluation", _SCHEMA,
            )
        except Exception as error:
            if not _is_rate_limited(error):
                raise
            evaluations = [_offline_record(question, answer, question_id) for question, answer, question_id in pairs]
            summary = _batch_summary(evaluations, "local batch fallback after Gemini HTTP 429")
            summary["summary"] = "Gemini evaluation was temporarily unavailable; local expected-concept evaluation was used."
            return evaluations, summary
        evaluations = _online_records(payload.get("evaluations"), pairs)
        return evaluations, _batch_summary(evaluations, "online batch structured LLM evaluation", payload)

    def evaluate(self, question: InterviewQuestion, answer: str) -> dict[str, Any]:
        """Compatibility wrapper; production interviews use ``evaluate_batch``."""
        question_id = question.question_id or "q1"
        evaluations, _ = self.evaluate_batch(
            [question], [{"question_id": question_id, "answer": answer}]
        )
        return {
            key: value for key, value in evaluations[0].items()
            if key not in {"question_id", "question", "topic", "expected_concepts"}
        }


def _question_answer_pairs(
    questions: list[InterviewQuestion], answers: list[dict[str, Any]]
) -> list[tuple[InterviewQuestion, str, str]]:
    answer_by_id = {
        str(item.get("question_id")): str(item.get("answer", ""))
        for item in answers if isinstance(item, dict) and item.get("question_id")
    }
    pairs = []
    for index, question in enumerate(questions, start=1):
        question_id = question.question_id or f"q{index}"
        # Index fallback supports results from an older run without IDs.
        answer = answer_by_id.get(question_id)
        if answer is None and index <= len(answers) and isinstance(answers[index - 1], dict):
            answer = str(answers[index - 1].get("answer", ""))
        pairs.append((question, answer or "", question_id))
    return pairs


def _offline_record(question: InterviewQuestion, answer: str, question_id: str) -> dict[str, Any]:
    result = offline_evaluate(question, answer)
    result.update({
        "question_id": question_id,
        "question": question.text,
        "topic": question.topic,
        "expected_concepts": question.expected_concepts,
        "feedback": _offline_feedback(result),
        "evaluation_method": "offline batch expected-concept evaluation",
    })
    return result


def _online_records(
    raw_items: Any,
    pairs: list[tuple[InterviewQuestion, str, str]],
) -> list[dict[str, Any]]:
    by_id = {
        str(item.get("question_id")): item
        for item in raw_items if isinstance(item, dict) and item.get("question_id")
    } if isinstance(raw_items, list) else {}
    positional = [item for item in raw_items if isinstance(item, dict)] if isinstance(raw_items, list) else []
    records = []
    for index, (question, _answer, question_id) in enumerate(pairs):
        raw = by_id.get(question_id, positional[index] if index < len(positional) else {})
        records.append({
            "question_id": question_id,
            "question": question.text,
            "topic": question.topic,
            "expected_concepts": question.expected_concepts,
            "score": _score(raw.get("score")),
            "correctness": _score(raw.get("correctness")),
            "completeness": _score(raw.get("completeness")),
            "depth": _score(raw.get("depth")),
            "reasoning": _score(raw.get("reasoning")),
            "clarity": _score(raw.get("clarity")),
            "feedback": _text(raw.get("feedback")) or "No structured feedback was returned for this answer.",
            "strengths": _strings(raw.get("strengths")),
            "missing_concepts": _strings(raw.get("missing_concepts")),
            "topics_to_prepare": _strings(raw.get("topics_to_prepare")),
            "evaluation_method": "online batch structured LLM evaluation",
        })
    return records


def _batch_summary(
    evaluations: list[dict[str, Any]], method: str, payload: dict[str, Any] | None = None
) -> dict[str, Any]:
    payload = payload or {}
    calculated = round(sum(item["score"] for item in evaluations) / len(evaluations), 1) if evaluations else 0.0
    return {
        "overall_score": _score_decimal(payload.get("overall_score"), calculated),
        "strong_topics": _strings(payload.get("strong_topics")) or _topics_by_score(evaluations, minimum=7),
        "weak_topics": _strings(payload.get("weak_topics")) or _topics_by_score(evaluations, maximum=5),
        "preparation_topics": _strings(payload.get("preparation_topics")) or _preparation_topics(evaluations),
        "summary": _text(payload.get("summary")) or "All answers were evaluated after the interview completed.",
        "evaluation_method": method,
    }


def _topics_by_score(
    evaluations: list[dict[str, Any]], minimum: int | None = None, maximum: int | None = None
) -> list[str]:
    topics: dict[str, list[int]] = {}
    for item in evaluations:
        topics.setdefault(item["topic"], []).append(item["score"])
    selected = []
    for topic, scores in topics.items():
        average = sum(scores) / len(scores)
        if (minimum is not None and average >= minimum) or (maximum is not None and average <= maximum):
            selected.append(topic)
    return selected


def _preparation_topics(evaluations: list[dict[str, Any]]) -> list[str]:
    topics = []
    for item in evaluations:
        topics.extend(item.get("topics_to_prepare", []))
        if item["score"] < 6:
            topics.append(item["topic"])
    return list(dict.fromkeys(topics))


def _offline_feedback(result: dict[str, Any]) -> str:
    if result["score"] >= 8:
        return "Strong answer with good coverage of the expected concepts."
    if result["score"] >= 6:
        return "Mostly correct answer; add the missing concepts for a more complete explanation."
    return "Review the missing concepts and explain how they apply to the question."


def _score(value: Any) -> int:
    return max(0, min(10, round(float(value)))) if isinstance(value, (int, float)) else 0


def _score_decimal(value: Any, fallback: float) -> float:
    return max(0.0, min(10.0, round(float(value), 1))) if isinstance(value, (int, float)) else fallback


def _strings(value: Any) -> list[str]:
    return list(dict.fromkeys(str(item).strip() for item in value if isinstance(item, str) and item.strip())) if isinstance(value, list) else []


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _is_rate_limited(error: Exception) -> bool:
    current: BaseException | None = error
    while current is not None:
        if getattr(current, "code", None) == 429 or re.search(r"\bHTTP\s*429\b", str(current), re.I):
            return True
        current = current.__cause__
    return False


_INSTRUCTIONS = """Evaluate every question-answer pair in one batch. Judge each answer only against that question's expected concepts and wording; accept valid equivalent terminology. Do not expect advanced concepts not requested by that question. Use the complete 0-10 scale: 0-1 no meaningful answer, 2-3 very limited or substantially incorrect, 4-5 partial with important gaps, 6-7 mostly correct with minor gaps, 8-9 strong and clear, 10 complete and well-reasoned. Do not award a high score merely for keywords. Return exactly one evaluation for every supplied question_id, in the same order, plus a concise overall summary and topic-level preparation guidance."""
_STRING_ARRAY = {"type": "array", "items": {"type": "string"}}
_EVALUATION_ITEM = {"type": "object", "additionalProperties": False, "properties": {
    "question_id": {"type": "string"}, "score": {"type": "number"},
    "correctness": {"type": "number"}, "completeness": {"type": "number"}, "depth": {"type": "number"},
    "reasoning": {"type": "number"}, "clarity": {"type": "number"}, "feedback": {"type": "string"},
    "strengths": _STRING_ARRAY, "missing_concepts": _STRING_ARRAY, "topics_to_prepare": _STRING_ARRAY,
}, "required": ["question_id", "score", "correctness", "completeness", "depth", "reasoning", "clarity", "feedback", "strengths", "missing_concepts", "topics_to_prepare"]}
_SCHEMA = {"type": "object", "additionalProperties": False, "properties": {
    "evaluations": {"type": "array", "items": _EVALUATION_ITEM}, "overall_score": {"type": "number"},
    "strong_topics": _STRING_ARRAY, "weak_topics": _STRING_ARRAY,
    "preparation_topics": _STRING_ARRAY, "summary": {"type": "string"},
}, "required": ["evaluations", "overall_score", "strong_topics", "weak_topics", "preparation_topics", "summary"]}
