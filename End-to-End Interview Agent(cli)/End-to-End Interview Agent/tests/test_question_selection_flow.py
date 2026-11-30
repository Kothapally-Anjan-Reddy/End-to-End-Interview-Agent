"""Tests covering question selection: count, numbering, deduplication, difficulty, progression, and historical priority."""

from __future__ import annotations

import unittest

from src.models import Difficulty, InterviewQuestion
from src.research.question_selector import QuestionSelector, _is_semantic_duplicate


def _q(
    topic: str,
    level: str,
    text: str | None = None,
    grounding: list[str] | None = None,
    source: str = "llm_generated_fallback",
) -> InterviewQuestion:
    return InterviewQuestion(
        text=text or f"Explain {topic} in depth.",
        company="Boeing",
        role="Python Developer",
        topic=topic,
        subtopic=topic,
        difficulty=Difficulty.BEGINNER if level == "Easy" else Difficulty.INTERMEDIATE,
        question_type="technical",
        source=source,
        source_url=None,
        confidence="HIGH",
        expected_concepts=[topic],
        level=level,
        grounding=grounding or ["job description and role requirements"],
    )


class QuestionSelectionFlowTests(unittest.TestCase):
    def setUp(self) -> None:
        self.selector = QuestionSelector()
        self.skills = ["Python", "SQL", "REST API", "Git"]

    def test_19_requested_question_count_is_respected(self) -> None:
        pool = [
            _q("python", "Easy", "What is Python?"),
            _q("sql", "Easy", "What is SQL?"),
            _q("rest api", "Easy", "What is REST?"),
            _q("git", "Medium", "How do you rebase?"),
            _q("testing", "Medium", "What is pytest?"),
            _q("database", "Medium", "Explain indexing."),
            _q("debugging", "Advanced", "Explain memory profiling."),
        ]
        for count in (5,):
            selected = self.selector.select(pool, self.skills, count, Difficulty.BEGINNER)
            self.assertEqual(len(selected), count)

    def test_20_questions_are_sequentially_numbered(self) -> None:
        pool = [
            _q("python", "Easy", "Q1 text"),
            _q("sql", "Easy", "Q2 text"),
            _q("rest api", "Easy", "Q3 text"),
            _q("git", "Medium", "Q4 text"),
            _q("testing", "Medium", "Q5 text"),
        ]
        selected = self.selector.select(pool, self.skills, 5, Difficulty.BEGINNER)
        numbers = [q.number for q in selected]
        q_ids = [q.question_id for q in selected]
        self.assertEqual(numbers, [1, 2, 3, 4, 5])
        self.assertEqual(q_ids, ["q1", "q2", "q3", "q4", "q5"])

    def test_21_duplicate_questions_are_removed(self) -> None:
        self.assertTrue(_is_semantic_duplicate("What is a REST API?", "What do you mean by REST API?"))
        pool = [
            _q("rest api", "Easy", "What is a REST API?"),
            _q("rest api", "Easy", "What do you mean by REST API?"),
            _q("python", "Easy", "What is Python?"),
            _q("sql", "Easy", "What is SQL?"),
            _q("git", "Medium", "How does git branching work?"),
            _q("testing", "Medium", "How do you write tests?"),
        ]
        selected = self.selector.select(pool, self.skills, 5, Difficulty.BEGINNER)
        texts = [q.text.lower() for q in selected]
        has_q1 = "what is a rest api?" in texts
        has_q2 = "what do you mean by rest api?" in texts
        self.assertFalse(has_q1 and has_q2)

    def test_22_unsupported_technologies_are_not_introduced(self) -> None:
        # Candidate pool includes unsupported C#, Spring, Kubernetes questions
        pool = [
            _q("c#", "Easy", "Explain C# language features."),
            _q("spring", "Medium", "How does Spring Boot dependency injection work?"),
            _q("kubernetes", "Advanced", "How does Kubernetes manage pods?"),
            _q("python", "Easy", "What are Python list comprehensions?"),
            _q("sql", "Easy", "How does SQL SELECT work?"),
            _q("rest api", "Easy", "What are HTTP methods?"),
            _q("git", "Medium", "What is git commit?"),
            _q("testing", "Medium", "Explain unit testing."),
        ]
        selected = self.selector.select(pool, ["Python", "SQL", "REST API", "Git"], 5, Difficulty.BEGINNER)
        for q in selected:
            text_lower = q.text.lower()
            self.assertNotIn("c#", text_lower)
            self.assertNotIn("spring", text_lower)
            self.assertNotIn("kubernetes", text_lower)

    def test_23_and_24_beginner_questions_are_actually_beginner_appropriate(self) -> None:
        pool = [
            _q("python", "Easy", "What is a variable in Python?"),
            _q("sql", "Easy", "What is a database table?"),
            _q("rest api", "Easy", "What is an HTTP GET request?"),
            _q("git", "Medium", "How does git merge differ from rebase?"),
            _q("testing", "Medium", "What is a test assertion?"),
            _q("advanced concurrency", "Advanced", "How do lock-free data structures work with atomic CAS operations?"),
        ]
        selected = self.selector.select(pool, self.skills, 5, Difficulty.BEGINNER)
        # Beginner interview has 0 advanced concurrency questions
        self.assertEqual([q.level for q in selected].count("Advanced"), 0)
        self.assertGreaterEqual([q.level for q in selected].count("Easy"), 3)

    def test_25_topic_progression_is_preserved_where_appropriate(self) -> None:
        # Two REST questions with Easy and Medium levels
        pool = [
            _q("rest api", "Medium", "How does PUT differ from PATCH?"),
            _q("rest api", "Easy", "What is a REST API?"),
            _q("python", "Easy", "What is Python?"),
            _q("sql", "Easy", "What is SQL?"),
            _q("git", "Medium", "How does git commit work?"),
        ]
        selected = self.selector.select(pool, self.skills, 5, Difficulty.BEGINNER)
        # Grouped REST questions should progress from Easy to Medium
        rest_questions = [q for q in selected if "rest" in q.topic.lower()]
        if len(rest_questions) >= 2:
            self.assertEqual(rest_questions[0].level, "Easy")
            self.assertEqual(rest_questions[1].level, "Medium")

    def test_26_previous_questions_are_not_unnecessarily_repeated(self) -> None:
        q_old = _q("rest api", "Easy", "What is a REST API?")
        q_new = _q("rest api", "Easy", "What are common HTTP status codes?")
        pool = [
            q_old,
            q_new,
            _q("python", "Easy", "What is Python?"),
            _q("sql", "Easy", "What is SQL?"),
            _q("git", "Medium", "What is git?"),
            _q("testing", "Medium", "What is testing?"),
        ]
        # Previous history has asked q_old
        prev_history = [{
            "interview_number": 1,
            "questions": ["What is a REST API?"],
            "weak_topics": [],
        }]
        selected = self.selector.select(
            pool, self.skills, 5, Difficulty.BEGINNER, previous_history=prev_history
        )
        selected_texts = [q.text for q in selected]
        self.assertIn("What are common HTTP status codes?", selected_texts)
        self.assertNotIn("What is a REST API?", selected_texts)

    def test_27_current_jd_and_resume_takes_priority_over_historical_topics(self) -> None:
        # History has C++ as weak topic, but current JD is purely Python, SQL, REST API
        prev_history = [{
            "interview_number": 1,
            "questions": ["What is C++ polymorphism?"],
            "weak_topics": ["C++", "C++ templates"],
        }]
        pool = [
            _q("c++", "Medium", "Explain C++ smart pointers."),
            _q("python", "Easy", "What is Python?"),
            _q("sql", "Easy", "What is SQL?"),
            _q("rest api", "Easy", "What is REST?"),
            _q("git", "Medium", "What is Git?"),
            _q("testing", "Medium", "What is pytest?"),
        ]
        selected = self.selector.select(
            pool, ["Python", "SQL", "REST API", "Git"], 5, Difficulty.BEGINNER,
            previous_history=prev_history
        )
        # C++ should NOT be selected because current JD does not support it
        for q in selected:
            self.assertNotIn("c++", q.text.lower())
            self.assertNotIn("c++", q.topic.lower())


if __name__ == "__main__":
    unittest.main()
