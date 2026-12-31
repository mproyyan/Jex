"""Unit tests for chunker, two-stage scorer, and FastAPI routes."""

from __future__ import annotations

import numpy as np
from fastapi.testclient import TestClient

from app.chunker import build_job_chunks, clean_text
from app.main import create_app
from app.schemas import JobInput, ProfileInput
from app.scorer import SemanticScorer, sigmoid


class FakeEmbedder:
    """Deterministic keyword-based embedder for fast offline tests."""

    def __init__(self) -> None:
        self.calls: list[list[str]] = []

    def embed(self, texts: list[str]) -> np.ndarray:
        self.calls.append(list(texts))
        rows: list[list[float]] = []
        for text in texts:
            low = text.lower()
            ecom = 1.0 if any(k in low for k in ("ecommerce", "e-commerce", "selling", "store", "glasses", "laravel")) else 0.0
            ios = 1.0 if any(k in low for k in ("ios", "swiftui", "watch")) else 0.0
            design = 1.0 if any(k in low for k in ("figma", "mockup", "video editing", "logo")) else 0.0
            other = 1.0 if (ecom + ios + design) == 0.0 else 0.0
            rows.append([ecom, ios, design, other])
        return np.asarray(rows, dtype=np.float32)


class FakeReranker:
    """Deterministic cross-encoder returning configurable logits."""

    def __init__(self, logit_map: dict[tuple[str, str], float] | None = None, default_logit: float = 0.0) -> None:
        self.logit_map = logit_map or {}
        self.default_logit = default_logit
        self.pair_calls: list[list[tuple[str, str]]] = []

    def score_pairs(self, pairs: list[tuple[str, str]]) -> list[float]:
        self.pair_calls.append(list(pairs))
        scores: list[float] = []
        for query, doc in pairs:
            matched_val = self.default_logit
            for (q_sub, d_sub), val in self.logit_map.items():
                if q_sub.lower() in query.lower() and d_sub.lower() in doc.lower():
                    matched_val = val
                    break
            scores.append(matched_val)
        return scores


def test_clean_text_strips_html_and_normalizes_whitespace() -> None:
    raw = "<p>Hello &amp;   welcome!</p>\r\n\r\n   Second   line\t<b>here</b>"
    assert clean_text(raw) == "Hello & welcome!\nSecond line here"


def test_build_job_chunks_short_job_stays_combined() -> None:
    job = JobInput(
        id="1",
        title="Website for selling glasses",
        description="Need an online store with checkout.",
        skills=["Laravel", "Web Development"],
    )
    chunks = build_job_chunks(job)
    assert len(chunks) == 1
    assert "Website for selling glasses" in chunks[0]
    assert "Skills: Laravel, Web Development" in chunks[0]
    assert "Need an online store with checkout." in chunks[0]


def test_build_job_chunks_long_job_creates_overlapping_prefixed_chunks() -> None:
    sentences = [f"Sentence number {i} describes project work clearly." for i in range(1, 16)]
    job = JobInput(
        id="2",
        title="Custom Laravel E-Commerce Platform",
        description=" ".join(sentences),
        skills=["Laravel", "Vue"],
        screeningQuestions=["Share two stores you built."],
    )
    chunks = build_job_chunks(job, max_short_chars=120, window_sentences=3, stride=2, max_chunks=8)
    assert len(chunks) >= 3
    assert chunks[0].startswith("Custom Laravel E-Commerce Platform")
    assert all("Custom Laravel E-Commerce Platform" in c for c in chunks)
    # Overlap check: sentence 3 appears in both chunk 0 and chunk 1
    assert "Sentence number 3" in chunks[0]
    assert "Sentence number 3" in chunks[1]
    assert any("Share two stores you built." in c for c in chunks)


def test_build_job_chunks_empty_job_returns_empty_list() -> None:
    job = JobInput(id="3", title="", description="   ", skills=[])
    assert build_job_chunks(job) == []


def test_sigmoid_stability() -> None:
    assert abs(sigmoid(0.0) - 0.5) < 1e-6
    assert sigmoid(1000.0) == 1.0
    assert sigmoid(-1000.0) < 1e-12


def test_card_embedding_cache_avoids_reembedding() -> None:
    embedder = FakeEmbedder()
    scorer = SemanticScorer(embedder=embedder, reranker=FakeReranker(default_logit=2.0))
    profile = ProfileInput(
        experiences=["Built custom e-commerce websites using Laravel."],
        negatives=["Figma-only UI/UX mockup design."],
    )
    job = JobInput(id="10", title="Online store for glasses", description="Selling glasses online.")

    scorer.score_batch([job], profile)
    assert scorer.cached_card_count == 2
    first_call_count = len(embedder.calls)

    # Second run only embeds the job chunk, NOT the cached experience/negative cards.
    scorer.score_batch([job], profile)
    assert len(embedder.calls) == first_call_count + 1
    assert embedder.calls[-1] == build_job_chunks(job)


def test_stage1_early_exit_skips_reranker() -> None:
    embedder = FakeEmbedder()
    reranker = FakeReranker(default_logit=5.0)
    scorer = SemanticScorer(embedder=embedder, reranker=reranker)
    profile = ProfileInput(
        experiences=["Built iOS apps using SwiftUI."],
        stage1Floor=0.35,
    )
    job = JobInput(id="11", title="Data entry clerk", description="Format spreadsheets daily.")

    res = scorer.score_batch([job], profile).results[0]
    assert res.reranked is False
    assert res.stage2Score is None
    assert res.matched is False
    assert reranker.pair_calls == []


def test_stage2_reranker_picks_highest_sigmoid_pair_and_applies_skill_bonus() -> None:
    embedder = FakeEmbedder()
    reranker = FakeReranker(
        logit_map={
            ("glasses", "Laravel"): 1.6,   # sigmoid ~= 0.832
            ("glasses", "Vue"): -0.5,      # sigmoid ~= 0.378
        }
    )
    scorer = SemanticScorer(embedder=embedder, reranker=reranker)
    profile = ProfileInput(
        experiences=[
            "Built responsive admin dashboards in Vue for retail stores.",
            "Built custom e-commerce websites using Laravel.",
        ],
        threshold=0.70,
        rerankerLogitShift=0.0,
        skillBonusWeight=0.05,
        topK=2,
    )
    job = JobInput(
        id="12",
        title="Website for selling glasses brand",
        description="Need an online store.",
        skills=["Laravel"],
    )

    res = scorer.score_batch([job], profile).results[0]
    assert res.reranked is True
    assert res.bestExperience == "Built custom e-commerce websites using Laravel."
    assert res.skillBonus == 0.05
    assert res.score > 0.85
    assert res.matched is True


def test_negative_penalty_only_triggers_above_threshold() -> None:
    embedder = FakeEmbedder()
    reranker = FakeReranker(default_logit=2.0)  # sigmoid ~= 0.8808
    scorer = SemanticScorer(embedder=embedder, reranker=reranker)

    profile = ProfileInput(
        experiences=["Built custom e-commerce websites using Laravel."],
        negatives=["Figma-only UI/UX mockups and logo design."],
        negativeTrigger=0.70,
        negativePenaltyWeight=0.80,
        rerankerLogitShift=0.0,
        threshold=0.70,
    )
    design_job = JobInput(
        id="13",
        title="Figma mockup for glasses store",
        description="Design only in Figma for our glasses brand, no coding.",
    )
    res = scorer.score_batch([design_job], profile).results[0]
    assert res.negativeScore > 0.55
    assert res.negativePenalty > 0.0
    assert res.bestNegative == "Figma-only UI/UX mockups and logo design."
    assert res.score < res.stage2Score

    clean_job = JobInput(
        id="14",
        title="Build Laravel e-commerce store",
        description="Develop a website for selling glasses.",
    )
    clean_res = scorer.score_batch([clean_job], profile).results[0]
    assert clean_res.negativePenalty == 0.0
    assert clean_res.bestNegative is None
    assert clean_res.matched is True


def test_empty_jobs_and_empty_experiences_do_not_crash() -> None:
    scorer = SemanticScorer(embedder=FakeEmbedder(), reranker=FakeReranker())
    empty_jobs = scorer.score_batch([], ProfileInput(experiences=["Laravel"]))
    assert empty_jobs.results == []

    no_exp = scorer.score_batch([JobInput(id="15", title="Web dev")], ProfileInput(experiences=[]))
    assert len(no_exp.results) == 1
    assert no_exp.results[0].score == 0.0
    assert no_exp.results[0].matched is False


def test_score_clamps_to_unit_interval() -> None:
    embedder = FakeEmbedder()
    reranker = FakeReranker(default_logit=12.0)  # sigmoid ~= 1.0
    scorer = SemanticScorer(embedder=embedder, reranker=reranker)
    res = scorer.score_batch(
        [JobInput(id="16", title="Laravel store", skills=["Laravel"])],
        ProfileInput(experiences=["Built e-commerce using Laravel."], skillBonusWeight=0.10),
    ).results[0]
    assert 0.0 <= res.score <= 1.0
    assert res.scorePercent == 100


def test_fastapi_endpoints() -> None:
    fake_scorer = SemanticScorer(
        bi_encoder_model="fake-bi",
        reranker_model="fake-ce",
        embedder=FakeEmbedder(),
        reranker=FakeReranker(default_logit=2.0),
    )
    client = TestClient(create_app(fake_scorer))

    health = client.get("/health")
    assert health.status_code == 200
    health_data = health.json()
    assert health_data["status"] == "ok"
    assert health_data["modelsLoaded"] is True
    assert health_data["biEncoder"] == "fake-bi"
    assert health_data["reranker"] == "fake-ce"

    score_resp = client.post(
        "/score",
        json={
            "jobs": [
                {
                    "id": "job-1",
                    "title": "Build glasses ecommerce website",
                    "description": "Selling glasses online.",
                    "skills": ["Laravel"],
                    "proposalsTier": "10 to 15",
                    "postedText": "2 minutes ago",
                }
            ],
            "profile": {
                "experiences": ["Built custom e-commerce websites using Laravel."],
                "negatives": [],
                "threshold": 0.70,
            },
        },
    )
    assert score_resp.status_code == 200
    body = score_resp.json()
    assert len(body["results"]) == 1
    assert body["results"][0]["id"] == "job-1"
    assert body["results"][0]["matched"] is True

    pair_resp = client.post(
        "/test-pair",
        json={
            "experience": "Built custom e-commerce websites using Laravel.",
            "title": "Website for selling my glasses brand",
            "description": "Online store with checkout.",
            "skills": ["Web Development"],
        },
    )
    assert pair_resp.status_code == 200
    pair_body = pair_resp.json()
    assert pair_body["id"] == "test-pair"
    assert pair_body["matched"] is True


def test_default_profile_fallback_and_request_override(tmp_path) -> None:
    import json

    from app.profile_loader import load_default_profile

    missing = tmp_path / "does-not-exist.json"
    assert load_default_profile(str(missing)) == ([], [])
    assert load_default_profile(None) == ([], [])

    profile_file = tmp_path / "profile.json"
    profile_file.write_text(
        json.dumps(
            {
                "experiences": ["Built custom e-commerce websites using Laravel.", "  "],
                "negatives": ["Figma-only UI/UX mockups."],
            }
        ),
        encoding="utf-8",
    )

    fake_scorer = SemanticScorer(
        bi_encoder_model="fake-bi",
        reranker_model="fake-ce",
        embedder=FakeEmbedder(),
        reranker=FakeReranker(default_logit=2.0),
    )
    client = TestClient(create_app(fake_scorer, default_profile_path=str(profile_file)))

    # Request omits experiences and negatives -> falls back to profile.json
    fallback_resp = client.post(
        "/score",
        json={
            "jobs": [{"id": "fb-1", "title": "Website for selling glasses"}],
            "profile": {"experiences": [], "negatives": [], "rerankerLogitShift": 0.0},
        },
    )
    assert fallback_resp.status_code == 200
    fb = fallback_resp.json()["results"][0]
    assert fb["matched"] is True
    assert fb["bestExperience"] == "Built custom e-commerce websites using Laravel."

    # Request supplies experiences -> overrides profile.json
    override_resp = client.post(
        "/score",
        json={
            "jobs": [{"id": "ov-1", "title": "Build iOS SwiftUI app"}],
            "profile": {
                "experiences": ["Built native iOS apps using SwiftUI."],
                "negatives": [],
                "rerankerLogitShift": 0.0,
            },
        },
    )
    assert override_resp.status_code == 200
    ov = override_resp.json()["results"][0]
    assert ov["bestExperience"] == "Built native iOS apps using SwiftUI."
