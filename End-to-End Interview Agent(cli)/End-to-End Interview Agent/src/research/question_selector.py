"""Select relevant, diverse questions with an explicit difficulty policy."""

from __future__ import annotations

import re

from src.models import Difficulty, InterviewQuestion, ResumeProfile


_GENERAL_FUNDAMENTALS = {
    "oop", "object oriented", "dbms", "database", "sql", "data structures",
    "algorithms", "algorithm", "rest", "rest api", "http", "api", "git",
    "testing", "debugging", "network", "operating system",
}
_NAMED_TECHNOLOGIES = {
    "c#", "c++", "c", "java", "kotlin", "scala", "go", "golang", "rust",
    "ruby", "rails", "php", "laravel", "swift", "objective-c", "spring",
    "spring boot", "node.js", "node", ".net", "asp.net", "kubernetes", "aws",
    "azure", "gcp", "react", "angular", "vue", "django", "flask", "fastapi",
    "python", "postgresql", "mysql", "sqlite", "mongodb", "redis", "docker",
    "kafka", "terraform", "typescript", "javascript", "graphql", "pytorch",
    "tensorflow", "pandas", "numpy", "spark", "hadoop",
}
_BEGINNER_ADVANCED_SIGNALS = {
    "boxing", "unboxing", "lock-free", "memory internals", "runtime internals",
    "distributed systems", "consensus", "complex system design", "advanced concurrency",
    "performance optimization",
}


class QuestionSelector:
    def select(
        self,
        pool: list[InterviewQuestion],
        job_skills: list[str],
        number_of_questions: int,
        difficulty: Difficulty | None = None,
        resume: ResumeProfile | None = None,
        company: str = "",
        role: str = "",
        previous_history: list[dict] | None = None,
    ) -> list[InterviewQuestion]:
        """Return a diverse set, rejecting unsupported named technologies first."""
        difficulty = difficulty or (pool[0].difficulty if pool else Difficulty.INTERMEDIATE)
        context = _context_terms(job_skills, resume, company, role)
        direct_context = _direct_context_terms(job_skills, resume, company, role)

        # Extract previous company history signals
        prev_asked_texts: set[str] = set()
        prev_weak_topics: set[str] = set()
        if previous_history:
            for h in previous_history:
                for q_text in h.get("questions", []):
                    if q_text:
                        prev_asked_texts.add(q_text.strip().casefold())
                for wt in h.get("weak_topics", []):
                    # Only retain historical weak topic if still grounded in current JD/context
                    if any(_contains_term(term, wt.casefold()) for term in context):
                        prev_weak_topics.add(wt.strip().casefold())

        eligible = [
            q for q in pool
            if self._is_relevant(q, context, direct_context, difficulty, company, role)
        ]
        ranked = sorted(
            eligible,
            key=lambda q: self._score(q, context, prev_asked_texts, prev_weak_topics),
            reverse=True,
        )
        selected: list[InterviewQuestion] = []
        targets = _difficulty_targets(difficulty, number_of_questions)
        resume_cap = _resume_cap(ranked, number_of_questions)

        for level in ("Easy", "Medium", "Advanced"):
            for question in ranked:
                if len(selected) >= number_of_questions:
                    return self._order_for_progression(selected)
                if question in selected or _level(question) != level:
                    continue
                if not self._source_balance_allowed(question, selected, resume_cap):
                    continue
                if not self._difficulty_allowed(question, selected, targets, difficulty, direct_context):
                    continue
                if sum(_level(item) == level for item in selected) >= targets[level]:
                    continue
                if self._too_similar(question, selected):
                    continue
                selected.append(question)

        # Rebalance with other relevant levels when a requested level has no
        # trustworthy candidate. Relevance is more important than a quota.
        for question in ranked:
            if len(selected) >= number_of_questions:
                break
            if (
                question not in selected
                and self._source_balance_allowed(question, selected, resume_cap)
                and self._difficulty_allowed(question, selected, targets, difficulty, direct_context)
                and not self._too_similar(question, selected)
            ):
                selected.append(question)
        # A narrow but relevant JD can legitimately produce several questions
        # about one technology. Preserve the requested interview length once
        # diversity has been exhausted rather than adding unrelated content.
        for question in ranked:
            if len(selected) >= number_of_questions:
                break
            if (
                question not in selected
                and self._source_balance_allowed(question, selected, resume_cap)
                and self._difficulty_allowed(question, selected, targets, difficulty, direct_context)
                and not any(_is_semantic_duplicate(question.text, item.text) for item in selected)
            ):
                selected.append(question)
        return self._order_for_progression(selected)

    @staticmethod
    def _is_relevant(
        question: InterviewQuestion,
        context: set[str],
        direct_context: set[str],
        difficulty: Difficulty,
        company: str,
        role: str,
    ) -> bool:
        if not question.text.strip() or not _has_grounding(question):
            return False
        text = _normalise(f"{question.topic} {question.subtopic} {question.text}")
        # The company name supplied at intake is not evidence for a claim
        # about that company. Company-specific questions therefore need a
        # verified public-research URL, rather than merely mentioning it.
        if company and _contains_term(text, _normalise(company)) and not question.source_url:
            return False
        for technology in _NAMED_TECHNOLOGIES:
            if (
                _contains_term(text, technology)
                and not _contains_term(" ".join(direct_context), technology)
                and not question.source_url
            ):
                return False
        if difficulty == Difficulty.BEGINNER and any(signal in text for signal in _BEGINNER_ADVANCED_SIGNALS):
            return False
        topic = _normalise(question.topic)
        return (
            question.source == "resume"
            or bool(question.source_url)
            or any(_contains_term(text, term) for term in context)
            or (topic in _GENERAL_FUNDAMENTALS and _is_technical_role(role))
        )

    @staticmethod
    def _difficulty_allowed(
        question: InterviewQuestion,
        selected: list[InterviewQuestion],
        targets: dict[str, int],
        difficulty: Difficulty,
        direct_context: set[str],
    ) -> bool:
        """Keep a low-difficulty interview safe during quota rebalancing.

        The final selection pass deliberately relaxes *missing* Easy/Medium
        quotas, but it must never use that relaxation to introduce an
        unjustified advanced question into a Beginner interview.
        """
        if _level(question) != "Advanced":
            return True
        if difficulty != Difficulty.BEGINNER:
            return True
        if sum(_level(item) == "Advanced" for item in selected) >= targets["Advanced"]:
            return False
        return _advanced_evidence(question, direct_context)

    @staticmethod
    def _source_balance_allowed(
        question: InterviewQuestion, selected: list[InterviewQuestion], resume_cap: int
    ) -> bool:
        """A resume is valuable evidence, but cannot consume the interview."""
        if question.source != "resume":
            return True
        return sum(item.source == "resume" for item in selected) < resume_cap

    @staticmethod
    def _score(
        question: InterviewQuestion,
        context: set[str],
        prev_asked_texts: set[str] | None = None,
        prev_weak_topics: set[str] | None = None,
    ) -> int:
        prev_asked_texts = prev_asked_texts or set()
        prev_weak_topics = prev_weak_topics or set()
        text = _normalise(f"{question.topic} {question.subtopic} {question.text}")
        score = sum(16 for term in context if len(term) > 2 and _contains_term(text, term))
        if question.source == "resume":
            score += 60
        if question.source_url:
            score += 20
        if any("job description" in item.lower() or item.lower() == "jd" for item in question.grounding):
            score += 25
        if any("resume" in item.lower() for item in question.grounding):
            score += 25
        if question.confidence == "HIGH":
            score += 15
        elif question.confidence == "MEDIUM":
            score += 8
        if question.text.strip().casefold() in prev_asked_texts:
            score -= 100
        if question.topic.strip().casefold() in prev_weak_topics or any(wt in question.topic.casefold() for wt in prev_weak_topics):
            score += 35
        return score

    @staticmethod
    def _order_for_progression(questions: list[InterviewQuestion]) -> list[InterviewQuestion]:
        """Present fundamentals before application and stretch questions, grouping related topics."""
        order = {"Easy": 0, "Medium": 1, "Advanced": 2}
        topic_groups: dict[str, list[InterviewQuestion]] = {}
        for q in questions:
            topic_groups.setdefault(q.topic.lower(), []).append(q)

        for t, group in topic_groups.items():
            group.sort(key=lambda item: (order.get(_level(item), 1), item.text.lower()))

        sorted_topics = sorted(
            topic_groups.keys(),
            key=lambda t: (min(order.get(_level(item), 1) for item in topic_groups[t]), t)
        )

        ordered: list[InterviewQuestion] = []
        for t in sorted_topics:
            ordered.extend(topic_groups[t])

        for index, q in enumerate(ordered, start=1):
            q.number = index
            q.question_id = f"q{index}"
        return ordered

    @staticmethod
    def _too_similar(question: InterviewQuestion, selected: list[InterviewQuestion]) -> bool:
        topic = _normalise(question.topic)
        if any(_normalise(item.topic) == topic for item in selected):
            return True
        return any(_is_semantic_duplicate(question.text, item.text) for item in selected)


def _is_semantic_duplicate(q1: str, q2: str) -> bool:
    t1 = q1.strip().casefold()
    t2 = q2.strip().casefold()
    if t1 == t2:
        return True
    stop = {"what", "is", "a", "an", "the", "how", "why", "explain", "describe", "do", "you", "mean", "by", "in", "to", "and", "of", "can", "tell", "me", "about"}
    words1 = {w for w in re.findall(r"\w+", t1) if w not in stop}
    words2 = {w for w in re.findall(r"\w+", t2) if w not in stop}
    if not words1 or not words2:
        return False
    overlap = len(words1 & words2) / max(len(words1), len(words2))
    return overlap >= 0.70


def _difficulty_targets(difficulty: Difficulty, count: int) -> dict[str, int]:
    policies = {
        Difficulty.BEGINNER: {5: (3, 2, 0), 10: (7, 2, 1), 15: (10, 4, 1)},
        Difficulty.INTERMEDIATE: {5: (1, 3, 1), 10: (2, 6, 2), 15: (3, 9, 3)},
        Difficulty.ADVANCED: {5: (0, 2, 3), 10: (1, 4, 5), 15: (1, 6, 8)},
    }
    easy, medium, advanced = policies[difficulty].get(count, (0, count, 0))
    return {"Easy": easy, "Medium": medium, "Advanced": advanced}


def _context_terms(
    job_skills: list[str], resume: ResumeProfile | None, company: str, role: str
) -> set[str]:
    values = list(job_skills) + [company, role]
    if resume:
        values.extend(resume.skills + resume.programming_languages + resume.frameworks)
        values.extend(resume.databases + resume.tools + resume.projects + resume.experience)
    terms = {_normalise(value) for value in values if value and _normalise(value)}
    terms.update(_GENERAL_FUNDAMENTALS)
    return terms


def _direct_context_terms(
    job_skills: list[str], resume: ResumeProfile | None, company: str, role: str
) -> set[str]:
    """Terms explicitly supplied by the candidate, JD, company, or role."""
    values = list(job_skills) + [company, role]
    if resume:
        values.extend(resume.skills + resume.programming_languages + resume.frameworks)
        values.extend(resume.databases + resume.tools + resume.projects + resume.experience)
    return {_normalise(value) for value in values if value and _normalise(value)}


def _level(question: InterviewQuestion) -> str:
    level = question.level.title()
    return level if level in {"Easy", "Medium", "Advanced"} else "Medium"


def _normalise(value: str) -> str:
    return re.sub(r"\s+", " ", value.lower()).strip()


def _contains_term(text: str, term: str) -> bool:
    return re.search(rf"(?<!\w){re.escape(term.lower())}(?!\w)", text.lower()) is not None


def _has_grounding(question: InterviewQuestion) -> bool:
    if not question.grounding:
        return False
    if question.source == "resume" or question.source_url:
        return True
    return any(
        marker in item.lower()
        for item in question.grounding
        for marker in ("resume", "job description", "jd", "role", "company", "public", "offline", "researched", "core")
    )


def _advanced_evidence(question: InterviewQuestion, direct_context: set[str]) -> bool:
    """An optional Beginner advanced item needs explicit, not generic, support."""
    if question.source_url:
        return True
    text = _normalise(f"{question.topic} {question.subtopic} {question.text}")
    return any(
        len(term) > 2 and term not in _GENERAL_FUNDAMENTALS and _contains_term(text, term)
        for term in direct_context
    )


def _is_technical_role(role: str) -> bool:
    value = role.lower()
    return any(term in value for term in ("developer", "engineer", "software", "backend", "frontend", "data", "technical"))


def _resume_cap(pool: list[InterviewQuestion], count: int) -> int:
    """Target roughly one resume question per five while still filling a sparse pool."""
    non_resume = sum(question.source != "resume" for question in pool)
    preferred = max(1, (count + 4) // 5)
    return max(preferred, count - non_resume)
