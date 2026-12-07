"""Validates that improved resume preserves all original facts without loss or hallucination."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from src.models import ResumeProfile
from src.offline.skill_catalog import find_skills, _has


@dataclass
class ValidationResult:
    is_valid: bool
    missing_skills: list[str] = field(default_factory=list)
    missing_projects: list[str] = field(default_factory=list)
    missing_education: list[str] = field(default_factory=list)
    missing_experience: list[str] = field(default_factory=list)
    missing_certifications: list[str] = field(default_factory=list)
    repaired: bool = False
    repaired_skills: list[str] = field(default_factory=list)
    repaired_content: str | None = None
    error_message: str = ""


class ResumeValidator:
    def validate_and_repair(
        self,
        raw_text: str,
        profile: ResumeProfile | None,
        improved_content: str,
    ) -> tuple[ValidationResult, str]:
        """Validate improved resume content against raw resume and profile.
        If skills are missing, deterministically repairs them by adding them to the skills section.
        """
        result = self.validate(raw_text, profile, improved_content)
        if result.is_valid:
            return result, improved_content

        # Attempt deterministic repair for missing skills
        if result.missing_skills:
            repaired_content = self.deterministic_repair(improved_content, result.missing_skills)
            second_result = self.validate(raw_text, profile, repaired_content)
            second_result.repaired = True
            second_result.repaired_skills = result.missing_skills
            second_result.repaired_content = repaired_content
            return second_result, repaired_content

        return result, improved_content

    def validate(
        self,
        raw_text: str,
        profile: ResumeProfile | None,
        improved_content: str,
    ) -> ValidationResult:
        # Collect all authoritative skills
        authoritative_skills: list[str] = []
        if profile:
            authoritative_skills.extend(profile.skills)
            authoritative_skills.extend(profile.programming_languages)
            authoritative_skills.extend(profile.frameworks)
            authoritative_skills.extend(profile.databases)
            authoritative_skills.extend(profile.tools)

        # Also extract skills from raw resume text
        if raw_text:
            raw_skills = find_skills(raw_text)
            for skill in raw_skills:
                if not any(skill.casefold() == s.casefold() for s in authoritative_skills):
                    authoritative_skills.append(skill)

        # De-duplicate while preserving order
        unique_skills = []
        seen = set()
        for s in authoritative_skills:
            norm = s.strip().casefold()
            if norm and norm not in seen:
                seen.add(norm)
                unique_skills.append(s.strip())

        # Check for missing skills
        missing_skills = []
        improved_lower = improved_content.lower()
        for skill in unique_skills:
            if not _has(improved_lower, skill.lower()):
                missing_skills.append(skill)

        # Check projects
        missing_projects = []
        if profile and profile.projects:
            for proj in profile.projects:
                words = [w for w in re.findall(r"\w+", proj.lower()) if len(w) > 3]
                if words and not any(w in improved_lower for w in words):
                    missing_projects.append(proj)

        # Check education
        missing_education = []
        if profile and profile.education:
            for edu in profile.education:
                words = [w for w in re.findall(r"\w+", edu.lower()) if len(w) > 3]
                if words and not any(w in improved_lower for w in words):
                    missing_education.append(edu)

        # Check experience
        missing_experience = []
        if profile and profile.experience:
            for exp in profile.experience:
                words = [w for w in re.findall(r"\w+", exp.lower()) if len(w) > 3]
                if words and not any(w in improved_lower for w in words):
                    missing_experience.append(exp)

        # Check certifications
        missing_certifications = []
        if profile and profile.certifications:
            for cert in profile.certifications:
                words = [w for w in re.findall(r"\w+", cert.lower()) if len(w) > 3]
                if words and not any(w in improved_lower for w in words):
                    missing_certifications.append(cert)

        is_valid = (
            len(missing_skills) == 0
            and len(missing_projects) == 0
            and len(missing_education) == 0
            and len(missing_experience) == 0
            and len(missing_certifications) == 0
        )

        error_parts = []
        if missing_skills:
            error_parts.append(f"Missing skills: {', '.join(missing_skills)}")
        if missing_projects:
            error_parts.append(f"Missing projects: {len(missing_projects)} items")
        if missing_education:
            error_parts.append(f"Missing education: {len(missing_education)} items")
        if missing_experience:
            error_parts.append(f"Missing experience: {len(missing_experience)} items")
        if missing_certifications:
            error_parts.append(f"Missing certifications: {len(missing_certifications)} items")

        return ValidationResult(
            is_valid=is_valid,
            missing_skills=missing_skills,
            missing_projects=missing_projects,
            missing_education=missing_education,
            missing_experience=missing_experience,
            missing_certifications=missing_certifications,
            error_message="; ".join(error_parts) if error_parts else "",
        )

    def deterministic_repair(self, content: str, missing_skills: list[str]) -> str:
        """Deterministically append missing skills to the SKILLS section or add one."""
        if not missing_skills:
            return content

        skills_to_add = ", ".join(missing_skills)
        lines = content.splitlines()
        repaired_lines = []
        in_skills = False
        skills_added = False

        for line in lines:
            if line.strip().upper() == "SKILLS":
                in_skills = True
                repaired_lines.append(line)
            elif in_skills and line.startswith("• "):
                repaired_lines.append(f"{line}, {skills_to_add}")
                skills_added = True
                in_skills = False
            elif in_skills and (line.isupper() or not line.strip()):
                if not skills_added:
                    repaired_lines.append(f"• Additional Skills: {skills_to_add}")
                    skills_added = True
                in_skills = False
                repaired_lines.append(line)
            else:
                repaired_lines.append(line)

        if not skills_added:
            repaired_lines.extend(["", "SKILLS", f"• {skills_to_add}", ""])

        return "\n".join(repaired_lines).strip() + "\n"
