"""Typed data exchanged by agents. Keep workflow state structured and serializable."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from pathlib import Path
from typing import Any
from uuid import uuid4


class Difficulty(str, Enum):
    BEGINNER = "Beginner"
    INTERMEDIATE = "Intermediate"
    ADVANCED = "Advanced"


@dataclass
class ParsedDocument:
    source_path: str
    file_type: str
    text: str
    character_count: int

    def summary(self) -> dict[str, Any]:
        """Persist metadata rather than duplicating source document text in intake output."""
        return {
            "source_path": self.source_path,
            "file_type": self.file_type,
            "character_count": self.character_count,
        }


@dataclass
class ResumeProfile:
    """Facts extracted from a resume; no inferred qualifications are stored here."""

    name: str | None
    contacts: list[str]
    sections: dict[str, str]
    skills: list[str]
    programming_languages: list[str]
    frameworks: list[str]
    databases: list[str]
    tools: list[str]
    projects: list[str]
    experience: list[str]
    education: list[str]
    certifications: list[str]
    achievements: list[str]


@dataclass
class JobRequirements:
    role: str
    skills: list[str]
    required_skills: list[str]
    preferred_skills: list[str]
    technical_skills: list[str]
    keywords: list[str]


@dataclass
class ImprovedResume:
    """A reordered presentation of resume facts, never a new qualification."""

    content: str
    included_sections: list[str]


@dataclass
class UserProfile:
    user_id: str
    display_name: str
    created_at: str
    updated_at: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "user_id": self.user_id,
            "display_name": self.display_name,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


@dataclass
class CompanyRecord:
    company_id: str
    user_id: str
    display_name: str
    normalized_name: str
    total_interviews: int
    created_at: str
    updated_at: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "company_id": self.company_id,
            "user_id": self.user_id,
            "display_name": self.display_name,
            "normalized_name": self.normalized_name,
            "total_interviews": self.total_interviews,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


@dataclass
class InterviewMetadata:
    interview_id: str
    user_id: str
    company_id: str
    company: str
    interview_number: int
    role: str
    difficulty: str
    question_count: int
    created_at: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "interview_id": self.interview_id,
            "user_id": self.user_id,
            "company_id": self.company_id,
            "company": self.company,
            "interview_number": self.interview_number,
            "role": self.role,
            "difficulty": self.difficulty,
            "question_count": self.question_count,
            "created_at": self.created_at,
        }


@dataclass
class InterviewQuestion:
    text: str
    company: str
    role: str
    topic: str
    subtopic: str
    difficulty: Difficulty
    question_type: str
    source: str
    source_url: str | None
    confidence: str
    expected_concepts: list[str]
    level: str = "Medium"
    grounding: list[str] = field(default_factory=list)
    question_id: str = ""
    number: int = 1

    def to_dict(self) -> dict[str, Any]:
        return {
            "number": self.number,
            "question_id": self.question_id,
            "question_text": self.text,
            "company": self.company,
            "role": self.role,
            "topic": self.topic,
            "subtopic": self.subtopic,
            "difficulty": self.difficulty.value,
            "question_type": self.question_type,
            "source": self.source,
            "source_url": self.source_url,
            "confidence": self.confidence,
            "expected_concepts": self.expected_concepts,
            "level": self.level,
            "grounding": self.grounding,
        }


@dataclass
class InterviewState:
    resume_path: Path
    jd_path: Path
    company: str
    role: str
    difficulty: Difficulty
    num_questions: int
    user_profile: UserProfile | None = None
    company_record: CompanyRecord | None = None
    interview_number: int = 1
    interview_id: str = field(default_factory=lambda: f"int_{uuid4().hex[:12]}")
    run_id: str = field(default_factory=lambda: uuid4().hex[:12])
    created_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    parsed_resume: ParsedDocument | None = None
    parsed_jd: ParsedDocument | None = None
    resume_profile: ResumeProfile | None = None
    job_requirements: JobRequirements | None = None
    improved_resume: ImprovedResume | None = None
    improved_resume_path: str | None = None
    resume_analysis: dict[str, Any] | None = None
    research_results: list[dict[str, Any]] = field(default_factory=list)
    research_context: dict[str, Any] = field(default_factory=dict)
    question_pool: list[InterviewQuestion] = field(default_factory=list)
    selected_questions: list[InterviewQuestion] = field(default_factory=list)
    answers: list[dict[str, Any]] = field(default_factory=list)
    evaluations: list[dict[str, Any]] = field(default_factory=list)
    batch_evaluation: dict[str, Any] = field(default_factory=dict)
    final_report: dict[str, Any] | None = None
    previous_history: list[dict[str, Any]] = field(default_factory=list)
    historical_comparison: dict[str, Any] | None = None
    overall_score_record: dict[str, Any] | None = None

    def intake_record(self) -> dict[str, Any]:
        return {
            "interview_id": self.interview_id,
            "run_id": self.run_id,
            "user_id": self.user_profile.user_id if self.user_profile else "usr_default",
            "user": self.user_profile.display_name if self.user_profile else "Default User",
            "company_id": self.company_record.company_id if self.company_record else "cmp_default",
            "company": self.company,
            "interview_number": self.interview_number,
            "role": self.role,
            "difficulty": self.difficulty.value,
            "question_count": self.num_questions,
            "num_questions": self.num_questions,
            "created_at": self.created_at.isoformat(),
            "resume": self.parsed_resume.summary() if self.parsed_resume else None,
            "job_description": self.parsed_jd.summary() if self.parsed_jd else None,
        }

