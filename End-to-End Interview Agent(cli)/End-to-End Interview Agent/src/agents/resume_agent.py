"""Resume/JD agent with online structured extraction and an offline fallback."""

from __future__ import annotations

import json
import re
from typing import Any

from src.models import JobRequirements, ResumeProfile
from src.offline.skill_catalog import categories_for, find_skill_mentions, find_skills, technical_skills
from src.offline.structure import first_nonempty_line, split_sections
from src.providers.base import LLMProvider
from src.scoring.resume_scorer import ResumeScorer


class ResumeAgent:
    def __init__(self, provider: LLMProvider, offline_mode: bool) -> None:
        self._provider = provider
        self._offline_mode = offline_mode
        self._scorer = ResumeScorer()

    def extract_resume(self, text: str) -> ResumeProfile:
        if self._offline_mode:
            return self._extract_resume_offline(text)
        payload = self._provider.generate_json(
            _RESUME_EXTRACTION_INSTRUCTIONS,
            f"Extract facts from this resume.\n\nRESUME:\n{_limit(text)}",
            "resume_profile", _RESUME_SCHEMA,
        )
        return ResumeProfile(
            name=_text_or_none(payload.get("name")), contacts=_strings(payload.get("contacts")),
            sections={}, skills=_strings(payload.get("skills")),
            programming_languages=_strings(payload.get("programming_languages")), frameworks=_strings(payload.get("frameworks")),
            databases=_strings(payload.get("databases")), tools=_strings(payload.get("tools")),
            projects=_strings(payload.get("projects")), experience=_strings(payload.get("experience")),
            education=_strings(payload.get("education")), certifications=_strings(payload.get("certifications")),
            achievements=_strings(payload.get("achievements")),
        )

    def extract_job_requirements(self, text: str, role: str) -> JobRequirements:
        if self._offline_mode:
            return self._extract_job_offline(text, role)
        payload = self._provider.generate_json(
            _JOB_EXTRACTION_INSTRUCTIONS,
            f"Target role: {role}\n\nJOB DESCRIPTION:\n{_limit(text)}",
            "job_requirements", _JOB_SCHEMA,
        )
        return JobRequirements(
            role=role, skills=_strings(payload.get("skills")),
            required_skills=_strings(payload.get("required_skills")),
            preferred_skills=_strings(payload.get("preferred_skills")),
            technical_skills=_strings(payload.get("technical_skills")),
            keywords=_strings(payload.get("keywords")),
        )

    def analyze(self, resume: ResumeProfile, job: JobRequirements) -> dict[str, Any]:
        candidate_skills = _normalised_map(resume.skills)
        job_skills = _normalised_map(job.skills)
        matched_keys = sorted(set(candidate_skills) & set(job_skills))
        matched = [job_skills[key] for key in matched_keys]
        missing = sorted(value for key, value in job_skills.items() if key not in candidate_skills)
        irrelevant = sorted(value for key, value in candidate_skills.items() if key not in job_skills)
        scores = self._scorer.score(resume, job, matched)
        evidence = {
            "matched_skills": matched, "missing_relevant_skills": missing,
            "irrelevant_skills": irrelevant, "projects": resume.projects,
            "experience": resume.experience,
        }
        narrative = self._offline_narrative(resume, matched, missing, irrelevant)
        if not self._offline_mode:
            narrative = self._provider.generate_json(
                _ANALYSIS_INSTRUCTIONS,
                f"RESUME FACTS:\n{json.dumps(evidence, ensure_ascii=False)}\n\nGenerate evidence-based analysis.",
                "resume_narrative", _ANALYSIS_SCHEMA,
            )
        return {
            "methodology": self._scorer.methodology(), "scores": scores,
            "matched_skills": matched, "missing_relevant_skills": missing,
            "irrelevant_skills": irrelevant,
            "strengths": _strings(narrative.get("strengths")),
            "weaknesses": _strings(narrative.get("weaknesses")),
            "project_relevance": _section_evidence(resume.projects, matched),
            "experience_relevance": _section_evidence(resume.experience, matched),
            "recommendations": _recommendations_from(narrative),
            "extraction_note": (
                "Online mode used structured LLM extraction from the supplied documents. "
                "A missing skill means it was not found in the supplied resume, not that the candidate lacks it."
                if not self._offline_mode else
                "Offline mode uses a fixed local skill catalog. An absent skill may not be in that catalog."
            ),
        }

    @staticmethod
    def _extract_resume_offline(text: str) -> ResumeProfile:
        sections = split_sections(text)
        skills = find_skills(text)
        return ResumeProfile(
            name=first_nonempty_line(text), contacts=_find_contacts(text), sections=sections, skills=skills,
            programming_languages=categories_for(skills, "programming_languages"), frameworks=categories_for(skills, "frameworks"),
            databases=categories_for(skills, "databases"), tools=categories_for(skills, "tools"),
            projects=_section_lines(sections, "projects"), experience=_section_lines(sections, "experience"),
            education=_section_lines(sections, "education"), certifications=_section_lines(sections, "certifications"),
            achievements=_section_lines(sections, "achievements"),
        )

    @staticmethod
    def _extract_job_offline(text: str, role: str) -> JobRequirements:
        skills = find_skills(text)
        required, preferred = [], []
        for skill in skills:
            mentions = find_skill_mentions(text, skill)
            (preferred if any(_has_preferred_signal(item) for item in mentions) else required).append(skill)
        return JobRequirements(role, skills, required, preferred, technical_skills(skills), list(dict.fromkeys(skills + find_skills(role))))

    @staticmethod
    def _offline_narrative(resume: ResumeProfile, matched: list[str], missing: list[str], irrelevant: list[str]) -> dict[str, Any]:
        strengths = ["Resume explicitly mentions job-relevant skills: " + ", ".join(matched) + "."] if matched else []
        if resume.projects:
            strengths.append("Resume includes project evidence that can be tailored to the role.")
        weaknesses = (["JD skills not detected in the resume: " + ", ".join(missing) + "."] if missing else [])
        if not resume.experience:
            weaknesses.append("No experience section was detected.")
        recommendations = [{"support": "SUPPORTED_BY_RESUME", "recommendation": "Place matched skills near the top and connect each to factual project evidence."}]
        recommendations.extend({"support": "NOT_SUPPORTED", "recommendation": f"Do not add '{skill}' unless the candidate can provide factual evidence."} for skill in missing)
        if irrelevant:
            recommendations.append({"support": "SUPPORTED_BY_RESUME", "recommendation": "Move less relevant skills to a short secondary-skills section."})
        return {"strengths": strengths, "weaknesses": weaknesses, "recommendations": recommendations}


def _find_contacts(text: str) -> list[str]:
    return list(dict.fromkeys(re.findall(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", text)))


def _section_lines(sections: dict[str, str], name: str) -> list[str]:
    return [line.strip(" -•\t") for line in sections.get(name, "").splitlines() if line.strip()]


def _has_preferred_signal(value: str) -> bool:
    return any(signal in value.lower() for signal in ("preferred", "nice to have", "bonus", "plus"))


def _normalised_map(skills: list[str]) -> dict[str, str]:
    return {re.sub(r"\s+", " ", skill.lower()).strip(): skill for skill in skills if skill.strip()}


def _section_evidence(lines: list[str], matched: list[str]) -> dict[str, list[str]]:
    text = " ".join(lines).lower()
    return {"evidence": [skill for skill in matched if skill.lower() in text]}


def _recommendations_from(payload: dict[str, Any]) -> list[dict[str, str]]:
    return [
        {"support": str(item.get("support", "NOT_SUPPORTED")), "recommendation": str(item.get("recommendation", ""))}
        for item in payload.get("recommendations", []) if isinstance(item, dict)
    ]


def _strings(value: Any) -> list[str]:
    return list(dict.fromkeys(str(item).strip() for item in value if isinstance(item, str) and item.strip())) if isinstance(value, list) else []


def _string_map(value: Any) -> dict[str, str]:
    return {str(key): str(item) for key, item in value.items() if isinstance(item, str)} if isinstance(value, dict) else {}


def _text_or_none(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _limit(value: str) -> str:
    return value[:60_000]


_RESUME_EXTRACTION_INSTRUCTIONS = "Extract only facts stated in the resume. Do not infer qualifications, dates, employers, skills, projects, or achievements. Return canonical skill names where possible."
_JOB_EXTRACTION_INSTRUCTIONS = "Extract only requirements stated in the job description. Separate required from preferred skills. Include technical skills as a subset of skills. Do not add assumed requirements."
_ANALYSIS_INSTRUCTIONS = "Use only the supplied resume facts and evidence. Do not invent qualifications. Each recommendation must label its support as SUPPORTED_BY_RESUME, PARTIALLY_SUPPORTED, or NOT_SUPPORTED."
_STRING_ARRAY = {"type": "array", "items": {"type": "string"}}
_RESUME_SCHEMA = {"type": "object", "additionalProperties": False, "properties": {
    "name": {"type": "string"}, "contacts": _STRING_ARRAY,
    "skills": _STRING_ARRAY, "programming_languages": _STRING_ARRAY, "frameworks": _STRING_ARRAY, "databases": _STRING_ARRAY,
    "tools": _STRING_ARRAY, "projects": _STRING_ARRAY, "experience": _STRING_ARRAY, "education": _STRING_ARRAY,
    "certifications": _STRING_ARRAY, "achievements": _STRING_ARRAY,
}, "required": ["name", "contacts", "skills", "programming_languages", "frameworks", "databases", "tools", "projects", "experience", "education", "certifications", "achievements"]}
_JOB_SCHEMA = {"type": "object", "additionalProperties": False, "properties": {
    "skills": _STRING_ARRAY, "required_skills": _STRING_ARRAY, "preferred_skills": _STRING_ARRAY,
    "technical_skills": _STRING_ARRAY, "keywords": _STRING_ARRAY,
}, "required": ["skills", "required_skills", "preferred_skills", "technical_skills", "keywords"]}
_ANALYSIS_SCHEMA = {"type": "object", "additionalProperties": False, "properties": {
    "strengths": _STRING_ARRAY, "weaknesses": _STRING_ARRAY,
    "recommendations": {"type": "array", "items": {"type": "object", "additionalProperties": False, "properties": {
        "support": {"type": "string", "enum": ["SUPPORTED_BY_RESUME", "PARTIALLY_SUPPORTED", "NOT_SUPPORTED"]}, "recommendation": {"type": "string"},
    }, "required": ["support", "recommendation"]}},
}, "required": ["strengths", "weaknesses", "recommendations"]}
