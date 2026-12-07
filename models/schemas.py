"""
Pydantic Request/Response Schemas for Institute AI Interview Portal.
"""

from typing import Any, Dict, List, Optional
from pydantic import BaseModel


class GenerateQuestionsRequest(BaseModel):
    roleTitle: str
    roleCategory: str
    difficultyLevel: str = "Medium"
    questionCount: int = 5
    roleSkills: List[str] = []
    roleDescription: str = ""
    candidateName: str = "Candidate"
    candidateSkills: str = ""
    candidateResumeProjects: str = ""
    seedQuestions: List[Dict[str, Any]] = []
    includeCoding: bool = False


class StartInterviewRequest(BaseModel):
    roleTitle: str
    roleCategory: str
    difficultyLevel: str = "Medium"
    targetQuestionCount: int = 5
    roleSkills: List[str] = []
    roleDescription: str = ""
    candidateName: str = "Candidate"
    candidateSkills: str = ""
    candidateResumeProjects: str = ""
    seedQuestions: List[Dict[str, Any]] = []
    includeCoding: bool = False
    interviewerName: str = "Aria"


class InterviewTurnRequest(BaseModel):
    applicationId: str = ""
    roleTitle: str
    roleCategory: str = "Engineering"
    difficultyLevel: str = "Medium"
    targetQuestionCount: int = 5
    roleSkills: List[str] = []
    roleDescription: str = ""
    candidateName: str = "Candidate"
    candidateSkills: str = ""
    candidateResumeProjects: str = ""
    includeCoding: bool = False
    interviewerName: str = "Aria"
    # Current turn & conversation history
    currentQuestion: Dict[str, Any]
    currentTranscript: str = ""
    silenceRetriesOnCurrent: int = 0
    followUpsOnCurrentTopic: int = 0
    elapsedSeconds: int = 0
    maxDurationSeconds: int = 600
    history: List[Dict[str, Any]] = []


class AnalyzeResumeRequest(BaseModel):
    roleTitle: str = ""
    roleCategory: str = ""
    roleDescription: str = ""
    roleSkills: List[str] = []
    candidateSkills: str = ""
    candidateResume: str = ""
    resumeText: str = ""

    def get_resume(self) -> str:
        return self.candidateResume or self.resumeText or ""


class EvaluateAttemptRequest(BaseModel):
    roleTitle: str
    difficultyLevel: str
    roleDescription: str = ""
    roleSkills: List[str] = []
    resumeScore: Optional[int] = None
    identityVerifiedByGate: bool = True
    answers: List[Dict[str, Any]]
    codingSubmission: Optional[Dict[str, Any]] = None


class VerifyFaceRequest(BaseModel):
    applicationId: str = ""
    candidateEmail: str = ""
    checkPhase: str = "PRE_INTERVIEW_GATE"
    referencePhotoDataUrl: str = ""
    liveFrameDataUrl: str
    deepCheck: bool = False


class GeminiTtsRequest(BaseModel):
    text: str
    personaKey: str = "aria_female"


class TranscribeAudioRequest(BaseModel):
    audioDataUrl: str
    questionText: str = ""


class EmailNotificationRequest(BaseModel):
    eventType: str  # APPLICATION_SUBMITTED | APPLICATION_APPROVED | INTERVIEW_COMPLETED | RESULTS_RELEASED
    candidateEmail: str
    candidateName: str = "Candidate"
    roleTitle: str
    roleCategory: str = ""
    difficultyLevel: str = "Medium"
    deadlineDate: str = ""
    totalScore: Optional[int] = None
    selectionDecision: Optional[str] = None
    summaryFeedback: Optional[str] = ""
    flagged: bool = False
    violationReason: Optional[str] = ""


class BatchDeadlineEmailRequest(BaseModel):
    roleTitle: str
    deadlineDate: str
    recipients: List[Dict[str, Any]] = []


class BatchResultsEmailRequest(BaseModel):
    roleTitle: str
    difficultyLevel: str = "Medium"
    recipients: List[Dict[str, Any]] = []


class TestEmailRequest(BaseModel):
    recipientEmail: str


class UpdateGmailConfigRequest(BaseModel):
    provider: str = "auto"  # auto | brevo_api | smtp | gmail
    senderEmail: str = ""
    appPassword: str = ""
    brevoApiKey: str = ""
    smtpHost: str = ""
    smtpPort: int = 587
    smtpUsername: str = ""
    smtpPassword: str = ""
    brandName: Optional[str] = None
    testRecipient: Optional[str] = None


class ParseResumeRequest(BaseModel):
    filename: str
    fileDataBase64: str


class AutoScheduleRequest(BaseModel):
    roleId: str
    dateStr: str = ""
    startTimeStr: str = ""
    endDateStr: str = ""
    endTimeStr: str = ""
    accessMode: str = "TIMED"  # "TIMED" | "FLEXIBLE"
    slotMinutes: int = 30
    minMatchScore: int = 50
    maxSlots: int = 45
    maxPerDay: int = 15


class DeleteVideosRequest(BaseModel):
    videoIds: List[str] = []
    purgeAll: bool = False


class DeleteCandidateAccountRequest(BaseModel):
    candidateEmail: str


class EmailVerificationRequest(BaseModel):
    candidateEmail: str
    candidateName: str = "Candidate"
    portalBaseUrl: Optional[str] = None


class AutomaticProcessApplicationRequest(BaseModel):
    applicationId: str


class AutomaticFinalizeInterviewRequest(BaseModel):
    applicationId: str


class CandidateLoginRequest(BaseModel):
    email: str
    password: str


class CandidateSignupRequest(BaseModel):
    email: str
    password: str
    fullName: str = "Candidate"


class CandidateGoogleAuthRequest(BaseModel):
    credential: str = ""
    email: str = ""
    fullName: str = ""
    avatarUrl: str = ""
    oauthTokenHash: str = ""


class AdminLoginRequest(BaseModel):
    email: str
    password: str


class AdminChangePasswordRequest(BaseModel):
    currentPassword: str
    newPassword: str







