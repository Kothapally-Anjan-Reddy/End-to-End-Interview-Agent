# Architecture, Agentic Workflow & LLM Lifecycle Guide

> **Note on Agent Framework Implementation:** Instead of pulling heavy third-party wrappers, this project implements a **deterministic Python Stateful Agent Graph** directly inside [`src/gemini_client.py`](src/gemini_client.py) and [`static/js/app.js`](static/js/app.js) using direct Google Gemini REST calls. Conceptually, the interview engine mirrors a **LangGraph Stateful Directed Graph** (shared interview state + LLM router node + conditional transition edges), while keeping every JSON request and raw Google response directly inspectable inside [`api_logs/`](api_logs/).

---

## 1. Modular Repository Architecture

```text
Phase1_AI_Interview_Agent/
├── server.py                        # Thin FastAPI entrypoint & static router
├── index.html                       # Single-page frontend shell (Candidate + Admin)
├── schema.sql                       # PostgreSQL relational schema
├── .env                             # Gemini keys, PG URL, Storage limits, Gmail SMTP
├── api_logs/                        # Verbatim JSON request & response logs per LLM call
├── email_logs/                      # Outbox JSON metadata & HTML previews of candidate emails
├── models/
│   ├── schemas.py                   # Pydantic request/response contracts
│   └── blaze_face_short_range.tflite# Local MediaPipe neural face detector
├── src/
│   ├── config.py                    # Unified .env configuration & constants (600s cap)
│   ├── database.py                  # PostgreSQL primary + relational sync + SQLite fallback
│   ├── email_service.py             # Free Gmail SMTP (STARTTLS port 587) + HTML templates
│   ├── gemini_client.py             # LLM client, Studio TTS, Audio STT, Adaptive Turn Agent
│   ├── logger.py                    # Audit logger writing exact LLM I/O to api_logs/
│   └── vision_proctor.py            # MediaPipe BlazeFace + OpenCV eye-alignment + Gemini Vision
└── static/
    ├── css/styles.css               # UI theme, animations & proctor blur styling
    └── js/app.js                    # Frontend orchestrator, WebAudio, Canvas HUD & sync
```

---

## 2. Whole System Workflow (End-to-End Lifecycle)

```mermaid
flowchart TD
    Cand["Candidate Sign In (Google OAuth / SHA-256 Session)"] --> Apply["Apply to Role (Upload Resume + Skills + Compressed 160x160 Photo)"]
    Apply --> MatchLLM["Gemini LLM: /api/gemini/analyze-resume-match"]
    MatchLLM --> Email1["Gmail Event 1: APPLICATION_SUBMITTED"]
    Apply --> AdminReview["Admin Portal: Reviews Resume Match Pct & Photo"]

    AdminReview -->|Approve| Email2["Gmail Event 2: APPLICATION_APPROVED (Closed-Room Guidelines)"]
    AdminReview -->|Set Cutoff Date| Email3["Gmail Event 3: INTERVIEW_DEADLINE_SET (All Enrolled)"]

    Email2 --> Gate1["Step 1: Camera & Noise-Suppressed Mic Check"]
    Gate1 --> VisionGate["Vision Gate: MediaPipe BlazeFace + OpenCV + Gemini Vision"]
    VisionGate -->|Face Verified| Gate2["Step 2: Fullscreen Lockout & Rules -> Start Assignment"]
    Gate2 --> StartLLM["Gemini LLM: /api/gemini/start-interview (Q1 + Optional Coding Problem)"]

    StartLLM --> Loop["Dynamic Turn-by-Turn Interview Loop (Max 10:00 Total)"]
    Loop --> EndInterview["Interview Finished or 10:00 Cap Hit"]
    EndInterview --> FinalEval["Gemini LLM: /api/gemini/evaluate-attempt (Holistic Grading)"]
    FinalEval --> SaveDB["PostgreSQL Relational Sync (candidates, roles, applications)"]
    SaveDB --> Email4["Gmail Event 4: INTERVIEW_COMPLETED"]

    AdminRelease["Admin Releases Results or Deadline Expires"] --> Email5["Gmail Event 5: RESULTS_RELEASED (Score + Decision + AI Feedback)"]
```

---

## 3. What Happens with the LLM at Every Stage

### Stage A — Application Screening (`POST /api/gemini/analyze-resume-match`)
1. **Trigger:** Candidate clicks **Submit Application** in the role modal.
2. **Inputs Sent to Gemini (`gemini-3.5-flash-lite`):** Strictly `roleTitle`, `roleCategory`, `roleDescription`, `roleSkills`, `candidateSkills`, and parsed `resumeText` (personal details like college, name, or address are excluded for unbiased scoring).
3. **LLM Output:** JSON containing:
   - `matchPercentage` (`0–100`)
   - `skillCoveragePct` & `projectRelevancePct`
   - `matchedSkills` & `missingSkills`
   - `matchSummary` (2-sentence technical hiring summary shown in Admin Verification).

### Stage B — Hardware & Biometric Vision Verification (`POST /api/vision/verify-face`)
1. **Continuous Local Checks (every `250ms`):** [`isFrameCoveredOrBlankLocally()`](static/js/app.js) measures pixel variance (`std < 14.0`) and gradient texture (`avgGrad < 2.1`) to detect fingers/covered cameras immediately (`0.0%`).
2. **Neural Face Detection (every `900ms`):** OpenCV + MediaPipe [`blaze_face_short_range.tflite`](models/blaze_face_short_range.tflite) locates the face and 6 keypoints (eyes/nose/mouth), performs 2D affine eye-alignment + CLAHE illumination equalization + Sobel edge correlation against the application photo.
3. **Gemini Vision Security Audit (`deepCheck: true`):** Sent once during Step 1 calibration and every `18s` during the exam to confirm identity match AND detect mobile phones, secondary screens, or a second person. Leaving camera frame or covering lens for **1 continuous minute (`60s`)** auto-submits and flags the test.

### Stage C — Adaptive Dynamic Interview Loop (LangGraph-Style State Machine)
Rather than iterating blindly over a static question list, the frontend and backend form a **Stateful Cyclic Graph**:

#### Shared Graph State (`InterviewTurnRequest`)
- `roleTitle`, `difficultyLevel` (`Beginner 70/30`, `Medium 50/50`, `Advanced 30/70`)
- `history[]` (every Q&A turn, score, feedback, and `sourceType`)
- `currentQuestion` & `currentTranscript`
- `silenceRetriesOnCurrent` & `followUpsOnCurrentTopic`
- `elapsedSeconds` vs `maxDurationSeconds = 600` (`10:00` hard cap)

#### Cyclic Turn State Graph (`process_interview_turn_and_decide`)

```mermaid
flowchart TD
    S(["Start Interview: /api/gemini/start-interview"]) --> TTS["Speak via Gemini TTS (Aoede / Leda / Puck / Charon WAV)"]
    TTS --> Listen["Candidate Turn (01:45 Turn Clock | Real AnalyserNode Waveform)"]
    Listen --> AudioCapture["Stop MediaRecorder & Flush Opus audio/webm"]
    AudioCapture --> STTCheck{"WebSpeech >= 6 words?"}
    STTCheck -->|No & Audio > 1.8KB| GeminiSTT["Gemini Multimodal STT: /api/gemini/transcribe-audio"]
    STTCheck -->|Yes| AgentNode
    GeminiSTT --> AgentNode["Gemini Router Node: /api/gemini/next-turn"]

    AgentNode -->|"Voice Cmd: 'repeat' / 'clarify'"| VoiceCmd["REPEAT_QUESTION / CLARIFY_QUESTION (No Penalty)"]
    VoiceCmd --> TTS

    AgentNode -->|"Empty/Inaudible & Retries < 2"| Silent["REPEAT_LOUDER (Ask to Speak Closer to Mic)"]
    Silent --> TTS

    AgentNode -->|"Vague Answer"| Clarify["CLARIFY_VAGUE (Score + Probe Specific Words)"]
    Clarify --> TTS

    AgentNode -->|"Partial/Strong Answer"| Deepen["DEEPEN_FOLLOWUP (Score + Drill Connected Topic)"]
    Deepen --> TTS

    AgentNode -->|"Topic Assessed"| NextTopic["NEXT_TOPIC (Score + Balance Resume vs Role Ratio)"]
    NextTopic --> TTS

    AgentNode -->|"Time < 45s OR Mastery Proven OR Unproductive"| EndNode["END_INTERVIEW (Closing Remarks)"]
    EndNode --> CodingCheck{"Include Coding & Avg >= 30?"}
    CodingCheck -->|Yes| Coding["Timed Coding Assessment"]
    CodingCheck -->|No| FinalEval["/api/gemini/evaluate-attempt (Final Committee Rubric)"]
    Coding --> FinalEval
```

#### Step-by-Step Execution Inside Each Question Turn
1. **Voice Synthesis (`POST /api/gemini/tts`):** Sends prompt text to `gemini-3.8-flash-tts` selecting from 4 studio voices (`Aoede`, `Leda`, `Puck`, `Charon`), normalizes WAV peak loudness in NumPy/Wave, and pre-fetches upcoming turns for smooth playback.
2. **Recording & Dual Transcription:** WebAudio `AnalyserNode` animates real voice spectrum bars while `MediaRecorder` records low-bitrate Opus `.webm`. When candidate finishes, if browser `webkitSpeechRecognition` captured `< 6` words while genuine voice audio was recorded, `/api/gemini/transcribe-audio` sends the `.webm` audio directly to `gemini-3.5-flash-lite` to recover exact spoken text (ignoring ambient static).
3. **LLM Evaluation + Adaptive Routing (`POST /api/gemini/next-turn`):** Gemini evaluates the candidate's answer (`questionScore` `0–100`, `questionFeedback`) and outputs the next routing `action` (`REPEAT_LOUDER`, `CLARIFY_VAGUE`, `DEEPEN_FOLLOWUP`, `NEXT_TOPIC`, or `END_INTERVIEW`). Verbal `"Repeat question"` / `"Clarify"` voice commands are handled cleanly without needing extra on-screen buttons.
4. **Holistic Final Evaluation (`POST /api/gemini/evaluate-attempt`):** After `END_INTERVIEW` (or coding stage), Gemini grades the complete conversation transcript holistically to produce `perQuestionScores`, `perQuestionFeedback`, weighted `totalScore`, `selectionDecision` (`Selected` >= 75, `Waitlisted` 60–74, `Not Selected` < 60), and `summaryFeedback`.

---

## 4. Storage, Persistence & Observability
- **PostgreSQL + SQLite:** [`save_state_to_db()`](src/database.py) stores portal snapshots in `portal_kv_store` and simultaneously upserts into `admin_accounts`, `candidates`, `roles`, and `applications` defined in [`schema.sql`](schema.sql).
- **API Audit Trail (`api_logs/`):** Every call to Gemini logs sanitized prompt JSON, model name, latency, and raw API response (`GET /api/logs`).
- **Gmail Notifications (`email_logs/`):** All 5 candidate lifecycle emails (`APPLICATION_SUBMITTED`, `APPLICATION_APPROVED`, `INTERVIEW_DEADLINE_SET`, `INTERVIEW_COMPLETED`, `RESULTS_RELEASED`) send via free Gmail SMTP and write HTML/JSON audit previews in `email_logs/` (`GET /api/email/logs`).

