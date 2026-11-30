"""Hardcoded phrase catalog used only by offline mode."""

from __future__ import annotations

import re


SKILL_CATALOG: dict[str, tuple[str, tuple[str, ...]]] = {
    "python": ("programming_languages", ("python",)), "java": ("programming_languages", ("java",)),
    "javascript": ("programming_languages", ("javascript", "js")), "typescript": ("programming_languages", ("typescript", "ts")),
    "c++": ("programming_languages", ("c++", "cpp")), "c#": ("programming_languages", ("c#", "csharp")),
    "sql": ("databases", ("sql",)), "mysql": ("databases", ("mysql",)), "postgresql": ("databases", ("postgresql", "postgres")),
    "sqlite": ("databases", ("sqlite",)), "mongodb": ("databases", ("mongodb", "mongo db")),
    "flask": ("frameworks", ("flask",)), "django": ("frameworks", ("django",)), "fastapi": ("frameworks", ("fastapi", "fast api")),
    "react": ("frameworks", ("react", "reactjs", "react.js")), "node.js": ("frameworks", ("node.js", "nodejs", "node js")),
    "rest api": ("tools", ("rest api", "restful", "rest")), "git": ("tools", ("git", "github", "gitlab")),
    "docker": ("tools", ("docker",)), "kubernetes": ("tools", ("kubernetes", "k8s")),
    "aws": ("tools", ("aws", "amazon web services")), "azure": ("tools", ("azure",)),
    "gcp": ("tools", ("gcp", "google cloud")), "testing": ("tools", ("testing", "unit test", "pytest", "junit")),
    "linux": ("tools", ("linux",)), "html": ("tools", ("html",)), "css": ("tools", ("css",)),
    "machine learning": ("frameworks", ("machine learning", "ml")), "pandas": ("frameworks", ("pandas",)),
    "numpy": ("frameworks", ("numpy",)), "communication": ("soft_skills", ("communication",)), "agile": ("tools", ("agile", "scrum")),
}


def find_skills(text: str) -> list[str]:
    lowered = text.lower()
    return [name for name, (_, aliases) in SKILL_CATALOG.items() if any(_has(lowered, alias) for alias in aliases)]


def find_skill_mentions(text: str, skill: str) -> list[str]:
    return [line for line in text.splitlines() if any(_has(line.lower(), alias) for alias in SKILL_CATALOG[skill][1])]


def categories_for(skills: list[str], category: str) -> list[str]:
    return [skill for skill in skills if SKILL_CATALOG[skill][0] == category]


def technical_skills(skills: list[str]) -> list[str]:
    return [skill for skill in skills if SKILL_CATALOG[skill][0] != "soft_skills"]


def _has(text: str, phrase: str) -> bool:
    return bool(re.search(r"(?<![a-z0-9])" + re.escape(phrase) + r"(?![a-z0-9])", text))
