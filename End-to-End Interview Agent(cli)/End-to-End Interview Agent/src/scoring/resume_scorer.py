"""Explicit score calculation for resume/JD matching."""

from __future__ import annotations

import re
from dataclasses import dataclass

from src.models import JobRequirements, ResumeProfile


@dataclass(frozen=True)
class ResumeScoringWeights:
    skill_match: int = 30
    jd_alignment: int = 20
    keyword_coverage: int = 15
    technical_alignment: int = 15
    project_relevance: int = 10
    experience_relevance: int = 10

    def __post_init__(self) -> None:
        if sum(self.__dict__.values()) != 100:
            raise ValueError("Resume scoring weights must total 100.")


class ResumeScorer:
    def __init__(self, weights: ResumeScoringWeights | None = None) -> None:
        self.weights = weights or ResumeScoringWeights()

    def score(self, resume: ResumeProfile, job: JobRequirements, matched: list[str]) -> dict[str, int]:
        job_skills = _normalised_set(job.skills)
        candidate_skills = _normalised_set(resume.skills)
        required = _normalised_set(job.required_skills) or job_skills
        technical_job_skills = _normalised_set(job.technical_skills) or job_skills
        project_skills = _mentioned_job_skills(" ".join(resume.projects), job_skills)
        experience_skills = _mentioned_job_skills(" ".join(resume.experience), job_skills)
        role_terms = _mentioned_job_skills(job.role, job_skills)

        raw = {
            "skill_match": _percent(set(matched), job_skills),
            "jd_alignment": _percent(candidate_skills, required),
            "keyword_coverage": _percent(candidate_skills, set(job.keywords)),
            "technical_alignment": _percent(candidate_skills, technical_job_skills),
            "project_relevance": _percent(project_skills, job_skills),
            "experience_relevance": _percent(experience_skills, job_skills),
            "role_alignment": _percent(candidate_skills, role_terms) if role_terms else 0,
        }
        weighted_total = sum(
            raw[key] * getattr(self.weights, key) / 100
            for key in (
                "skill_match", "jd_alignment", "keyword_coverage", "technical_alignment",
                "project_relevance", "experience_relevance",
            )
        )
        return {**{key: round(value) for key, value in raw.items()}, "overall_score": round(weighted_total)}

    def methodology(self) -> dict:
        return {
            "type": "deterministic evidence-based matching",
            "weights": self.weights.__dict__,
            "formula": "overall_score = sum(component_score * component_weight) / 100",
            "component_definition": (
                "Each component is the percentage of extracted JD skills also found in the specified resume area. "
                "Online mode uses LLM extraction; offline mode uses a local phrase catalog."
            ),
        }


def _percent(numerator: set[str], denominator: set[str]) -> float:
    if not denominator:
        return 0.0
    return min(100.0, 100.0 * len(numerator & denominator) / len(denominator))


def _normalised_set(skills: list[str]) -> set[str]:
    return {_normalise(skill) for skill in skills if _normalise(skill)}


def _mentioned_job_skills(text: str, job_skills: set[str]) -> set[str]:
    source = _normalise(text)
    return {skill for skill in job_skills if skill and skill in source}


def _normalise(value: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9+#.]", " ", value.lower())).strip()
