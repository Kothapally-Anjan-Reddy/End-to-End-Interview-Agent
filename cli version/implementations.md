# End-to-End AI Interview Agent — Implementation Reference

**Audit status:** Implemented and verified where stated below  
**Audit basis:** Active imports and call sites, source inspection, test inspection, and `python -m pytest -q`  
**Application entry point:** [`main.py`](./main.py)  
**Faculty report:** [`docs/Project_Implementation_Report.pdf`](./docs/Project_Implementation_Report.pdf)

## A. Project overview

### Problem and users

The project is a command-line mock-interview agent for candidates who want to
compare a resume with a job description, prepare company/role-relevant
questions, practise answers, and receive structured feedback. It is intended
for students, job seekers, and developers preparing for repeated interviews.

### Current scope

The active implementation supports:

- interactive or command-line-supplied intake;
- `.txt`, `.md`, `.pdf`, and `.docx` document parsing;
- online Gemini extraction/research/evaluation and an offline local mode;
- deterministic resume/JD matching with an explicit weighted score;
- factual-preserving improved-resume text and PDF generation;
- research-backed or fallback question-pool generation;
- relevance, grounding, technology, duplicate, source-balance, difficulty, and
  progression filtering;
- interactive answer collection followed by one batch evaluation operation;
- JSON reports, scores, recommendations, and preparation resources;
- a user → company → interview history hierarchy and progression comparison.

### Status vocabulary

- **Implemented and verified:** supported by active code and automated tests.
- **Implemented but not fully tested:** active path exists, but coverage does not
  exercise every integration condition.
- **Partially implemented:** a controlled fallback or subset exists.
- **Planned / not implemented:** not present in the active call graph.

GUI, authentication, multi-user access control, a database backend, voice/video
interviews, and deployment infrastructure are **planned / not implemented**.

## B. Technology stack

| Technology | Confirmed use |
|---|---|
| Python 3.10+ | Application language and CLI |
| `argparse` | Command-line options in [`main.py`](./main.py) |
| `python-dotenv` | Loads `.env` configuration in [`src/config.py`](./src/config.py) |
| Google Gen AI SDK | Gemini text, structured JSON, and Google Search grounding in [`src/providers/gemini_provider.py`](./src/providers/gemini_provider.py) |
| `pypdf` | PDF text extraction |
| `python-docx` | DOCX paragraph extraction |
| ReportLab | Improved resume PDF and faculty report generation |
| JSON files | Local persistence and interchange format |
| `pytest` | Automated tests in [`tests/`](./tests/) |

Dependencies are declared in [`requirements.txt`](./requirements.txt). The
provider boundary is defined by [`src/providers/base.py`](./src/providers/base.py)
and selected by [`src/providers/factory.py`](./src/providers/factory.py).

## C. Repository structure

```text
main.py                         CLI entry point
README.md                       Setup and usage overview
complete guide.md               Existing user/developer guide
requirements.txt                Runtime dependencies
implementations.md              This verified technical reference
docs/Project_Implementation_Report.pdf
src/
  config.py                     Environment-backed immutable configuration
  models.py                     Dataclasses and workflow state
  orchestrator.py               Stage sequencing and state transitions
  progress.py                  Console progress reporting
  agents/
    resume_agent.py             Resume/JD extraction and analysis
    resume_writer_agent.py      Factual resume reordering
    research_agent.py           Web/fallback research and question pool
    interview_agent.py          Answer collection only
    evaluation_agent.py         One-pass batch evaluation
    report_agent.py             Final report and resources
  parsers/document_parser.py    TXT/MD/PDF/DOCX extraction
  pdf/resume_pdf.py             Improved resume PDF renderer
  providers/
    base.py                     LLM provider interface
    factory.py                  Online/offline provider selection
    gemini_provider.py          Gemini SDK adapter and retries
  research/question_selector.py Question eligibility and selection policy
  scoring/
    resume_scorer.py            Deterministic weighted match score
    resume_validator.py         Preservation checks and skill repair
  storage/local_storage.py      Canonical local hierarchy and JSON files
  offline/                      Local catalog, question bank, evaluator,
                                resources, and provider
tests/                          75 automated tests across eight modules
input_files/                    Example/source document location
output/                         Generated local records and reports
```

The real application entry point is `main()`. Agent modules are active only
when instantiated by [`InterviewOrchestrator`](./src/orchestrator.py).

## D. Architecture

The CLI creates configuration and storage, collects the identity and interview
settings, then delegates all workflow stages to the orchestrator. The
orchestrator owns a single mutable `InterviewState`; agents exchange typed
dataclasses and JSON-compatible dictionaries.

```mermaid
flowchart TD
    CLI[main.py CLI] --> CFG[AppConfig]
    CLI --> STORE[LocalStorage]
    CLI --> ORCH[InterviewOrchestrator]
    ORCH --> PARSER[DocumentParser]
    ORCH --> RESUME[ResumeAgent]
    ORCH --> SCORE[ResumeScorer]
    ORCH --> WRITER[ResumeWriterAgent]
    WRITER --> VALIDATE[ResumeValidator]
    ORCH --> RESEARCH[ResearchAgent]
    RESEARCH --> PROVIDER[LLMProvider]
    ORCH --> SELECT[QuestionSelector]
    ORCH --> INTERVIEW[InterviewAgent]
    ORCH --> EVAL[EvaluationAgent]
    EVAL --> PROVIDER
    ORCH --> REPORT[ReportAgent]
    REPORT --> STORE
    ORCH --> PDF[ResumePdfGenerator]
    PDF --> STORE
    PROVIDER --> GEMINI[GeminiProvider]
    PROVIDER --> OFFLINE[MockLLMProvider]
```

`GeminiProvider.web_research_json()` intentionally separates Google Search
grounding from structured JSON conversion because the SDK configuration cannot
combine those operations. Rate-limit handling preserves any sources collected
before a later structured request fails.

## E. Development and implementation pipeline

The exact historical commit sequence is not available, so the following are
logical implementation stages verified from the active call graph.

### 1. CLI intake and identity — Implemented and verified

`main.py` accepts user, company, role, document paths, difficulty, question
count, offline mode, and an optional answers file. Missing values are prompted.
`LocalStorage` creates or loads a case-insensitive user and company record.
Interview numbering is scoped to that user/company pair.

### 2. Document parsing — Implemented and verified

`DocumentParser.parse()` validates the path and suffix, then extracts text from
plain text/Markdown, PDF pages, or DOCX paragraphs. Empty documents and missing
optional parser dependencies raise explicit errors. Parsed metadata is stored
in `intake.json`; source text is not duplicated there.

### 3. Resume/JD extraction — Implemented and verified

`ResumeAgent` uses structured Gemini JSON in online mode. Offline mode uses
`src/offline/structure.py` and the fixed skill catalog. It creates
`ResumeProfile` and `JobRequirements` records containing skills, categories,
projects, experience, education, certifications, achievements, requirements,
and keywords.

### 4. Resume/JD analysis — Implemented and verified

Skill intersections and missing/irrelevant skills are calculated locally.
`ResumeScorer` uses six weighted components totaling 100:

| Component | Weight |
|---|---:|
| Skill match | 30 |
| JD alignment | 20 |
| Keyword coverage | 15 |
| Technical alignment | 15 |
| Project relevance | 10 |
| Experience relevance | 10 |

Online mode adds an LLM-generated evidence-based narrative; the numeric score
remains deterministic after extraction. Output is `resume_analysis.json`.

### 5. Resume improvement and validation — Implemented and verified

`ResumeWriterAgent` reorders extracted facts and places matched skills first.
It does not add missing qualifications. `ResumeValidator` checks authoritative
skills plus source-catalog skills and verifies project, education, experience,
and certification evidence. Missing skills receive a deterministic repair;
other preservation failures remain errors. The validated text is rendered to
`improved_resume.pdf`.

The preservation tests demonstrate original skills, projects, education, and
experience are retained and missing JD skills are not fabricated.

### 6. Research and fallback — Implemented and verified

Online mode calls Gemini Search grounding, extracts verified URLs, and converts
the research into structured question material. A temporary web quota failure
uses the normal structured generator without claiming unavailable web sources.
Collected partial sources are retained. Non-rate-limit errors are surfaced.

Offline mode uses the fixed question bank and records that no public web
research occurred. The report reuses collected sources/resources rather than
performing another search.

### 7. Candidate question pool — Implemented and verified

The system builds an alternative pool larger than the requested interview:
20 for 5 questions, 25 for 10, and 30 for 15. Resume-grounded questions are
combined with research/generated questions and normalized-text duplicates are
removed.

`QuestionSelector` rejects ungrounded questions, unsupported named
technologies, unverified company claims, and advanced signals for Beginner
interviews. It balances difficulty, caps resume-only questions, avoids
semantic duplicates, respects current JD/resume context, and orders selected
questions from easier to harder where appropriate. Same-company history
discourages exact repetition and prioritizes still-relevant weak topics.

### 8. Interview and answer storage — Implemented and verified

`InterviewAgent.conduct()` only displays each selected question and collects
one answer. It makes no evaluation call. The CLI answers-file mode supports
non-interactive demonstrations. Answers remain in memory until the report
stage, then are persisted in `interview_result.json`.

### 9. Batch evaluation — Implemented and verified

After all answers are collected, online mode sends all question-answer pairs in
one `generate_json()` request. The response is normalized to per-question
scores, correctness, completeness, depth, reasoning, clarity, feedback,
strengths, missing concepts, and preparation topics. Offline mode calculates
expected-concept coverage locally. A Gemini HTTP 429 uses a complete local
batch fallback; unrelated errors are raised.

Scores are out of 10 during evaluation. The report and persisted overall score
convert the batch score to an integer out of 100. The report explicitly states
that this is a preparation signal, not a hiring decision.

### 10. Report and historical comparison — Implemented and verified

`ReportAgent` computes topic averages, strong/weak topics, recurring missing
concepts, preparation priorities, research availability, question grounding,
and resources. `LocalStorage.compute_historical_comparison()` compares the most
recent same-user/same-company result, including score change, improved topics,
and persistent weak topics.

## F. Resume analysis and improvement

Supported source documents are parsed to plain text before extraction. Online
fact extraction is schema-constrained Gemini output; offline extraction is
catalog-based and therefore has narrower vocabulary coverage. The analysis
does not treat a missing skill as proof that the candidate lacks it.

The score is deterministic given extracted facts. The role-alignment component
is reported for transparency but is not part of the six-component weighted
total. This is an implementation detail to preserve when interpreting the
report.

The improved resume is a clearer ordering/presentation of source facts. It is
not a generative qualification-writing feature. Validation is strong for
skills and basic section evidence, but the project/education/experience checks
use word-presence heuristics rather than semantic equivalence. This is an
implemented control, not a guarantee against every possible information
loss.

## G. Research implementation

The only online provider currently supported is Gemini. `AppConfig.validate()`
requires `GEMINI_API_KEY` and rejects unsupported online providers. The Gemini
adapter uses schema-constrained responses for extraction and evaluation and a
Google Search tool for research. Retry count is bounded by configuration and
retryable/quota errors receive actionable messages.

Research records contain mode, summaries, sources, source count, technical
topics, and coverage. Preparation resources reuse matching collected sources;
the report does not initiate additional web searches. Offline resources are a
small fixed catalog.

## H. Question-generation pipeline

Inputs are the company, role, difficulty, JD requirements, resume context,
requested count, research results, and same-company history. The pool carries
topic, subtopic, type, level, expected concepts, source, URL, confidence, and
grounding metadata.

The implemented controls are covered by tests for requested length, numbering,
duplicates, unsupported technologies, Beginner appropriateness, topic
progression, history-aware repetition, source grounding, and resource reuse.
The system has no separate machine-learned quality model; selection is
rule-based ranking and filtering over generated/catalog content.

## I. Interview and evaluation

The interaction is text-only and synchronous. Questions are numbered from 1.
The evaluator pairs answers by question ID, with a positional compatibility
fallback for older records. The batch summary includes overall score, strong
topics, weak topics, preparation topics, summary text, and evaluation method.
Malformed/missing structured fields are normalized to safe typed defaults;
provider failures are not silently hidden except for the documented HTTP 429
local fallback.

## J. User/company/interview history

This feature is **implemented and verified** using local JSON directories:

```text
output/<user_slug>/
  profile.json
  <company_slug>/
    company.json
    interview_1/
    interview_2/
```

Lookups are case-insensitive, but display names are retained. Company records
are scoped by the parent user. Interview numbers are discovered from directory
names and company totals, so they are not global. History is loaded only for
the current user/company pair. The current run compares against the latest
previous record after evaluation.

## K. Storage and output files

Each completed interview is intended to contain exactly these primary files:

| File | Contents |
|---|---|
| `intake.json` | IDs, identity, role/settings, and parsed-document metadata |
| `resume_analysis.json` | methodology, scores, matches, gaps, evidence, recommendations |
| `research.json` | research mode, topics, summaries, and source records |
| `questions.json` | complete pool and selected question metadata |
| `interview_result.json` | questions, answers, per-question evaluations, batch result, history |
| `overall_score.json` | overall score and topic summary for history |
| `improved_resume.pdf` | validated, reordered resume rendering |

The output directory also contains the stable `profile.json` and
`company.json` records. The repository includes generated example output; it is
sample data rather than a separate runtime subsystem. No cleanup of existing
generated files was performed for this documentation task.

## L. Configuration and security

Supported environment variables are:

- `GEMINI_API_KEY` — required only for online mode; never documented with a value.
- `INTERVIEW_AGENT_LLM_PROVIDER` — currently `gemini` online.
- `INTERVIEW_AGENT_MODEL` — defaults to the configured source default.
- `INTERVIEW_AGENT_MAX_RETRIES` — bounded to 0–5.
- `INTERVIEW_AGENT_OUTPUT_DIR` — defaults to `output`.
- `INTERVIEW_AGENT_INPUT_DIR` — defaults to `input_files`.

Offline mode avoids the API key and network. `.env` is a local secret-bearing
file and must not be copied into documentation or committed. This audit
excluded secrets, caches, virtual environments, and generated dependency
artifacts.

## M. Testing and validation

The repository contains 75 passing automated tests when invoked from the
project root with:

```powershell
python -m pytest -q
```

Coverage includes:

- [`test_batch_evaluation.py`](./tests/test_batch_evaluation.py): collect all
  answers first, one batch request, score calibration, 429 fallback, persistence.
- [`test_gemini_provider.py`](./tests/test_gemini_provider.py): structured API
  configuration, grounding sources, retry/quota messaging.
- [`test_hierarchy_and_storage.py`](./tests/test_hierarchy_and_storage.py):
  user/company isolation, numbering, history, canonical files, JSON structure.
- [`test_question_quality.py`](./tests/test_question_quality.py): difficulty
  distribution, grounding, supported technologies, ordering, research reuse.
- [`test_question_selection_flow.py`](./tests/test_question_selection_flow.py):
  length, numbering, duplicates, beginner policy, progression, history.
- [`test_research_fallback.py`](./tests/test_research_fallback.py): successful
  research, rate-limit fallback, partial sources, non-429 errors.
- [`test_resume_analysis.py`](./tests/test_resume_analysis.py): matching,
  methodology, non-fabrication, offline workflow structure.
- [`test_resume_preservation.py`](./tests/test_resume_preservation.py):
  factual preservation and deterministic skill repair.

The direct `pytest -q` launcher did not collect because that launcher did not
place the project root on `sys.path` in the inspected environment. The
equivalent interpreter invocation above passed all 75 tests. No live Gemini
request or real web search was made during this audit.

## N. Known limitations

1. Online behavior depends on Gemini credentials, model availability, SDK
   behavior, and Search grounding quota.
2. Offline extraction is limited to the fixed local skill catalog.
3. Resume preservation uses heuristic word matching for several sections.
4. The CLI is text-only; there is no voice, video, browser UI, or live
   collaborative interview.
5. Local JSON storage has no transactional database, locking, authentication,
   authorization, encryption, or multi-process conflict strategy.
6. The final score combines provider/local evaluation output and converts the
   0–10 batch scale to 0–100; it should not be interpreted as a hiring
   probability.
7. The project does not establish exact historical development chronology from
   source alone; the stages in this document are logical implementation stages.
8. Integration with a live Gemini account was not verified in this audit.

## O. Future roadmap

1. Add stronger document-fact validation and semantic preservation checks.
2. Add integration tests with provider contract fixtures and a recorded
   end-to-end offline CLI test.
3. Introduce a database repository with migrations and concurrency controls.
4. Add authentication, per-user authorization, secret management, and
   deployment configuration.
5. Improve question-quality evaluation and configurable interview policies.
6. Add a web/GUI interface and optional speech input/output.
7. Add observability, retry metrics, privacy controls, export/deletion tools,
   and production-grade rate-limit handling.

