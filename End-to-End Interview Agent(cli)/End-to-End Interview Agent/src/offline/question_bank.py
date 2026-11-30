"""Hardcoded interview questions used only when offline mode is enabled."""

from __future__ import annotations

from src.models import Difficulty, InterviewQuestion


_BANK: dict[str, list[tuple[str, list[str], str]]] = {
    "python": [("Explain the difference between a Python list and tuple. When would you choose each?", ["mutability", "list", "tuple"], "Easy"), ("What are Python generators, and why can they be useful?", ["yield", "lazy", "memory"], "Medium"), ("What is a Python decorator and when would you use one?", ["function", "wrapper", "decorator"], "Advanced")],
    "sql": [("What is the difference between an INNER JOIN and a LEFT JOIN?", ["inner join", "left join", "matching", "unmatched"], "Easy"), ("How would you investigate and improve a slow SQL query?", ["index", "explain", "query plan"], "Advanced"), ("What is database normalization and what problem does it solve?", ["redundancy", "normalization", "data integrity"], "Medium")],
    "git": [("Explain the difference between git merge and git rebase.", ["history", "merge", "rebase"], "Medium")],
    "rest api": [("What makes an API RESTful, and which HTTP methods are commonly used?", ["resource", "http", "get", "post"], "Easy"), ("How would you design error responses for an API?", ["status code", "error", "client"], "Medium")],
    "testing": [("What should a useful unit test verify, and what should it avoid?", ["unit", "behavior", "isolated"], "Easy"), ("What is the difference between unit, integration, and end-to-end testing?", ["unit", "integration", "end-to-end"], "Medium")],
    "flask": [("How does routing work in Flask, and how would you validate request input?", ["route", "request", "validation"], "Easy"), ("How would you organize a growing Flask application?", ["blueprint", "application", "structure"], "Advanced")],
    "docker": [("What is the difference between a Docker image and a container?", ["image", "container", "runtime"], "Easy")],
    "database": [("What is a database transaction and why are transactions important?", ["atomic", "consistent", "transaction"], "Easy")],
    "oop": [("Explain encapsulation, inheritance, and polymorphism with a practical example.", ["encapsulation", "inheritance", "polymorphism"], "Easy")],
    "debugging": [("A production feature is failing intermittently. How would you debug it?", ["reproduce", "logs", "hypothesis"], "Medium")],
    "communication": [("Describe how you would explain a technical trade-off to a non-technical stakeholder.", ["audience", "trade-off", "clear"], "Easy")],
}

_ROLE_FUNDAMENTALS = ["database", "oop", "testing", "debugging", "communication"]


def fallback_questions(company: str, role: str, difficulty: Difficulty, job_skills: list[str], minimum: int) -> list[InterviewQuestion]:
    # Do not pad an offline interview with arbitrary languages or frameworks.
    # The generic entries are role fundamentals, not claims about candidate skills.
    topics = list(dict.fromkeys(job_skills + _ROLE_FUNDAMENTALS))
    questions, seen = [], set()
    for topic in topics:
        for text, concepts, level in _BANK.get(topic.lower(), []):
            if text in seen:
                continue
            seen.add(text)
            questions.append(InterviewQuestion(
                text, company, role, topic, topic, difficulty, "conceptual",
                "offline_question_bank", None, "MEDIUM", concepts,
                level=level,
                grounding=[
                    f"job description skill: {topic}"
                    if topic.lower() in {skill.lower() for skill in job_skills}
                    else "technical role fundamental used by the offline question bank"
                ],
            ))
            if len(questions) >= minimum:
                return questions
    return questions
