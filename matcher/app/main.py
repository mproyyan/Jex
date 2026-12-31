"""FastAPI service exposing the local semantic job matcher."""

from __future__ import annotations

import os
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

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


def create_app(scorer: SemanticScorer | None = None) -> FastAPI:
    """Build and configure the FastAPI application instance."""
    active_scorer = scorer if scorer is not None else create_default_scorer()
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
        return active_scorer.score_batch(payload.jobs, payload.profile)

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
        profile = ProfileInput(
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
        )
        return active_scorer.score_batch([job], profile).results[0]

    return application


app = create_app()
