# Complete Guide: Online and Offline Interview Agent

## What this project does

The program accepts a resume, job description, company, role, interview difficulty, and question count. It then parses the documents, compares resume evidence against the JD, creates an improved resume PDF, researches interview material, runs a typed mock interview, evaluates answers, and saves a report.

`main.py` starts the application. `InterviewOrchestrator` holds the shared `InterviewState` and calls the specialized agents in order.

```text
main.py
  -> InterviewOrchestrator
  -> document parser
  -> ResumeAgent
  -> scoring + PDF generator
  -> ResearchAgent + QuestionSelector
  -> InterviewAgent + EvaluationAgent
  -> ReportAgent + local storage
```

## 1. Choose the mode

Near the top of [main.py](main.py) is this setting:

```python
OFFLINE_MODE = False
```

Use `False` for online mode. It uses Gemini and Google Search grounding. Use `True` for offline mode. Offline mode uses only the hardcoded material in `src/offline/`.

The command `python main.py --offline` also turns on offline mode for that one run.

## 2. Online mode requirements

You need:

1. Python 3.10 or newer.
2. Internet access.
3. A Gemini API key from Google AI Studio or Google Cloud.
4. Billing or API quota that supports the selected Gemini model.
5. A resume/CV and a job-description file.

Install dependencies from the project terminal:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
Copy-Item .env.example .env
```

Open `.env` and change only this line:

```text
GEMINI_API_KEY=your_key_here
```

Do not add quotes around the key. Do not share the `.env` file or commit it to Git.

The other `.env` fields select the provider and models:

```text
INTERVIEW_AGENT_LLM_PROVIDER=gemini
INTERVIEW_AGENT_MODEL=gemini-3.8-flash
INTERVIEW_AGENT_MAX_RETRIES=3
INTERVIEW_AGENT_OUTPUT_DIR=output
INTERVIEW_AGENT_INPUT_DIR=input_files
```

The project uses Gemini structured output so that agents receive defined JSON fields instead of arbitrary text. It uses Google Search grounding for public-source research. See the official [Gemini structured-output guide](https://ai.google.dev/gemini-api/docs/structured-output) and [Google Search grounding guide](https://ai.google.dev/gemini-api/docs/google-search).

## 3. Input files

Place your documents in `input_files/`. The program accepts `.txt`, `.md`, `.pdf`, and `.docx` files.

Example:

```text
input_files\my_resume.pdf
input_files\backend_developer_jd.pdf
```

PDFs must have selectable text. A scanned image-only PDF needs OCR before the parser can use it.

Start online mode from PowerShell or the VS Code Terminal:

```powershell
.\.venv\Scripts\python.exe main.py
```

Do not run from an editor Output pane because it cannot accept typed answers.

The application asks these questions:

```text
Resume path (.pdf, .docx, .txt, .md):
Job description path (.pdf, .docx, .txt, .md):
Company:
Role:
Difficulty (Beginner / Intermediate / Advanced):
Number of questions (5 / 10 / 15):
```

During the mock interview, type an answer after each `CANDIDATE:` prompt and press Enter.

## 4. What each online agent does

| Component | File | Online behavior |
| --- | --- | --- |
| Startup | `main.py` | Reads inputs, picks the mode, validates configuration. |
| Orchestrator | `src/orchestrator.py` | Calls agents in the required order and updates shared state. |
| Provider | `src/providers/gemini_provider.py` | Calls Gemini and validates JSON output. |
| Resume Agent | `src/agents/resume_agent.py` | Extracts resume facts and JD requirements with structured output. |
| Scorer | `src/scoring/resume_scorer.py` | Calculates the numeric score from extracted evidence and fixed weights. |
| Resume Writer | `src/agents/resume_writer_agent.py` | Reorders only facts found in the resume. |
| PDF Generator | `src/pdf/resume_pdf.py` | Renders the improved resume to PDF. |
| Research Agent | `src/agents/research_agent.py` | Uses one comprehensive web-research phase, saves returned source URLs, and builds a reusable candidate question pool. |
| Selector | `src/research/question_selector.py` | Ranks relevant, diverse questions once before the interview, with difficulty progression and resume-balance limits. |
| Interview Agent | `src/agents/interview_agent.py` | Shows questions and collects answers in the CLI. |
| Evaluation Agent | `src/agents/evaluation_agent.py` | Makes one structured batch evaluation call after every answer has been collected. |
| Report Agent | `src/agents/report_agent.py` | Combines scores and reuses collected source-backed preparation resources without a default second web search. |
| Storage | `src/storage/local_storage.py` | Writes every result to the current run folder. |

## 5. How the score works

The LLM extracts skills and sections from your documents. The numeric resume score is then calculated with visible weights:

| Component | Weight |
| --- | ---: |
| Skill match | 30% |
| JD alignment | 20% |
| Keyword coverage | 15% |
| Technical alignment | 15% |
| Project relevance | 10% |
| Experience relevance | 10% |

The calculation is reproducible for a given set of extracted facts. A missing skill means it was not found in the supplied resume. It does not prove that you do not know the skill.

The interview loop only collects and stores answers. After the final answer, one LLM batch request evaluates every question-answer pair with separate correctness, completeness, depth, reasoning, clarity, feedback, and preparation topics. It is useful feedback for preparation and is not a hiring decision.

## 6. Web research and sources

Online research calls Google Search grounding through Gemini. `research.json` stores returned URLs and titles. Questions created directly from those sources keep the matching URL in `questions.json`.

When the source set cannot provide enough company-specific questions, the program creates additional questions from the JD through the LLM. Those questions are labelled `LLM-generated from the job description` and have no fake source URL. The final report first reuses these collected verified sources for preparation resources; it does not automatically start another Google Search.

If Google Search research reaches HTTP 429, the workflow records the temporary research outage and continues with generated questions grounded only in the supplied resume, JD, company, and role. A source returned before a later quota failure is retained in the report, but fallback questions are never labelled as sourced from it.

## 7. Offline mode

Everything hardcoded for the offline demo is inside `src/offline/`:

| Folder/file | Purpose |
| --- | --- |
| `sample_data/` | Demo resume, JD, and scripted answers. |
| `skill_catalog.py` | Local phrase list for skill extraction. |
| `question_bank.py` | Fixed conceptual questions. |
| `evaluation.py` | Local answer-scoring rules. |
| `resources.py` | Fixed learning-resource links. |
| `mock_provider.py` | Provider placeholder with no API calls. |

Run the complete offline demo:

```powershell
python main.py --offline --resume src/offline/sample_data/sample_resume.txt --jd src/offline/sample_data/sample_job_description.txt --company Contoso --role "Junior Python Developer" --difficulty Beginner --questions 5 --answers-file src/offline/sample_data/sample_answers.txt
```

## 8. Output files

Each run creates `output/runs/<run-id>/`.

| File | Contents |
| --- | --- |
| `intake.json` | Inputs, paths, company, role, difficulty, and question count. |
| `resume_analysis.json` | Extracted match evidence, weights, score, strengths, gaps, and recommendations. |
| `improved_resume.txt` | Reordered factual resume content. |
| `improved_resume.pdf` | PDF version of the improved resume. |
| `research.json` | Online research summary and returned source URLs. |
| `questions.json` | Question pool details and selected questions. |
| `interview_result.json` | Candidate answers, per-question evaluations, and the batch evaluation summary. |
| `final_report.json` | Machine-readable final report. |
| `final_report.md` | Readable final report and preparation resources. |

## 9. Troubleshooting

| Message | Fix |
| --- | --- |
| `Online mode requires GEMINI_API_KEY` | Add the key to `.env`, save it, then run again. |
| `Gemini support is missing` | Run `python -m pip install -r requirements.txt`. |
| `Gemini rate limit or quota was reached (HTTP 429)` | The web-research stage falls back to resume/JD/role-grounded questions. A batch-evaluation quota failure uses a local expected-concept fallback so the final report can still be completed. Long quota waits are not repeatedly retried. |
| `Gemini rejected the request (HTTP 400)` | Update dependencies with `python -m pip install -r requirements.txt`, then verify that the configured model is enabled for the key. |
| `File not found` | Use the correct full path or put files in `input_files/`. |
| `No readable text was found` | Convert a scanned PDF with OCR, or use DOCX/TXT. |
| `Resume path:` waits | Type the file path and press Enter. |
| `Could not prepare enough questions` | Try again, choose fewer questions, or improve the JD text. |

## 10. Before your first online run

1. Put the resume and JD in `input_files/`.
2. Install requirements.
3. Add `GEMINI_API_KEY` to `.env`.
4. Keep `OFFLINE_MODE = False`.
5. Run `python main.py` from a terminal.
6. Inspect `research.json` and `questions.json` after the run to verify the sources and selected questions.
