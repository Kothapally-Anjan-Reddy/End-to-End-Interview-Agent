"""Resume heading rules used only by offline mode."""

from __future__ import annotations

import re


_HEADINGS = {
    "skills": "skills", "technical skills": "skills", "experience": "experience",
    "work experience": "experience", "professional experience": "experience", "employment": "experience",
    "education": "education", "projects": "projects", "project experience": "projects",
    "certifications": "certifications", "certificates": "certifications", "achievements": "achievements", "awards": "achievements",
}


def first_nonempty_line(text: str) -> str | None:
    for line in text.splitlines():
        value = line.strip()
        if value and "@" not in value and len(value) <= 80:
            return value
    return None


def split_sections(text: str) -> dict[str, str]:
    sections: dict[str, list[str]] = {}
    current: str | None = None
    for raw_line in text.splitlines():
        line = raw_line.strip()
        heading = _HEADINGS.get(re.sub(r"[:\-]+$", "", line.lower()).strip()) if len(line) <= 40 else None
        if heading:
            current = heading
            sections.setdefault(current, [])
        elif current and line:
            sections[current].append(raw_line)
    return {name: "\n".join(lines).strip() for name, lines in sections.items()}
