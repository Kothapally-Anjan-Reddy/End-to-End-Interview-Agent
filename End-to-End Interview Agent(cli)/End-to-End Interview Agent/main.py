"""Command-line entry point for the End-to-End AI Interview Agent."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from src.config import AppConfig
from src.models import Difficulty, InterviewState
from src.orchestrator import InterviewOrchestrator
from src.storage.local_storage import LocalStorage


# Set True for the hardcoded fallback in src/offline. Keep False for online mode.
OFFLINE_MODE = False


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="End-to-End AI Interview Agent")
    parser.add_argument("--user", help="User name")
    parser.add_argument("--company", help="Target company")
    parser.add_argument("--role", help="Target role")
    parser.add_argument("--resume", type=Path, help="Path to resume (.txt, .md, .pdf, .docx)")
    parser.add_argument("--jd", type=Path, help="Path to job description (.txt, .md, .pdf, .docx)")
    parser.add_argument("--difficulty", choices=[item.value for item in Difficulty])
    parser.add_argument("--questions", type=int, choices=[5, 10, 15])
    parser.add_argument("--offline", action="store_true", help="Skip live web search and use local fallback questions")
    parser.add_argument("--answers-file", type=Path, help="Optional text file with one answer per line for a non-interactive run")
    return parser

# Checking for Inputs and Paths:

def prompt_required(label: str) -> str:
    while True:
        value = input(f"{label}: ").strip()
        if value:
            return value
        print(f"{label} is required. Please try again.")


def prompt_path(label: str, supplied: Path | None) -> Path:
    candidate = supplied
    while candidate is None or not candidate.is_file():
        if candidate is not None:
            print(f"File not found: {candidate}")
        candidate = Path(prompt_required(label)).expanduser()
    return candidate.resolve()


def collect_state(args: argparse.Namespace, storage: LocalStorage) -> InterviewState:
    mode = "OFFLINE" if OFFLINE_MODE or args.offline else "ONLINE"
    print(f"\nEnd-to-End AI Interview Agent - {mode} mode\n")

    # 1. User identification
    user_input = args.user or prompt_required("Enter user name")
    user_profile, created_user = storage.get_or_create_user(user_input)
    if created_user:
        print("User not found.")
        print(f"Creating new user: {user_profile.display_name}")
    else:
        print(f"User found: {user_profile.display_name}")

    # 2. Company identification
    company_input = args.company or prompt_required("Enter company name")
    company_record, created_comp = storage.get_or_create_company(user_profile, company_input)
    if not created_comp and company_record.total_interviews > 0:
        print(f"Previous {company_record.display_name} interviews found.")
    else:
        print(f"No previous {company_record.display_name} interview found for {user_profile.display_name}.")
        print("Starting a new company interview history.")

    # 3. Interview numbering scoped to user + company
    interview_number = storage.get_next_interview_number(user_profile, company_record)
    previous_history = storage.load_company_history(user_profile, company_record)
    print(f"\nStarting Interview {interview_number} for {user_profile.display_name} at {company_record.display_name}\n")

    # 4. Remaining inputs
    resume_path = prompt_path("Resume path (.pdf, .docx, .txt, .md)", args.resume)
    jd_path = prompt_path("Job description path (.pdf, .docx, .txt, .md)", args.jd)
    role = args.role or prompt_required("Role")

    difficulty_value = args.difficulty or prompt_required(
        "Difficulty (Beginner / Intermediate / Advanced)"
    )
    try:
        difficulty = Difficulty(difficulty_value.strip().title())
    except ValueError as error:
        raise ValueError("Difficulty must be Beginner, Intermediate, or Advanced.") from error

    questions = args.questions
    if questions is None:
        questions_raw = prompt_required("Number of questions (5 / 10 / 15)")
        try:
            questions = int(questions_raw)
        except ValueError as error:
            raise ValueError("Number of questions must be 5, 10, or 15.") from error
    if questions not in {5, 10, 15}:
        raise ValueError("Number of questions must be 5, 10, or 15.")

    return InterviewState(
        resume_path=resume_path,
        jd_path=jd_path,
        company=company_record.display_name,
        role=role,
        difficulty=difficulty,
        num_questions=questions,
        user_profile=user_profile,
        company_record=company_record,
        interview_number=interview_number,
        previous_history=previous_history,
    )


def main() -> int:
    args = build_parser().parse_args()
    try:
        config = AppConfig.from_environment(offline_mode=OFFLINE_MODE or args.offline)
        config.input_dir.mkdir(parents=True, exist_ok=True)
        config.validate()
        storage = LocalStorage(config.output_dir)
        state = collect_state(args, storage)
        orchestrator = InterviewOrchestrator(config)
        analysis_path, analysis = orchestrator.run_resume_analysis(state)
        resume_path = orchestrator.run_resume_improvement(state)
        research_path, questions_path = orchestrator.run_research_and_question_selection(state)
        answer_provider = _answer_provider(args.answers_file)
        result_path, score_path, report = orchestrator.run_interview_and_report(state, answer_provider)
    except KeyboardInterrupt:
        print("\nInterview stopped. No final report was created.", file=sys.stderr)
        return 130
    except (OSError, ValueError, RuntimeError, EOFError) as error:
        print(f"\nCould not complete the workflow: {error}", file=sys.stderr)
        print("Read 'complete guide.md' for setup and input instructions.", file=sys.stderr)
        return 1

    print("\nInterview workflow complete.")
    user_name = state.user_profile.display_name if state.user_profile else "User"
    print(f"User: {user_name}")
    print(f"Company: {state.company}")
    print(f"Interview Number: {state.interview_number}")
    print(f"Overall match score: {analysis['scores']['overall_score']}/100")
    print("Matched skills:", ", ".join(analysis["matched_skills"]) or "None detected")
    print("Missing relevant skills:", ", ".join(analysis["missing_relevant_skills"]) or "None detected")
    print(f"Saved analysis: {analysis_path}")
    print(f"Saved improved resume PDF: {resume_path}")
    print(f"Saved research record: {research_path}")
    print(f"Saved {len(state.selected_questions)} selected questions: {questions_path}")
    print(f"Final interview score: {report['overall_score']}/100")
    if state.historical_comparison:
        hc = state.historical_comparison
        print(
            f"Historical progression (Interview {hc['previous_interview_number']} -> {state.interview_number}): "
            f"Score change: {hc['score_change']:+d} ({hc['previous_score']} -> {hc['current_score']})"
        )
        if hc["improved_topics"]:
            print("Improved topics:", ", ".join(hc["improved_topics"]))
        if hc["persistent_weak_topics"]:
            print("Persistent weak topics:", ", ".join(hc["persistent_weak_topics"]))
    print(f"Saved interview results: {result_path}")
    print(f"Saved overall score: {score_path}")
    return 0


def _answer_provider(answers_file: Path | None):
    if answers_file is None:
        def interactive_answer(_: int) -> str:
            return input("CANDIDATE: ").strip()
        return interactive_answer

    answers = answers_file.read_text(encoding="utf-8").splitlines()

    def saved_answer(index: int) -> str:
        if index >= len(answers):
            raise ValueError("Answers file has fewer lines than selected interview questions.")
        print(f"CANDIDATE: {answers[index]}")
        return answers[index].strip()

    return saved_answer


if __name__ == "__main__":
    raise SystemExit(main())
