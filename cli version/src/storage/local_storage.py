"""Canonical local JSON persistence implementing User -> Company -> Interview hierarchy."""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from src.models import CompanyRecord, InterviewState, UserProfile


def _slugify(text: str) -> str:
    slug = re.sub(r"[^\w]+", "_", text.strip().lower()).strip("_")
    return slug or "default"


class LocalStorage:
    def __init__(self, output_dir: Path) -> None:
        self._output_dir = output_dir

    @property
    def output_dir(self) -> Path:
        return self._output_dir

    def user_directory(self, user: UserProfile) -> Path:
        slug = _slugify(user.display_name)
        user_dir = self._output_dir / slug
        user_dir.mkdir(parents=True, exist_ok=True)
        return user_dir

    def company_directory(self, user: UserProfile, company: CompanyRecord) -> Path:
        user_dir = self.user_directory(user)
        comp_slug = _slugify(company.display_name)
        comp_dir = user_dir / comp_slug
        comp_dir.mkdir(parents=True, exist_ok=True)
        return comp_dir

    def get_or_create_user(self, name: str) -> tuple[UserProfile, bool]:
        name_clean = name.strip()
        normalized_lookup = name_clean.casefold()
        self._output_dir.mkdir(parents=True, exist_ok=True)

        # Inspect existing users in output directory
        for child in self._output_dir.iterdir():
            if child.is_dir():
                profile_file = child / "profile.json"
                if profile_file.exists():
                    try:
                        data = json.loads(profile_file.read_text(encoding="utf-8"))
                        if str(data.get("display_name", "")).strip().casefold() == normalized_lookup:
                            user = UserProfile(
                                user_id=data["user_id"],
                                display_name=data["display_name"],
                                created_at=data.get("created_at", datetime.now(timezone.utc).isoformat()),
                                updated_at=data.get("updated_at", datetime.now(timezone.utc).isoformat()),
                            )
                            return user, False
                    except (json.JSONDecodeError, KeyError):
                        continue

        # Create new user
        now_str = datetime.now(timezone.utc).isoformat()
        user_id = f"usr_{uuid4().hex[:12]}"
        user = UserProfile(
            user_id=user_id,
            display_name=name_clean,
            created_at=now_str,
            updated_at=now_str,
        )
        user_dir = self.user_directory(user)
        profile_path = user_dir / "profile.json"
        profile_path.write_text(json.dumps(user.to_dict(), indent=2, ensure_ascii=False), encoding="utf-8")
        return user, True

    def get_or_create_company(self, user: UserProfile, company_name: str) -> tuple[CompanyRecord, bool]:
        company_clean = company_name.strip()
        normalized_lookup = company_clean.casefold()
        user_dir = self.user_directory(user)

        for child in user_dir.iterdir():
            if child.is_dir():
                comp_file = child / "company.json"
                if comp_file.exists():
                    try:
                        data = json.loads(comp_file.read_text(encoding="utf-8"))
                        if str(data.get("display_name", "")).strip().casefold() == normalized_lookup:
                            comp = CompanyRecord(
                                company_id=data["company_id"],
                                user_id=user.user_id,
                                display_name=data["display_name"],
                                normalized_name=data.get("normalized_name", normalized_lookup),
                                total_interviews=int(data.get("total_interviews", 0)),
                                created_at=data.get("created_at", datetime.now(timezone.utc).isoformat()),
                                updated_at=data.get("updated_at", datetime.now(timezone.utc).isoformat()),
                            )
                            return comp, False
                    except (json.JSONDecodeError, KeyError):
                        continue

        # Create new company record scoped to user
        now_str = datetime.now(timezone.utc).isoformat()
        company_id = f"cmp_{uuid4().hex[:12]}"
        company = CompanyRecord(
            company_id=company_id,
            user_id=user.user_id,
            display_name=company_clean,
            normalized_name=normalized_lookup,
            total_interviews=0,
            created_at=now_str,
            updated_at=now_str,
        )
        comp_dir = self.company_directory(user, company)
        comp_path = comp_dir / "company.json"
        comp_path.write_text(json.dumps(company.to_dict(), indent=2, ensure_ascii=False), encoding="utf-8")
        return company, True

    def get_next_interview_number(self, user: UserProfile, company: CompanyRecord) -> int:
        comp_dir = self.company_directory(user, company)
        existing_numbers = []
        for child in comp_dir.iterdir():
            if child.is_dir() and child.name.startswith("interview_"):
                suffix = child.name[len("interview_"):]
                if suffix.isdigit():
                    existing_numbers.append(int(suffix))
        if existing_numbers:
            return max(max(existing_numbers), company.total_interviews) + 1
        return max(1, company.total_interviews + 1)

    def load_company_history(self, user: UserProfile, company: CompanyRecord) -> list[dict[str, Any]]:
        comp_dir = self.company_directory(user, company)
        interviews: list[dict[str, Any]] = []

        interview_dirs = []
        for child in comp_dir.iterdir():
            if child.is_dir() and child.name.startswith("interview_"):
                suffix = child.name[len("interview_"):]
                if suffix.isdigit():
                    interview_dirs.append((int(suffix), child))

        interview_dirs.sort(key=lambda item: item[0])

        for num, idir in interview_dirs:
            score_file = idir / "overall_score.json"
            result_file = idir / "interview_result.json"

            overall_score = 0
            strong_topics: list[str] = []
            weak_topics: list[str] = []
            prep_topics: list[str] = []
            questions: list[str] = []

            if score_file.exists():
                try:
                    sdata = json.loads(score_file.read_text(encoding="utf-8"))
                    overall_score = int(sdata.get("overall_score", 0))
                    strong_topics = list(sdata.get("strong_topics", []))
                    weak_topics = list(sdata.get("weak_topics", []))
                    prep_topics = list(sdata.get("preparation_topics", []))
                except (json.JSONDecodeError, ValueError):
                    pass

            if result_file.exists():
                try:
                    rdata = json.loads(result_file.read_text(encoding="utf-8"))
                    interview_obj = rdata.get("interview", {})
                    if not overall_score and "evaluation_summary" in interview_obj:
                        es = interview_obj["evaluation_summary"]
                        overall_score = int(es.get("overall_score", 0))
                        strong_topics = strong_topics or list(es.get("strong_topics", []))
                        weak_topics = weak_topics or list(es.get("weak_topics", []))
                        prep_topics = prep_topics or list(es.get("preparation_topics", []))
                    q_list = interview_obj.get("questions", [])
                    questions = [q.get("question", "") for q in q_list if isinstance(q, dict)]
                except (json.JSONDecodeError, ValueError):
                    pass

            interviews.append({
                "interview_number": num,
                "overall_score": overall_score,
                "strong_topics": strong_topics,
                "weak_topics": weak_topics,
                "preparation_topics": prep_topics,
                "questions": questions,
            })

        return interviews

    def compute_historical_comparison(
        self,
        previous_history: list[dict[str, Any]],
        current_score: int,
        current_strong: list[str],
        current_weak: list[str],
    ) -> dict[str, Any] | None:
        if not previous_history:
            return None

        previous = previous_history[-1]
        prev_num = previous.get("interview_number", 1)
        prev_score = int(previous.get("overall_score", 0))
        prev_weak = set(previous.get("weak_topics", []))

        current_weak_set = set(current_weak)
        current_strong_set = set(current_strong)

        score_change = current_score - prev_score

        # Improved topics: previously weak, but no longer in weak topics, or now strong
        improved = sorted(prev_weak - current_weak_set)
        # Persistent weak topics: weak previously and still weak currently
        persistent = sorted(prev_weak & current_weak_set)

        return {
            "previous_interview_number": prev_num,
            "previous_score": prev_score,
            "current_score": current_score,
            "score_change": score_change,
            "improved_topics": improved,
            "persistent_weak_topics": persistent,
        }

    def interview_directory(self, state: InterviewState) -> Path:
        if state.user_profile and state.company_record:
            comp_dir = self.company_directory(state.user_profile, state.company_record)
            target = comp_dir / f"interview_{state.interview_number}"
        elif state.user_profile:
            user_dir = self.user_directory(state.user_profile)
            comp_slug = _slugify(state.company)
            target = user_dir / comp_slug / f"interview_{state.interview_number}"
        else:
            target = self.run_directory(state.run_id)
        target.mkdir(parents=True, exist_ok=True)
        return target

    def save_intake(self, state: InterviewState) -> Path:
        idir = self.interview_directory(state)
        intake_path = idir / "intake.json"
        intake_path.write_text(
            json.dumps(state.intake_record(), indent=2, ensure_ascii=False), encoding="utf-8"
        )
        return intake_path.resolve()

    def save_resume_analysis(self, state: InterviewState) -> Path:
        if state.resume_analysis is None:
            raise ValueError("Cannot save analysis before it has been created.")
        idir = self.interview_directory(state)
        analysis_path = idir / "resume_analysis.json"
        analysis_path.write_text(
            json.dumps(state.resume_analysis, indent=2, ensure_ascii=False), encoding="utf-8"
        )
        return analysis_path.resolve()

    def save_research(self, state: InterviewState) -> Path:
        idir = self.interview_directory(state)
        path = idir / "research.json"
        path.write_text(json.dumps(state.research_results, indent=2, ensure_ascii=False), encoding="utf-8")
        return path.resolve()

    def save_questions(self, state: InterviewState) -> Path:
        idir = self.interview_directory(state)
        path = idir / "questions.json"
        payload = {
            "pool_size": len(state.question_pool),
            "question_pool": [question.to_dict() for question in state.question_pool],
            "selected_questions": [question.to_dict() for question in state.selected_questions],
        }
        path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
        return path.resolve()

    def save_interview_result(self, state: InterviewState) -> Path:
        idir = self.interview_directory(state)
        path = idir / "interview_result.json"

        # Build questions array with 1-based sequential numbering
        eval_by_id = {
            item.get("question_id"): item
            for item in state.evaluations if isinstance(item, dict) and item.get("question_id")
        }
        answer_by_id = {
            item.get("question_id"): item.get("answer", "")
            for item in state.answers if isinstance(item, dict) and item.get("question_id")
        }

        questions_output = []
        for index, question in enumerate(state.selected_questions, start=1):
            qid = question.question_id or f"q{index}"
            ans = answer_by_id.get(qid)
            if ans is None and index <= len(state.answers) and isinstance(state.answers[index - 1], dict):
                ans = state.answers[index - 1].get("answer", "")

            ev = eval_by_id.get(qid)
            if ev is None and index <= len(state.evaluations) and isinstance(state.evaluations[index - 1], dict):
                ev = state.evaluations[index - 1]
            ev = ev or {}

            eval_dict = {
                "score": ev.get("score", 0),
                "feedback": ev.get("feedback", ""),
                "strengths": ev.get("strengths", []),
                "missing_concepts": ev.get("missing_concepts", []),
                "topics_to_prepare": ev.get("topics_to_prepare", []),
            }

            questions_output.append({
                "number": index,
                "question_id": qid,
                "topic": question.topic,
                "difficulty": question.level.lower(),
                "question": question.text,
                "answer": ans or "",
                "evaluation": eval_dict,
            })

        batch = state.batch_evaluation or {}
        overall_score = round(float(batch.get("overall_score", 0)))
        if overall_score <= 10 and state.evaluations:
            overall_score = round(float(batch.get("overall_score", 0)) * 10)

        strong_topics = list(batch.get("strong_topics", []))
        weak_topics = list(batch.get("weak_topics", []))
        prep_topics = list(batch.get("preparation_topics", []))

        interview_data = {
            "interview_id": state.interview_id,
            "interview_number": state.interview_number,
            "company": state.company,
            "role": state.role,
            "difficulty": state.difficulty.value,
            "total_questions": len(state.selected_questions),
            "questions": questions_output,
            "evaluation_summary": {
                "overall_score": overall_score,
                "strong_topics": strong_topics,
                "weak_topics": weak_topics,
                "preparation_topics": prep_topics,
            },
            "historical_comparison": state.historical_comparison,
        }

        payload = {
            "interview": interview_data,
            "answers": state.answers,
            "evaluations": state.evaluations,
            "batch_evaluation": state.batch_evaluation,
        }

        path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")

        # Update company record total_interviews if present
        if state.user_profile and state.company_record:
            comp_record = state.company_record
            comp_record.total_interviews = max(comp_record.total_interviews, state.interview_number)
            comp_record.updated_at = datetime.now(timezone.utc).isoformat()
            comp_dir = self.company_directory(state.user_profile, comp_record)
            (comp_dir / "company.json").write_text(
                json.dumps(comp_record.to_dict(), indent=2, ensure_ascii=False), encoding="utf-8"
            )

        return path.resolve()

    def save_overall_score(self, state: InterviewState) -> Path:
        idir = self.interview_directory(state)
        path = idir / "overall_score.json"

        batch = state.batch_evaluation or {}
        overall_score = round(float(batch.get("overall_score", 0)))
        if overall_score <= 10 and state.evaluations:
            overall_score = round(float(batch.get("overall_score", 0)) * 10)

        payload = {
            "user": state.user_profile.display_name if state.user_profile else "Candidate",
            "company": state.company,
            "interview_number": state.interview_number,
            "role": state.role,
            "overall_score": overall_score,
            "strong_topics": list(batch.get("strong_topics", [])),
            "weak_topics": list(batch.get("weak_topics", [])),
            "preparation_topics": list(batch.get("preparation_topics", [])),
        }
        path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
        return path.resolve()

    # Legacy/compatibility helpers
    def run_directory(self, run_id: str) -> Path:
        run_dir = self._output_dir / "runs" / run_id
        run_dir.mkdir(parents=True, exist_ok=True)
        return run_dir

    def save_improved_resume_text(self, state: InterviewState) -> Path:
        if state.improved_resume is None:
            raise ValueError("Cannot save a resume that has not been generated.")
        text_path = self.interview_directory(state) / "improved_resume.txt"
        text_path.write_text(state.improved_resume.content, encoding="utf-8")
        return text_path.resolve()

    def save_final_report(self, state: InterviewState, markdown: str) -> Path:
        if state.final_report is None:
            raise ValueError("Cannot save a final report that has not been generated.")
        idir = self.interview_directory(state)
        json_path = idir / "final_report.json"
        json_path.write_text(json.dumps(state.final_report, indent=2, ensure_ascii=False), encoding="utf-8")
        markdown_path = idir / "final_report.md"
        markdown_path.write_text(markdown, encoding="utf-8")
        return markdown_path.resolve()
