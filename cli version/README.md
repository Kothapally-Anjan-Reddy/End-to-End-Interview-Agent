# End-to-End AI Interview Agent

A command-line interview agent structured around a canonical **User -> Company -> Interview** hierarchy:

- **Online mode** uses the Gemini API for resume/JD extraction, Google Search grounding, tailored questions, batch answer evaluation, and preparation resources reused from the collected research.
- **Offline mode** runs with the fixed fallback implementation in `src/offline/` and does not need an API key or internet connection.

The CLI collects every answer before evaluating. All stored question-answer pairs are evaluated in **one batch evaluation call**; it does not make one evaluation request per answer.

Read [complete guide.md](<complete guide.md>) for the full file-by-file explanation.

## Data Hierarchy

```text
output/
└── <user>/
    ├── profile.json
    └── <company>/
        ├── company.json
        └── interview_<N>/
            ├── intake.json
            ├── resume_analysis.json
            ├── research.json
            ├── questions.json
            ├── interview_result.json
            ├── overall_score.json
            └── improved_resume.pdf
```

- Each user has a stable profile (`user_id`, `display_name`).
- Company history is scoped strictly to the current user and company.
- Interview numbers are specific to each User + Company pair (`Interview 1`, `Interview 2`, etc.).
- Same-company previous interview history is used to measure progression and avoid question repetition without forcing historical topics if they are no longer relevant to the current JD.

## Online setup

Use Python 3.10 or newer.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
Copy-Item .env.example .env
```

Open `.env` and add your Gemini API key:

```text
GEMINI_API_KEY=your_key_here
INTERVIEW_AGENT_MAX_RETRIES=3
```

Place your resume and job description in `input_files/`, then run:

```powershell
.\.venv\Scripts\python.exe main.py
```

`OFFLINE_MODE = False` near the top of `main.py` selects online mode. The program checks for `GEMINI_API_KEY` before reading your documents or calling the API.

## Offline setup

Set this line in `main.py`:

```python
OFFLINE_MODE = True
```

Or use the command-line override:

```powershell
python main.py --offline
```

Run the complete included offline demonstration:

```powershell
python main.py --offline --user Anjan --company Contoso --role "Junior Python Developer" --resume src/offline/sample_data/sample_resume.txt --jd src/offline/sample_data/sample_job_description.txt --difficulty Beginner --questions 5 --answers-file src/offline/sample_data/sample_answers.txt
```

Each completed interview generates exactly the primary canonical files inside `output/<user>/<company>/interview_<N>/`:
- `intake.json`
- `resume_analysis.json`
- `research.json`
- `questions.json`
- `interview_result.json`
- `overall_score.json`
- `improved_resume.pdf`
