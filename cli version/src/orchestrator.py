"""The orchestrator owns workflow state and chooses the next agent action."""

from __future__ import annotations

from pathlib import Path

from src.config import AppConfig
from src.models import InterviewState
from src.providers.factory import create_llm_provider
from src.agents.resume_agent import ResumeAgent
from src.agents.resume_writer_agent import ResumeWriterAgent
from src.agents.research_agent import ResearchAgent
from src.agents.interview_agent import InterviewAgent
from src.agents.report_agent import ReportAgent
from src.agents.evaluation_agent import EvaluationAgent
from src.pdf.resume_pdf import ResumePdfGenerator
from src.parsers.document_parser import DocumentParser
from src.storage.local_storage import LocalStorage
from src.research.question_selector import QuestionSelector
from src.scoring.resume_validator import ResumeValidator
from src.progress import WorkflowProgress


class InterviewOrchestrator:
    def __init__(self, config: AppConfig) -> None:
        self._provider = create_llm_provider(config)
        self._parser = DocumentParser()
        self._resume_agent = ResumeAgent(self._provider, config.offline_mode)
        self._resume_writer = ResumeWriterAgent()
        self._resume_validator = ResumeValidator()
        self._research_agent = ResearchAgent(self._provider, config.offline_mode)
        self._question_selector = QuestionSelector()
        self._interview_agent = InterviewAgent()
        self._evaluation_agent = EvaluationAgent(self._provider, config.offline_mode)
        self._report_agent = ReportAgent(self._provider, config.offline_mode)
        self._pdf_generator = ResumePdfGenerator()
        self._storage = LocalStorage(config.output_dir)
        self._progress = WorkflowProgress()

    def run_intake(self, state: InterviewState) -> Path:
        """Run only the actions whose required input is already available.

        Later stages will extend this method with analysis, research, question
        selection, interviewing, and reporting actions.
        """
        print("[1/2] Parsing resume...")
        state.parsed_resume = self._parser.parse(state.resume_path)
        print("[2/2] Parsing job description...")
        state.parsed_jd = self._parser.parse(state.jd_path)
        return self._storage.save_intake(state)

    def run_resume_analysis(self, state: InterviewState) -> tuple[Path, dict]:
        """Execute the first useful agent workflow after input collection."""
        state.parsed_resume = self._run_stage(1, "Parsing resume", lambda: self._parser.parse(state.resume_path))
        state.parsed_jd = self._run_stage(2, "Parsing job description", lambda: self._parser.parse(state.jd_path))

        def extract_facts() -> None:
            state.resume_profile = self._resume_agent.extract_resume(state.parsed_resume.text)
            state.job_requirements = self._resume_agent.extract_job_requirements(state.parsed_jd.text, state.role)

        self._run_stage(3, "Extracting resume and job facts", extract_facts)
        state.resume_analysis = self._run_stage(
            4, "Calculating reproducible match score",
            lambda: self._resume_agent.analyze(state.resume_profile, state.job_requirements),
        )
        self._storage.save_intake(state)
        return self._storage.save_resume_analysis(state), state.resume_analysis

    def run_resume_improvement(self, state: InterviewState) -> Path:
        if not state.resume_profile or not state.resume_analysis:
            raise ValueError("Resume analysis must run before resume improvement.")
        raw_text = state.parsed_resume.text if state.parsed_resume else ""

        def generate_and_validate():
            improved = self._resume_writer.write(
                state.resume_profile, state.resume_analysis, state.role, raw_text=raw_text
            )
            val_result, repaired_content = self._resume_validator.validate_and_repair(
                raw_text, state.resume_profile, improved.content
            )
            if not val_result.is_valid:
                raise ValueError(f"Resume validation failed: {val_result.error_message}")
            improved.content = repaired_content
            return improved

        state.improved_resume = self._run_stage(
            5, "Generating supported improved-resume PDF", generate_and_validate
        )
        idir = self._storage.interview_directory(state)
        pdf_path = self._pdf_generator.generate(state.improved_resume.content, idir / "improved_resume.pdf")
        state.improved_resume_path = str(pdf_path)
        return pdf_path

    def run_research_and_question_selection(self, state: InterviewState) -> tuple[Path, Path]:
        if state.job_requirements is None:
            raise ValueError("Job requirements must be extracted before research.")
        state.research_results, state.question_pool = self._run_stage(
            6, "Researching interview material",
            lambda: self._research_agent.research(
                state.company, state.role, state.difficulty, state.job_requirements, state.num_questions, state.resume_profile,
            ),
        )
        state.selected_questions = self._run_stage(
            7, "Selecting diverse interview questions",
            lambda: self._question_selector.select(
                state.question_pool, state.job_requirements.skills, state.num_questions,
                state.difficulty, state.resume_profile, state.company, state.role,
                state.previous_history,
            ),
        )
        state.research_context = {
            "company": state.company,
            "role": state.role,
            "difficulty": state.difficulty.value,
            "jd_topics": state.job_requirements.skills,
            "resume_topics": _resume_topics(state),
            "candidate_profile": _candidate_profile(state),
            "research": state.research_results,
        }
        return self._storage.save_research(state), self._storage.save_questions(state)

    def run_interview_and_report(self, state: InterviewState, answer_provider) -> tuple[Path, Path, dict]:
        if not state.selected_questions:
            raise ValueError("Questions must be selected before starting the interview.")
        state.answers = self._run_stage(
            8, "Conducting text-based mock interview",
            lambda: self._interview_agent.conduct(state.selected_questions, answer_provider),
            animate=False,
        )
        print("\nEvaluating all answers...", flush=True)
        state.evaluations, state.batch_evaluation = self._run_stage(
            9, "Evaluating all interview answers",
            lambda: self._evaluation_agent.evaluate_batch(
                state.selected_questions, state.answers, state.research_context,
            ),
        )
        state.final_report = self._run_stage(
            10, "Generating final report and recommendations",
            lambda: self._report_agent.create_report(state.evaluations, state.research_results, state),
        )

        batch = state.batch_evaluation or {}
        overall_score = round(float(batch.get("overall_score", 0)))
        if overall_score <= 10 and state.evaluations:
            overall_score = round(float(batch.get("overall_score", 0)) * 10)

        state.historical_comparison = self._storage.compute_historical_comparison(
            state.previous_history,
            overall_score,
            batch.get("strong_topics", []),
            batch.get("weak_topics", []),
        )

        result_path = self._storage.save_interview_result(state)
        score_path = self._storage.save_overall_score(state)
        self._progress.complete()
        return result_path, score_path, state.final_report

    def _run_stage(self, step: int, label: str, action, animate: bool = True):
        self._progress.start(step, label, animate=animate)
        try:
            result = action()
        except Exception as error:
            self._progress.failed(step, label, error)
            raise
        self._progress.finish(step, label)
        return result


def _resume_topics(state: InterviewState) -> list[str]:
    resume = state.resume_profile
    if resume is None:
        return []
    return list(dict.fromkeys(
        resume.skills + resume.programming_languages + resume.frameworks + resume.databases + resume.tools
    ))


def _candidate_profile(state: InterviewState) -> dict[str, object]:
    resume = state.resume_profile
    if resume is None:
        return {}
    return {
        "name": resume.name,
        "skills": _resume_topics(state),
        "projects": resume.projects,
        "experience": resume.experience,
        "education": resume.education,
    }
