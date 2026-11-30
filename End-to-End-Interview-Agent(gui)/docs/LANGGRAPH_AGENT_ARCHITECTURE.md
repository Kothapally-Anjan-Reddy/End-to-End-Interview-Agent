# End-to-End Agentic Interview System — LangGraph Architecture & Execution Specification

> **Faculty Presentation Document**
> **Project:** End-to-End Agentic AI Interview & Placement Platform
> **Agent Pattern:** Deterministic Stateful Directed Graph (LangGraph Architecture) implemented across modular Python services (`src/`) + FastAPI orchestrator (`server.py`) + Real-Time Media/Proctoring Client (`static/js/app.js`).

---

## 1. High-Level Multi-Stage Graph Topology (Stages 1 to 5)

Every candidate progresses through a gated 5-stage agentic pipeline. Conditional edges prevent unverified candidates from reaching the LLM interview loop and dynamically route results, proctoring evidence, unified videos, and code evolution traces to PostgreSQL and automated Gmail notifications.

```mermaid
flowchart TD
    Start(["Candidate Submits Application & Resume PDF/DOCX"]) --> S1_Parse["Stage 1A Node: Parse Structured Resume Fields"]
    S1_Parse --> S1_Match["Stage 1B Node: Gemini Blind Competency Scoring vs JD"]
    S1_Match --> S1_Email["Side-Effect: Gmail APPLICATION_SUBMITTED"]
    S1_Match --> S1_Rank["Stage 1C Node: Ranked Shortlist Computation"]

    S1_Rank --> S2_Sched["Stage 2 Node: Conflict-Free Auto-Scheduler & Tickets"]
    S2_Sched --> S2_Email["Side-Effect: Gmail APPLICATION_APPROVED & Deadline"]

    S2_Sched --> S3_Gate{"Stage 3 Hard Gate: Biometric Identity & Integrity"}
    S3_Gate -->|"BlazeFace + EfficientDet + Gemini Vision FAIL"| S3_Review["Human Review Queue + identity_log JSON"]
    S3_Gate -->|"Single Face & Match >= Threshold PASS"| S4_Entry["Stage 4 Node: Enter Cyclic Reasoning Interview Agent"]

    S4_Entry --> S4_Loop["Dynamic Voice + Vision + Video + LeetCode Coding Graph"]
    S4_Loop --> S5_Eval["Stage 5 Node: Composite Scoring (30% Resume + 70% Interview)"]
    S5_Eval --> S5_DB["PostgreSQL Storage: Transcripts, Traces, Unified Video & Storage Meter"]
    S5_DB --> S5_Email["Side-Effect: Gmail INTERVIEW_COMPLETED & RESULTS_RELEASED"]
    S5_Email --> EndNode(["End / Admin Report + Video Purge or Completed Role Cleanup"])
```

---

## 2. Stage 4 Core: LangGraph Cyclic Interview & Emergent Branching Graph

Instead of following a rigid question script, the interviewer operates as a **cyclic LangGraph state machine** where each conversational turn updates the shared `InterviewTurnRequest` state and invokes a **Semantic Router Node** (`POST /api/gemini/next-turn` -> `process_interview_turn_and_decide`).

```mermaid
flowchart TD
    Init(["start_dynamic_interview: Generate Opening & Avatar Intro"]) --> SpeakBot["TTS Node: Gemini Neural Voice (Aoede / Leda / Puck / Charon)"]
    SpeakBot --> Listen["Candidate Turn Window (105s Turn Clock | 600s Session Cap)"]

    Listen --> CaptureMedia["Media Pipeline: Mixed Video (Webcam + Bot TTS + Mic) & STT"]
    CaptureMedia --> VoiceCmd{"Explicit Voice Command: Repeat or Clarify?"}

    VoiceCmd -->|"Yes"| CmdEdge["REPEAT_QUESTION or CLARIFY_QUESTION (No Penalty)"]
    CmdEdge --> SpeakBot

    VoiceCmd -->|"No"| IntroCheck{"Is Current Turn Unscored Intro?"}
    IntroCheck -->|"Yes (Audible Intro)"| IntroTrans["Acknowledge Intro Warmly + Generate Tech Q1 (Unscored)"]
    IntroTrans --> SpeakBot

    IntroCheck -->|"No (Technical / Competency Turn)"| RouterNode["LangGraph Semantic Router Node: process_interview_turn_and_decide"]

    RouterNode -->|"Silence & Retries < 2"| EdgeLoud["REPEAT_LOUDER (Do Not Finalize Turn)"]
    EdgeLoud --> SpeakBot

    RouterNode -->|"Surfaced New Signal / Ownership / Trade-off"| EdgeBroad["BROAD_PIVOT (Emergent Competency Branching)"]
    EdgeBroad --> TraceLog["Append reasoning_trace_id.json"]
    TraceLog --> SpeakBot

    RouterNode -->|"Vague / Partial Claim"| EdgeNarrow["NARROW_FOLLOWUP (Probe Internals <= 2 Depth)"]
    EdgeNarrow --> TraceLog

    RouterNode -->|"Topic Assessed & Budget Remains"| EdgeNext["NEXT_COMPETENCY (Balance Resume vs Role Ratio)"]
    EdgeNext --> TraceLog

    RouterNode -->|"Time < 45s OR Complete Evidence OR Repeated Skip"| EdgeEnd["CONCLUDE (Generate Closing Speech)"]
    EdgeEnd --> CodingGate{"Role Includes Coding Round & Avg >= 30?"}
    CodingGate -->|"Yes"| CodingStage["Timed Coding IDE + LeetCode-Style Snapshot Recorder"]
    CodingGate -->|"No"| UploadVid["Finalize & Upload Unified Session Video (.webm BYTEA)"]
    CodingStage --> UploadVid
    UploadVid --> FinalStage5["Stage 5 Holistic Evaluation & PostgreSQL Sync"]
```

### Parallel Proctoring Interrupt Edge (Continuous Safety Monitor)
During Stage 4 (`Listen` through `CodingStage`), background vision & browser integrity listeners monitor:
- Covered lens, no face, or face mismatch
- Multi-person / partial half-face peeking at frame boundaries (MediaPipe BlazeFace Multi-Crop)
- Mobile phone / secondary device detection (MediaPipe EfficientDet + periodic Gemini Vision audit)
- Tab switch, window blur, fullscreen exit, and clipboard actions

If camera absence or lens obstruction reaches **60 continuous seconds**, a deterministic **Interrupt Edge** (`triggerProctoringViolationAutoSubmit`) stops the cycle, uploads the recorded unified video, logs all 9 violation counters to `proctor_summary_json`, flags the attempt, and routes directly to PostgreSQL persistence.

---

## 3. Shared Graph State Schema

Every graph transition reads and mutates the typed state contract defined in `models/schemas.py` (`InterviewTurnRequest`) and persisted in PostgreSQL (`portal_kv_store` + relational tables + `interview_videos`):

| State Field | Type | Role in LangGraph Transition |
| :--- | :--- | :--- |
| `roleTitle`, `roleDescription`, `roleSkills` | `str`, `list[str]` | Grounds Stage 1 match & `ROLE_TOPIC` question generation |
| `difficultyLevel` | `"Beginner" \| "Medium" \| "Advanced"` | Sets Resume vs Role ratio (`70/30`, `50/50`, `30/70`) |
| `candidateResumeProjects`, `candidateSkills` | `str` | Grounds `RESUME` deep-dive questions cleanly |
| `history` | `list[dict]` | Full chronological memory of Q&A turns, `sourceType`, scores, feedback |
| `currentQuestion`, `currentTranscript` | `dict`, `str` | Active node prompt + fused WebSpeech / Gemini multimodal STT output |
| `silenceRetriesOnCurrent` | `int` | Guards max 2 `REPEAT_LOUDER` edges before strict zero grading |
| `followUpsOnCurrentTopic` | `int` | Caps `NARROW_FOLLOWUP` recursion depth per topic |
| `elapsedSeconds`, `maxDurationSeconds` | `int` | Enforces strict `600s` (10-minute) session termination guard |
| `reasoningTrace` | `dict` | Captures `trigger_phrase_from_candidate`, `reasoning`, `decision`, `question_asked` |
| `codingSubmission.replayFrames` | `list[{tMs, code, language}]` | Time-series snapshots for Admin LeetCode-style replay |
| `videoRecording` | `{videoId, byteSize, durationSec, url}` | Pointer to unified `.webm` binary stored in PostgreSQL `interview_videos` |

---

## 4. Multi-Key LLM Resilience & Auto-Fallback Pool (`src/gemini_client.py`)

To prevent interview interruptions when any single Google Gemini key exhausts its per-minute or daily quota (`HTTP 429`) or encounters credential rejection (`HTTP 401`/`403`), `_post_gemini_with_key_fallback` manages a thread-safe prioritized API key pool (`GEMINI_API_KEY`, `GEMINI_API_KEY_2`, `GEMINI_API_KEY_3`, ...) across both JSON reasoning calls and Gemini Studio Neural TTS calls.

```mermaid
flowchart LR
    Call["Agent LLM or TTS Call"] --> Pool["Pick Next Healthy Key (Start at Active Key Index)"]
    Pool --> Post["POST generativelanguage.googleapis.com"]

    Post -->|"HTTP 200 OK"| Promote["Promote Key Healthy & Log KEY_SLOT to api_logs/"]
    Post -->|"HTTP 429 / 401 / 403"| Cooldown["Mark Key Cooldown (65s RPM / 300s Daily / 600s Auth)"]
    Cooldown --> Rotate{"More Keys in Pool?"}
    Rotate -->|"Yes (Key 2 -> Key 3)"| Post
    Rotate -->|"All Keys Exhausted on Model"| NextModel{"Fallback Model Left?"}
    Post -->|"HTTP 404 Model Unsupported"| NextModel
    NextModel -->|"Yes"| Pool
    NextModel -->|"No"| SafeFallback["Deterministic Offline Agent Rubric Fallback"]
```

---

## 5. Implementation Reference Map (For Code Walkthrough)

| Graph Layer | Implementation Module | Primary Functions / Endpoints |
| :--- | :--- | :--- |
| **Config & Multi-Key Loader** | `src/config.py` | `load_gemini_api_keys()`, `GEMINI_API_KEYS`, `MAX_STORAGE_MB` |
| **Stage 1 & 2 Pipeline** | `src/stage1_2_pipeline.py` | `extract_structured_resume_fields()`, `build_ranked_shortlist()`, `auto_schedule_shortlisted_candidates()` |
| **Stage 3 Biometric Gate** | `src/vision_proctor.py` | `verify_live_frame_and_identity()`, `/api/vision/verify-face` |
| **Stage 4 Reasoning & Stage 5** | `src/gemini_client.py` | `_post_gemini_with_key_fallback()`, `start_dynamic_interview()`, `process_interview_turn_and_decide()`, `evaluate_full_attempt()` |
| **Database, Video & Quota Meter** | `src/database.py`, `schema.sql` | `save_interview_video_db()`, `delete_interview_videos_db()`, `delete_completed_role_from_db()`, `compute_database_storage_metrics()` |
| **Automated Email Dispatch** | `src/email_service.py` | Gmail SMTP STARTTLS notifications for all 5 lifecycle events |
| **FastAPI Orchestration** | `server.py` | `/api/gemini/*`, `/api/vision/*`, `/api/media/video/*`, `/api/roles/{role_id}` |
| **Frontend Capture & Replays** | `static/js/app.js` | `startUnifiedSessionVideoRecording()`, `recordCodingEditorSnapshot()`, `buildLeetCodeReplayWidgetHtml()` |

