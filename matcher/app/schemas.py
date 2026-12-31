"""Pydantic request and response schemas for the semantic matcher API."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field


class JobInput(BaseModel):
    """Subset of scraped Upwork job fields used for semantic matching."""

    model_config = ConfigDict(extra="ignore")

    id: str
    title: str = ""
    description: str = ""
    skills: list[str] = Field(default_factory=list)
    screeningQuestions: list[str] = Field(default_factory=list)


class ProfileInput(BaseModel):
    """User experience/avoid card profile and scoring thresholds."""

    experiences: list[str] = Field(default_factory=list)
    negatives: list[str] = Field(default_factory=list)
    threshold: float = Field(default=0.70, ge=0.0, le=1.0)
    negativePenaltyWeight: float = Field(default=0.80, ge=0.0, le=2.0)
    negativeTrigger: float = Field(default=0.70, ge=0.0, le=1.0)
    stage1Floor: float = Field(default=0.35, ge=0.0, le=1.0)
    rerankerLogitShift: float = Field(default=1.0, ge=-5.0, le=5.0)
    skillBonusWeight: float = Field(default=0.05, ge=0.0, le=0.25)
    enableReranker: bool = True
    topK: int = Field(default=3, ge=1, le=20)


class ScoreRequest(BaseModel):
    """Batch scoring request payload."""

    jobs: list[JobInput]
    profile: ProfileInput


class JobScoreResult(BaseModel):
    """Explainable semantic match score for a single job."""

    id: str
    score: float
    scorePercent: int
    matched: bool
    bestExperience: str | None = None
    bestChunk: str | None = None
    bestNegative: str | None = None
    negativeScore: float = 0.0
    negativePenalty: float = 0.0
    skillBonus: float = 0.0
    stage1Score: float = 0.0
    stage2Score: float | None = None
    reranked: bool = False
    latencyMs: float = 0.0


class ScoreResponse(BaseModel):
    """Batch scoring response payload."""

    results: list[JobScoreResult]
    totalLatencyMs: float


class TestPairRequest(BaseModel):
    """Single-job test request payload for debugging and popup sandbox."""

    experience: str | None = None
    experiences: list[str] = Field(default_factory=list)
    negatives: list[str] = Field(default_factory=list)
    title: str = ""
    description: str = ""
    skills: list[str] = Field(default_factory=list)
    screeningQuestions: list[str] = Field(default_factory=list)
    threshold: float = Field(default=0.70, ge=0.0, le=1.0)
    negativePenaltyWeight: float = Field(default=0.80, ge=0.0, le=2.0)
    negativeTrigger: float = Field(default=0.70, ge=0.0, le=1.0)
    stage1Floor: float = Field(default=0.35, ge=0.0, le=1.0)
    rerankerLogitShift: float = Field(default=1.0, ge=-5.0, le=5.0)
    skillBonusWeight: float = Field(default=0.05, ge=0.0, le=0.25)
    enableReranker: bool = True
    topK: int = Field(default=3, ge=1, le=20)


class HealthResponse(BaseModel):
    """Service readiness and loaded model metadata."""

    status: str
    modelsLoaded: bool
    biEncoder: str
    reranker: str | None
    uptimeSec: float
    cachedCards: int
