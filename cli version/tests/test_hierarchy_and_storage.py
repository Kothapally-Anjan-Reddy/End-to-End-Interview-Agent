"""Tests for user, company, interview numbering, history isolation, and canonical storage structure."""

from __future__ import annotations

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from src.models import Difficulty, InterviewQuestion, InterviewState
from src.storage.local_storage import LocalStorage


class HierarchyAndStorageTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = TemporaryDirectory()
        self.output_dir = Path(self.temp_dir.name)
        self.storage = LocalStorage(self.output_dir)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    # --- USER TESTS (1-4) ---
    def test_01_new_user_creation(self) -> None:
        user, created = self.storage.get_or_create_user("Anjan")
        self.assertTrue(created)
        self.assertEqual(user.display_name, "Anjan")
        self.assertTrue(user.user_id.startswith("usr_"))
        profile_path = self.output_dir / "anjan" / "profile.json"
        self.assertTrue(profile_path.exists())

    def test_02_existing_user_lookup(self) -> None:
        user1, created1 = self.storage.get_or_create_user("Anjan")
        user2, created2 = self.storage.get_or_create_user("Anjan")
        self.assertTrue(created1)
        self.assertFalse(created2)
        self.assertEqual(user1.user_id, user2.user_id)
        self.assertEqual(user2.display_name, "Anjan")

    def test_03_case_insensitive_user_lookup(self) -> None:
        user1, _ = self.storage.get_or_create_user("Anjan")
        user2, created2 = self.storage.get_or_create_user("anjan")
        user3, created3 = self.storage.get_or_create_user("ANJAN")
        self.assertFalse(created2)
        self.assertFalse(created3)
        self.assertEqual(user1.user_id, user2.user_id)
        self.assertEqual(user1.user_id, user3.user_id)
        # Display name from initial creation is preserved
        self.assertEqual(user2.display_name, "Anjan")

    def test_04_duplicate_user_prevention(self) -> None:
        self.storage.get_or_create_user("  Anjan  ")
        user, created = self.storage.get_or_create_user("anjan")
        self.assertFalse(created)
        # Exactly one user directory exists
        subdirs = [p for p in self.output_dir.iterdir() if p.is_dir()]
        self.assertEqual(len(subdirs), 1)

    # --- COMPANY TESTS (5-8) ---
    def test_05_new_company_creation(self) -> None:
        user, _ = self.storage.get_or_create_user("Anjan")
        company, created = self.storage.get_or_create_company(user, "Boeing")
        self.assertTrue(created)
        self.assertEqual(company.display_name, "Boeing")
        self.assertTrue(company.company_id.startswith("cmp_"))
        self.assertEqual(company.user_id, user.user_id)
        company_path = self.output_dir / "anjan" / "boeing" / "company.json"
        self.assertTrue(company_path.exists())

    def test_06_existing_company_lookup(self) -> None:
        user, _ = self.storage.get_or_create_user("Anjan")
        comp1, created1 = self.storage.get_or_create_company(user, "Boeing")
        comp2, created2 = self.storage.get_or_create_company(user, "Boeing")
        self.assertTrue(created1)
        self.assertFalse(created2)
        self.assertEqual(comp1.company_id, comp2.company_id)

    def test_07_case_insensitive_company_lookup(self) -> None:
        user, _ = self.storage.get_or_create_user("Anjan")
        comp1, _ = self.storage.get_or_create_company(user, "Boeing")
        comp2, created2 = self.storage.get_or_create_company(user, "boeing")
        comp3, created3 = self.storage.get_or_create_company(user, "BOEING")
        self.assertFalse(created2)
        self.assertFalse(created3)
        self.assertEqual(comp1.company_id, comp2.company_id)
        self.assertEqual(comp1.company_id, comp3.company_id)

    def test_08_same_company_is_scoped_to_user(self) -> None:
        user1, _ = self.storage.get_or_create_user("Anjan")
        user2, _ = self.storage.get_or_create_user("OtherUser")
        comp1, created1 = self.storage.get_or_create_company(user1, "Boeing")
        comp2, created2 = self.storage.get_or_create_company(user2, "Boeing")
        self.assertTrue(created1)
        self.assertTrue(created2)
        self.assertNotEqual(comp1.company_id, comp2.company_id)
        self.assertEqual(comp1.user_id, user1.user_id)
        self.assertEqual(comp2.user_id, user2.user_id)

    # --- INTERVIEWS TESTS (9-13) ---
    def test_09_first_interview_gets_number_1(self) -> None:
        user, _ = self.storage.get_or_create_user("Anjan")
        company, _ = self.storage.get_or_create_company(user, "Boeing")
        num = self.storage.get_next_interview_number(user, company)
        self.assertEqual(num, 1)

    def test_10_second_same_company_interview_gets_number_2(self) -> None:
        user, _ = self.storage.get_or_create_user("Anjan")
        company, _ = self.storage.get_or_create_company(user, "Boeing")
        state1 = self._mock_state(user, company, 1)
        self.storage.save_interview_result(state1)
        self.storage.save_overall_score(state1)
        num2 = self.storage.get_next_interview_number(user, company)
        self.assertEqual(num2, 2)

    def test_11_different_company_starts_at_interview_1(self) -> None:
        user, _ = self.storage.get_or_create_user("Anjan")
        boeing, _ = self.storage.get_or_create_company(user, "Boeing")
        state_boeing = self._mock_state(user, boeing, 1)
        self.storage.save_interview_result(state_boeing)
        self.storage.save_overall_score(state_boeing)

        google, _ = self.storage.get_or_create_company(user, "Google")
        google_num = self.storage.get_next_interview_number(user, google)
        self.assertEqual(google_num, 1)

    def test_12_different_user_starts_independent_history(self) -> None:
        user1, _ = self.storage.get_or_create_user("Anjan")
        boeing1, _ = self.storage.get_or_create_company(user1, "Boeing")
        state1 = self._mock_state(user1, boeing1, 1)
        self.storage.save_interview_result(state1)

        user2, _ = self.storage.get_or_create_user("TestUser")
        boeing2, _ = self.storage.get_or_create_company(user2, "Boeing")
        num_user2 = self.storage.get_next_interview_number(user2, boeing2)
        self.assertEqual(num_user2, 1)

    def test_13_interview_number_never_becomes_global(self) -> None:
        user1, _ = self.storage.get_or_create_user("Anjan")
        boeing1, _ = self.storage.get_or_create_company(user1, "Boeing")
        for i in (1, 2, 3):
            s = self._mock_state(user1, boeing1, i)
            self.storage.save_interview_result(s)

        user2, _ = self.storage.get_or_create_user("Bob")
        boeing2, _ = self.storage.get_or_create_company(user2, "Boeing")
        self.assertEqual(self.storage.get_next_interview_number(user2, boeing2), 1)

    # --- HISTORY TESTS (14-18) ---
    def test_14_same_user_same_company_loads_history(self) -> None:
        user, _ = self.storage.get_or_create_user("Anjan")
        company, _ = self.storage.get_or_create_company(user, "Boeing")
        state1 = self._mock_state(user, company, 1, score=65, weak=["REST APIs", "OOP"], strong=["Python"])
        self.storage.save_interview_result(state1)
        self.storage.save_overall_score(state1)

        history = self.storage.load_company_history(user, company)
        self.assertEqual(len(history), 1)
        self.assertEqual(history[0]["interview_number"], 1)
        self.assertEqual(history[0]["overall_score"], 65)
        self.assertIn("REST APIs", history[0]["weak_topics"])

    def test_15_same_user_different_company_does_not_load_history(self) -> None:
        user, _ = self.storage.get_or_create_user("Anjan")
        boeing, _ = self.storage.get_or_create_company(user, "Boeing")
        state_boeing = self._mock_state(user, boeing, 1, score=65)
        self.storage.save_interview_result(state_boeing)

        google, _ = self.storage.get_or_create_company(user, "Google")
        google_history = self.storage.load_company_history(user, google)
        self.assertEqual(len(google_history), 0)

    def test_16_different_user_same_company_does_not_load_history(self) -> None:
        user1, _ = self.storage.get_or_create_user("Anjan")
        boeing1, _ = self.storage.get_or_create_company(user1, "Boeing")
        state1 = self._mock_state(user1, boeing1, 1, score=70)
        self.storage.save_interview_result(state1)

        user2, _ = self.storage.get_or_create_user("Other")
        boeing2, _ = self.storage.get_or_create_company(user2, "Boeing")
        other_history = self.storage.load_company_history(user2, boeing2)
        self.assertEqual(len(other_history), 0)

    def test_17_interview_1_has_no_previous_comparison(self) -> None:
        comparison = self.storage.compute_historical_comparison([], current_score=75, current_strong=["Python"], current_weak=[])
        self.assertIsNone(comparison)

    def test_18_interview_2_can_compare_with_interview_1(self) -> None:
        prev_history = [{
            "interview_number": 1,
            "overall_score": 62,
            "strong_topics": ["Python"],
            "weak_topics": ["REST APIs", "OOP"],
        }]
        comparison = self.storage.compute_historical_comparison(
            prev_history,
            current_score=72,
            current_strong=["Python", "REST APIs"],
            current_weak=["OOP"],
        )
        self.assertIsNotNone(comparison)
        self.assertEqual(comparison["previous_interview_number"], 1)
        self.assertEqual(comparison["previous_score"], 62)
        self.assertEqual(comparison["current_score"], 72)
        self.assertEqual(comparison["score_change"], 10)
        self.assertIn("REST APIs", comparison["improved_topics"])
        self.assertIn("OOP", comparison["persistent_weak_topics"])

    # --- OUTPUT STRUCTURE TESTS (38-40) ---
    def test_38_and_39_canonical_output_files_and_hierarchy(self) -> None:
        user, _ = self.storage.get_or_create_user("Anjan")
        company, _ = self.storage.get_or_create_company(user, "Boeing")
        state = self._mock_state(user, company, 1)
        state.resume_analysis = {"scores": {"overall_score": 80}, "matched_skills": ["python"]}
        state.research_results = [{"mode": "offline"}]

        intake_p = self.storage.save_intake(state)
        analysis_p = self.storage.save_resume_analysis(state)
        research_p = self.storage.save_research(state)
        questions_p = self.storage.save_questions(state)
        result_p = self.storage.save_interview_result(state)
        score_p = self.storage.save_overall_score(state)
        # Simulate PDF creation in interview dir
        pdf_p = self.storage.interview_directory(state) / "improved_resume.pdf"
        pdf_p.write_bytes(b"%PDF-mock")

        interview_dir = self.storage.interview_directory(state)
        expected_dir = self.output_dir / "anjan" / "boeing" / "interview_1"
        self.assertEqual(interview_dir.resolve(), expected_dir.resolve())

        # Check only the 7 expected files exist
        created_files = {f.name for f in interview_dir.iterdir() if f.is_file()}
        expected_files = {
            "intake.json",
            "resume_analysis.json",
            "research.json",
            "questions.json",
            "interview_result.json",
            "overall_score.json",
            "improved_resume.pdf",
        }
        self.assertEqual(created_files, expected_files)

    def test_40_json_is_valid_and_structured(self) -> None:
        user, _ = self.storage.get_or_create_user("Anjan")
        company, _ = self.storage.get_or_create_company(user, "Boeing")
        state = self._mock_state(user, company, 1)
        self.storage.save_interview_result(state)
        self.storage.save_overall_score(state)

        result_path = self.storage.interview_directory(state) / "interview_result.json"
        score_path = self.storage.interview_directory(state) / "overall_score.json"

        result_json = json.loads(result_path.read_text(encoding="utf-8"))
        self.assertIn("interview", result_json)
        self.assertEqual(result_json["interview"]["interview_number"], 1)
        self.assertEqual(result_json["interview"]["company"], "Boeing")
        self.assertEqual(result_json["interview"]["questions"][0]["number"], 1)

        score_json = json.loads(score_path.read_text(encoding="utf-8"))
        self.assertEqual(score_json["user"], "Anjan")
        self.assertEqual(score_json["company"], "Boeing")
        self.assertEqual(score_json["interview_number"], 1)

    def _mock_state(
        self,
        user,
        company,
        interview_num: int,
        score: int = 70,
        weak: list[str] | None = None,
        strong: list[str] | None = None,
    ) -> InterviewState:
        q = InterviewQuestion(
            text="What is a REST API?", company=company.display_name, role="Software Developer",
            topic="REST APIs", subtopic="Fundamentals", difficulty=Difficulty.BEGINNER,
            question_type="technical", source="offline", source_url=None,
            confidence="HIGH", expected_concepts=["HTTP", "stateless"], level="Easy",
            grounding=["role"], question_id="q1", number=1,
        )
        state = InterviewState(
            resume_path=Path("mock_resume.txt"), jd_path=Path("mock_jd.txt"),
            company=company.display_name, role="Software Developer",
            difficulty=Difficulty.BEGINNER, num_questions=1,
            user_profile=user, company_record=company,
            interview_number=interview_num,
        )
        state.selected_questions = [q]
        state.question_pool = [q]
        state.answers = [{"question_id": "q1", "answer": "A REST API is stateless."}]
        state.evaluations = [{
            "question_id": "q1", "score": 7, "feedback": "Good answer.",
            "strengths": ["Stateless concept"], "missing_concepts": [], "topics_to_prepare": [],
        }]
        state.batch_evaluation = {
            "overall_score": score,
            "strong_topics": strong or ["Python"],
            "weak_topics": weak or ["REST APIs"],
            "preparation_topics": ["HTTP methods"],
        }
        return state


if __name__ == "__main__":
    unittest.main()
