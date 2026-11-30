"""Deterministic answer evaluator used only by offline mode."""

from __future__ import annotations

import re

from src.models import InterviewQuestion


_ALIASES = {"mutability": ("mutable", "immutable", "mutability"), "unmatched": ("unmatched", "all rows", "no match", "without match"), "validation": ("validation", "validate", "validating"), "isolated": ("isolated", "isolate", "isolation")}


def evaluate(question: InterviewQuestion, answer: str) -> dict:
    lowered = answer.lower()
    matched = [term for term in question.expected_concepts if any(alias in lowered for alias in _ALIASES.get(term.lower(), (term.lower(),)))]
    missing = [term for term in question.expected_concepts if term not in matched]
    coverage = len(matched) / len(question.expected_concepts) if question.expected_concepts else 0.0
    words = re.findall(r"\w+", answer)
    score = round((round(10 * coverage) * .65) + (min(10, round(3 + len(words) / 15)) * .15) + ((7 if any(marker in lowered for marker in ("because", "therefore", "for example")) else 4) * .1) + ((8 if len(words) >= 12 else 5) * .1)) if answer.strip() else 0
    return {"score": score, "correctness": round(10 * coverage), "completeness": round(10 * coverage), "depth": min(10, round(3 + len(words) / 15)) if answer.strip() else 0, "reasoning": 7 if any(marker in lowered for marker in ("because", "therefore", "for example")) else (4 if answer.strip() else 0), "clarity": 8 if len(words) >= 12 else (5 if answer.strip() else 0), "strengths": [f"Mentioned: {', '.join(matched)}."] if matched else [], "missing_concepts": missing, "topics_to_prepare": [question.topic] if score < 6 else [], "evaluation_method": "offline expected-concept coverage and answer-structure heuristics"}
