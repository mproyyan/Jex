"""FastAPI service exposing the local semantic job matcher."""

from __future__ import annotations

import os
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.profile_loader import load_default_profile
from app.schemas import (
    HealthResponse,
    JobInput,
    JobScoreResult,
    ProfileInput,
    ScoreRequest,
    ScoreResponse,
    TestPairRequest,
)
from app.scorer import DEFAULT_BI_ENCODER_MODEL, DEFAULT_RERANKER_MODEL, SemanticScorer


def _parse_threads() -> int:
    raw = os.getenv("ONNX_INTRA_OP_NUM_THREADS") or os.getenv("OMP_NUM_THREADS") or "2"
    try:
        return max(1, int(raw))
    except ValueError:
        return 2


def create_default_scorer() -> SemanticScorer:
    """Create the default SemanticScorer configured from environment variables."""
    bi_encoder_model = os.getenv("BI_ENCODER_MODEL", DEFAULT_BI_ENCODER_MODEL).strip()
    reranker_model = os.getenv("RERANKER_MODEL", DEFAULT_RERANKER_MODEL).strip() or None
    cache_dir = os.getenv("FASTEMBED_CACHE_PATH") or None
    threads = _parse_threads()
    return SemanticScorer(
        bi_encoder_model=bi_encoder_model,
        reranker_model=reranker_model,
        cache_dir=cache_dir,
        threads=threads,
    )


def _apply_default_profile(
    profile: ProfileInput,
    default_experiences: list[str],
    default_negatives: list[str],
) -> ProfileInput:
    experiences = profile.experiences if profile.experiences else list(default_experiences)
    negatives = profile.negatives if profile.negatives else list(default_negatives)
    if experiences is profile.experiences and negatives is profile.negatives:
        return profile
    return profile.model_copy(update={"experiences": experiences, "negatives": negatives})


def create_app(
    scorer: SemanticScorer | None = None,
    default_profile_path: str | None = None,
) -> FastAPI:
    """Build and configure the FastAPI application instance."""
    active_scorer = scorer if scorer is not None else create_default_scorer()
    profile_path = (
        default_profile_path
        if default_profile_path is not None
        else os.getenv("DEFAULT_PROFILE_PATH")
    )
    default_experiences, default_negatives = load_default_profile(profile_path)
    started_at = time.monotonic()

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        skip_load = os.getenv("SKIP_MODEL_LOAD_ON_STARTUP", "0").strip() == "1"
        if not skip_load and not active_scorer.models_loaded:
            active_scorer.load_models()
        yield

    application = FastAPI(
        title="Jex Local Semantic Job Matcher",
        version="0.1.0",
        lifespan=lifespan,
    )
    application.state.scorer = active_scorer

    @application.get("/health", response_model=HealthResponse)
    def health() -> HealthResponse:
        return HealthResponse(
            status="ok" if active_scorer.models_loaded else "loading",
            modelsLoaded=active_scorer.models_loaded,
            biEncoder=active_scorer.bi_encoder_model,
            reranker=active_scorer.reranker_model,
            uptimeSec=round(time.monotonic() - started_at, 2),
            cachedCards=active_scorer.cached_card_count,
        )

    @application.post("/score", response_model=ScoreResponse)
    def score_jobs(payload: ScoreRequest) -> ScoreResponse:
        profile = _apply_default_profile(
            payload.profile,
            default_experiences,
            default_negatives,
        )
        return active_scorer.score_batch(payload.jobs, profile)

    @application.post("/test-pair", response_model=JobScoreResult)
    def test_pair(payload: TestPairRequest) -> JobScoreResult:
        experiences = list(payload.experiences)
        if payload.experience and payload.experience.strip():
            experiences.insert(0, payload.experience.strip())
        job = JobInput(
            id="test-pair",
            title=payload.title,
            description=payload.description,
            skills=payload.skills,
            screeningQuestions=payload.screeningQuestions,
        )
        profile = _apply_default_profile(
            ProfileInput(
                experiences=experiences,
                negatives=payload.negatives,
                threshold=payload.threshold,
                negativePenaltyWeight=payload.negativePenaltyWeight,
                negativeTrigger=payload.negativeTrigger,
                stage1Floor=payload.stage1Floor,
                rerankerLogitShift=payload.rerankerLogitShift,
                skillBonusWeight=payload.skillBonusWeight,
                enableReranker=payload.enableReranker,
                topK=payload.topK,
            ),
            default_experiences,
            default_negatives,
        )
        return active_scorer.score_batch([job], profile).results[0]

    return application


app = create_app()
