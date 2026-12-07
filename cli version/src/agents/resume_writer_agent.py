"""Create a clearer resume layout from facts already present in the source resume."""

from __future__ import annotations

from src.models import ImprovedResume, ResumeProfile
from src.offline.skill_catalog import find_skills


class ResumeWriterAgent:
    def write(
        self,
        resume: ResumeProfile,
        analysis: dict,
        target_role: str,
        raw_text: str = "",
    ) -> ImprovedResume:
        """Reorder and label source content; preserve all original factual skills.

        `analysis` is used to order matched skills first. Every original skill
        from the profile and raw document is guaranteed to be preserved.
        """
        sections: list[tuple[str, list[str]]] = []
        header = [resume.name or "Candidate"]
        if resume.contacts:
            header.append(" | ".join(resume.contacts))
        sections.append(("header", header))

        # Collect ALL authoritative skills across all categories
        all_original_skills: list[str] = list(resume.skills)
        for cat in (resume.programming_languages, resume.frameworks, resume.databases, resume.tools):
            for s in cat:
                if not any(s.casefold() == existing.casefold() for existing in all_original_skills):
                    all_original_skills.append(s)

        # Supplement with any skills found directly in the raw authoritative text
        if raw_text:
            for s in find_skills(raw_text):
                if not any(s.casefold() == existing.casefold() for existing in all_original_skills):
                    all_original_skills.append(s)

        matched = list(analysis.get("matched_skills", []))
        matched_lookup = {s.casefold() for s in matched}

        ordered_matched = [s for s in all_original_skills if s.casefold() in matched_lookup]
        for m in matched:
            if not any(m.casefold() == existing.casefold() for existing in ordered_matched):
                ordered_matched.append(m)

        other_skills = [s for s in all_original_skills if s.casefold() not in matched_lookup]

        final_skills = ordered_matched + other_skills
        if final_skills:
            sections.append(("skills", [", ".join(final_skills)]))

        if resume.projects:
            sections.append(("projects", resume.projects))
        if resume.experience:
            sections.append(("experience", resume.experience))
        if resume.education:
            sections.append(("education", resume.education))
        if resume.certifications:
            sections.append(("certifications", resume.certifications))
        if resume.achievements:
            sections.append(("achievements", resume.achievements))

        lines: list[str] = []
        included = []
        for section, values in sections:
            if section == "header":
                lines.extend(values)
                lines.append("")
                continue
            included.append(section)
            lines.append(section.upper())
            lines.extend(f"• {value}" for value in values)
            lines.append("")
        return ImprovedResume(content="\n".join(lines).strip() + "\n", included_sections=included)
