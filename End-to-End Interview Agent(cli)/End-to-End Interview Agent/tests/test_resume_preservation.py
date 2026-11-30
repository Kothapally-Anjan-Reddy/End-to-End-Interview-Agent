"""Tests covering resume skill preservation, validation, and deterministic repair."""

from __future__ import annotations

import unittest

from src.agents.resume_writer_agent import ResumeWriterAgent
from src.models import ResumeProfile
from src.scoring.resume_validator import ResumeValidator


class ResumePreservationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.writer = ResumeWriterAgent()
        self.validator = ResumeValidator()
        self.profile = ResumeProfile(
            name="Anjan Reddy",
            contacts=["anjan@example.com"],
            sections={},
            skills=["Python", "SQL", "Git"],
            programming_languages=["Python", "Java", "C++"],
            frameworks=["Flask", "Django"],
            databases=["SQL", "PostgreSQL"],
            tools=["Git", "Docker"],
            projects=["Built an inventory management API using Flask and PostgreSQL."],
            experience=["Software Engineer Intern at Contoso."],
            education=["B.Tech Computer Science."],
            certifications=["AWS Certified Developer."],
            achievements=["Won national hackathon."],
        )
        self.analysis = {
            "matched_skills": ["Python", "SQL"],
            "missing_relevant_skills": ["Docker"],
        }
        self.raw_resume_text = """Anjan Reddy
Email: anjan@example.com
Skills: Python, Java, C++, Flask, Django, SQL, PostgreSQL, Git, Docker, Linux
Projects:
Built an inventory management API using Flask and PostgreSQL.
Experience:
Software Engineer Intern at Contoso.
Education:
B.Tech Computer Science.
Certifications:
AWS Certified Developer."""

    def test_32_original_skills_are_preserved(self) -> None:
        improved = self.writer.write(self.profile, self.analysis, "Python Developer", self.raw_resume_text)
        content_lower = improved.content.lower()
        # Verify skills across all categories are present
        for skill in ["python", "java", "c++", "flask", "django", "sql", "postgresql", "git", "docker"]:
            self.assertIn(skill, content_lower, f"Expected {skill} to be preserved in improved resume")

    def test_33_missing_skill_is_detected_by_validation(self) -> None:
        # Deliberately construct an incomplete improved resume missing Java and Docker
        flawed_content = """ANJAN REDDY
anjan@example.com

SKILLS
• Python, SQL, Git, Flask

PROJECTS
• Built an inventory management API using Flask and PostgreSQL.

EXPERIENCE
• Software Engineer Intern at Contoso.

EDUCATION
• B.Tech Computer Science.

CERTIFICATIONS
• AWS Certified Developer.
"""
        result = self.validator.validate(self.raw_resume_text, self.profile, flawed_content)
        self.assertFalse(result.is_valid)
        self.assertTrue(any(s.lower() == "java" for s in result.missing_skills))
        self.assertTrue(any(s.lower() == "docker" for s in result.missing_skills))

    def test_33_deterministic_repair_restores_missing_skills(self) -> None:
        flawed_content = """ANJAN REDDY
anjan@example.com

SKILLS
• Python, SQL, Git

PROJECTS
• Built an inventory management API using Flask and PostgreSQL.

EXPERIENCE
• Software Engineer Intern at Contoso.

EDUCATION
• B.Tech Computer Science.

CERTIFICATIONS
• AWS Certified Developer.
"""
        result, repaired = self.validator.validate_and_repair(
            self.raw_resume_text, self.profile, flawed_content
        )
        self.assertTrue(result.is_valid)
        self.assertTrue(result.repaired)
        repaired_lower = repaired.lower()
        self.assertIn("java", repaired_lower)
        self.assertIn("docker", repaired_lower)

    def test_34_projects_are_preserved(self) -> None:
        improved = self.writer.write(self.profile, self.analysis, "Python Developer", self.raw_resume_text)
        self.assertIn("inventory management api", improved.content.lower())

    def test_35_education_is_preserved(self) -> None:
        improved = self.writer.write(self.profile, self.analysis, "Python Developer", self.raw_resume_text)
        self.assertIn("computer science", improved.content.lower())

    def test_36_experience_is_preserved(self) -> None:
        improved = self.writer.write(self.profile, self.analysis, "Python Developer", self.raw_resume_text)
        self.assertIn("software engineer intern", improved.content.lower())

    def test_37_no_fabricated_facts_are_introduced(self) -> None:
        improved = self.writer.write(self.profile, self.analysis, "Python Developer", self.raw_resume_text)
        content_lower = improved.content.lower()
        # Technologies not in original resume must NOT be invented
        for unsupported in ["kubernetes", "c#", "ruby", "react", "angular", "swift"]:
            self.assertNotIn(unsupported, content_lower, f"Unsupported tech {unsupported} should not be in improved resume")


if __name__ == "__main__":
    unittest.main()
