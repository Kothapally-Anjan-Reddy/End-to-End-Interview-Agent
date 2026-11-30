"""Source-backed online interview research and offline question generation."""

from __future__ import annotations

import json
import re
from typing import Any

from src.models import Difficulty, InterviewQuestion, JobRequirements, ResumeProfile
from src.offline.question_bank import fallback_questions
from src.providers.base import LLMProvider


class ResearchAgent:
    def __init__(self, provider: LLMProvider, offline_mode: bool) -> None:
        self._provider = provider
        self._offline_mode = offline_mode

    def research(
        self, company: str, role: str, difficulty: Difficulty, job: JobRequirements, requested_count: int,
        resume: ResumeProfile | None = None,
    ) -> tuple[list[dict[str, Any]], list[InterviewQuestion]]:
        if self._offline_mode:
            questions = fallback_questions(company, role, difficulty, job.skills, _pool_target(requested_count))
            questions = _deduplicate_questions(_resume_questions(resume, company, role, difficulty) + questions)
            return ([{
                "mode": "offline", "note": "Offline question bank used. No public web research was performed.",
                "technical_topics": list(dict.fromkeys(job.skills + job.keywords)),
                "coverage": _RESEARCH_COVERAGE,
            }], questions)

        pool_target = _pool_target(requested_count)
        prompt = json.dumps({
            "company": company, "role": role, "difficulty": difficulty.value,
            "job_skills": job.skills, "required_skills": job.required_skills,
            "preferred_skills": job.preferred_skills, "technical_skills": job.technical_skills,
            "job_keywords": job.keywords, "resume_context": _resume_context(resume),
            "question_count": pool_target,
        }, ensure_ascii=False)
        online_research_unavailable = False
        partial_sources: list[dict[str, Any]] = []
        try:
            payload, sources = self._provider.web_research_json(
                _WEB_RESEARCH_INSTRUCTIONS, prompt, "web_interview_research", _RESEARCH_SCHEMA
            )
        except Exception as error:
            if not _is_web_research_rate_limited(error):
                raise
            # Search grounding has a separate quota. Continue with the normal
            # structured question generator, but never imply web sources exist.
            online_research_unavailable = True
            partial_sources = _partial_sources(error)
            payload, sources = {"summary": ""}, []

        source_index = {item["url"]: item for item in sources if isinstance(item, dict) and item.get("url")}
        questions = _resume_questions(resume, company, role, difficulty) + self._questions_from_payload(
            payload.get("questions"), company, role, difficulty, source_index
        )
        questions = _deduplicate_questions(questions)
        if len(questions) < pool_target:
            generation_count = pool_target - len(questions)
            if online_research_unavailable:
                # Request a small surplus because duplicates are removed below.
                generation_count = max(pool_target, generation_count)
            generated = self._provider.generate_json(
                _QUESTION_GENERATION_INSTRUCTIONS,
                json.dumps({
                    "company": company,
                    "role": role,
                    "difficulty": difficulty.value,
                    "skills": job.skills,
                    "required_skills": job.required_skills,
                    "preferred_skills": job.preferred_skills,
                    "technical_skills": job.technical_skills,
                    "keywords": job.keywords,
                    "resume_context": _resume_context(resume),
                    "count": generation_count,
                }, ensure_ascii=False),
                "jd_tailored_questions", _QUESTION_SCHEMA,
            )
            generated_questions = self._questions_from_payload(
                generated.get("questions"), company, role, difficulty, source_index,
                fallback_source="llm_generated_fallback" if online_research_unavailable else "generated_from_researched_topic",
            )
            questions = _deduplicate_questions(questions + generated_questions)
        if len(questions) < requested_count:
            raise RuntimeError("Online research could not prepare enough questions. Try again or choose fewer questions.")
        recorded_sources = _annotate_source_topics(partial_sources or sources, questions)
        research = ([{
            "mode": "online_partially_available" if recorded_sources else "online_unavailable",
            "summary": "Online interview research was unavailable because the web research quota was temporarily exhausted.",
            "reason": "Google Search grounding quota/rate limit reached",
            "sources": recorded_sources, "source_count": len(recorded_sources),
            "technical_topics": _strings(payload.get("technical_topics")) or list(dict.fromkeys(job.skills + job.keywords)),
            "coverage": _RESEARCH_COVERAGE,
        }] if online_research_unavailable else [{
            "mode": "online", "summary": str(payload.get("summary", "")),
            "sources": recorded_sources, "source_count": len(recorded_sources),
            "technical_topics": _strings(payload.get("technical_topics")) or list(dict.fromkeys(job.skills + job.keywords)),
            "coverage": _RESEARCH_COVERAGE,
        }])
        return research, questions

    @staticmethod
    def _questions_from_payload(
        items: Any, company: str, role: str, difficulty: Difficulty, source_index: dict[str, dict[str, str]],
        fallback_source: str = "LLM-generated from the job description",
    ) -> list[InterviewQuestion]:
        questions = []
        for item in items if isinstance(items, list) else []:
            if not isinstance(item, dict) or not isinstance(item.get("text"), str) or not item["text"].strip():
                continue
            source_url = str(item.get("source_url", "")).strip()
            source = source_index.get(source_url, {}).get("title", fallback_source)
            grounding = _strings(item.get("grounding"))
            if not grounding:
                grounding = (["public research source"] if source_url in source_index else ["job description and role requirements"])
            questions.append(InterviewQuestion(
                text=item["text"].strip(), company=company, role=role,
                topic=str(item.get("topic", "general")).strip() or "general",
                subtopic=str(item.get("subtopic", "general")).strip() or "general",
                difficulty=difficulty, question_type=str(item.get("question_type", "conceptual")).strip() or "conceptual",
                source=source, source_url=source_url if source_url in source_index else None,
                confidence=str(item.get("confidence", "MEDIUM")).upper(),
                expected_concepts=_strings(item.get("expected_concepts")),
                level=_question_level(item.get("level"), difficulty),
                grounding=grounding,
            ))
        return _deduplicate_questions(questions)


def _strings(value: Any) -> list[str]:
    return list(dict.fromkeys(str(item).strip() for item in value if isinstance(item, str) and item.strip())) if isinstance(value, list) else []


def _pool_target(requested_count: int) -> int:
    """Build enough alternatives for useful diversity without extra searches."""
    return {5: 20, 10: 25, 15: 30}.get(requested_count, requested_count)


def _deduplicate_questions(questions: list[InterviewQuestion]) -> list[InterviewQuestion]:
    seen, unique = set(), []
    for question in questions:
        key = re.sub(r"\W+", "", question.text.lower())
        if key and key not in seen:
            seen.add(key)
            unique.append(question)
    return unique


def _resume_context(resume: ResumeProfile | None) -> dict[str, list[str]]:
    if resume is None:
        return {}
    return {
        "skills": resume.skills,
        "projects": resume.projects,
        "experience": resume.experience,
        "education": resume.education,
        "achievements": resume.achievements,
    }


def _resume_questions(
    resume: ResumeProfile | None, company: str, role: str, difficulty: Difficulty
) -> list[InterviewQuestion]:
    if resume is None:
        return []
    evidence = list(dict.fromkeys(resume.projects + resume.experience))[:2]
    level = "Easy" if difficulty == Difficulty.BEGINNER else "Medium"
    return [
        InterviewQuestion(
            text=(
                f"Walk me through this item from your resume: '{item}'. "
                "What problem did it address, and what was your contribution?"
            ),
            company=company, role=role, topic="resume_project", subtopic="resume evidence",
            difficulty=difficulty, question_type="resume_project", source="resume", source_url=None,
            confidence="HIGH", expected_concepts=[item, "problem", "contribution"], level=level,
            grounding=["resume project or experience"],
        )
        for item in evidence if item.strip()
    ]


def _question_level(value: Any, difficulty: Difficulty) -> str:
    level = str(value).strip().title()
    if level in {"Easy", "Medium", "Advanced"}:
        return level
    return {Difficulty.BEGINNER: "Easy", Difficulty.INTERMEDIATE: "Medium", Difficulty.ADVANCED: "Advanced"}[difficulty]


def _is_web_research_rate_limited(error: Exception) -> bool:
    """Only make the research fallback available for a Gemini HTTP 429 error."""
    current: BaseException | None = error
    while current is not None:
        if getattr(current, "code", None) == 429 or re.search(r"\bHTTP\s*429\b", str(current), re.I):
            return True
        current = current.__cause__
    return False


def _partial_sources(error: Exception) -> list[dict[str, Any]]:
    """Keep sources returned before a later structured-extraction 429."""
    current: BaseException | None = error
    while current is not None:
        value = getattr(current, "partial_sources", None)
        if isinstance(value, list):
            return [item for item in value if isinstance(item, dict) and item.get("url")]
        current = current.__cause__
    return []


def _annotate_source_topics(
    sources: list[dict[str, Any]], questions: list[InterviewQuestion]
) -> list[dict[str, Any]]:
    """Persist only verified URLs, plus topics that actually used each source."""
    topics_by_url: dict[str, list[str]] = {}
    for question in questions:
        if question.source_url:
            topics_by_url.setdefault(question.source_url, []).append(question.topic)
    annotated = []
    for source in sources:
        url = source.get("url")
        if not isinstance(url, str) or not url:
            continue
        item = {"url": url, "title": str(source.get("title") or url)}
        topics = list(dict.fromkeys(topics_by_url.get(url, [])))
        if topics:
            item["topics"] = topics
        annotated.append(item)
    return annotated


_RESEARCH_COVERAGE = ["company", "role", "job_description", "public_interview_material", "resume"]
_WEB_RESEARCH_INSTRUCTIONS = """Use one comprehensive Google Search grounded research phase. Cover public company interview experiences and engineering context, role expectations, explicitly supplied job-description technologies and responsibilities, and reputable public interview-preparation material. Identify related technical concepts directly implied by the supplied JD topics, not unrelated technologies. Use the supplied resume only to tailor questions to stated candidate evidence. Return a broad, balanced candidate pool (the requested count is a pool target, not the final interview length): include JD-specific, resume/project, role/company when sourced, core-fundamental, related-concept, and practical application questions. Do not let resume questions dominate. Never invent company facts, interview experiences, or URLs. For a sourced question, put only an exact returned source URL in source_url. Each question must include grounding that states whether it comes from the resume, job description, role, company/public source, researched topic, or a relevant core fundamental. Assign level Easy, Medium, or Advanced; Beginner prompts should focus mostly on fundamentals and simple application."""
_QUESTION_GENERATION_INSTRUCTIONS = """Generate a diverse, technically relevant candidate question pool grounded only in the supplied company, role, job requirements, resume context, and related concepts directly implied by the supplied skills. Do not introduce unsupported technologies. Do not invent web sources; leave source_url empty. Include expected concepts, a grounding reason, and level Easy, Medium, or Advanced. Balance JD-specific, core technical, related technical concept, practical application, and a limited number of resume/project questions. Include resume/project questions only when that specific resume evidence is supplied, and prioritize stated JD skills. Beginner questions must focus on fundamentals, simple applications, and stated resume/JD evidence."""
_QUESTION_ITEM = {"type": "object", "additionalProperties": False, "properties": {
    "text": {"type": "string"}, "topic": {"type": "string"}, "subtopic": {"type": "string"}, "question_type": {"type": "string"},
    "confidence": {"type": "string", "enum": ["HIGH", "MEDIUM", "LOW"]}, "source_url": {"type": "string"},
    "expected_concepts": {"type": "array", "items": {"type": "string"}}, "level": {"type": "string", "enum": ["Easy", "Medium", "Advanced"]},
    "grounding": {"type": "array", "items": {"type": "string"}},
}, "required": ["text", "topic", "subtopic", "question_type", "confidence", "source_url", "expected_concepts", "level", "grounding"]}
_RESEARCH_SCHEMA = {"type": "object", "additionalProperties": False, "properties": {
    "summary": {"type": "string"}, "technical_topics": {"type": "array", "items": {"type": "string"}},
    "questions": {"type": "array", "items": _QUESTION_ITEM},
}, "required": ["summary", "technical_topics", "questions"]}
_QUESTION_SCHEMA = {"type": "object", "additionalProperties": False, "properties": {"questions": {"type": "array", "items": _QUESTION_ITEM}}, "required": ["questions"]}
