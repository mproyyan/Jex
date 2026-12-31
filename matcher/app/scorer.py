"""Two-stage local semantic job scorer using Bi-Encoder and Cross-Encoder models."""

from __future__ import annotations

import hashlib
import math
import re
import time
from collections.abc import Sequence
from typing import Protocol

import numpy as np

from app.chunker import build_job_chunks, clean_text
from app.schemas import JobInput, JobScoreResult, ProfileInput, ScoreResponse

DEFAULT_BI_ENCODER_MODEL = "BAAI/bge-small-en-v1.5"
DEFAULT_RERANKER_MODEL = "Xenova/ms-marco-MiniLM-L-6-v2"


class EmbedderBackend(Protocol):
    """Minimal protocol for text embedding backends."""

    def embed(self, texts: Sequence[str]) -> np.ndarray:
        """Return an (N, D) array of embedding vectors for the input texts."""


class RerankerBackend(Protocol):
    """Minimal protocol for cross-encoder reranker backends."""

    def score_pairs(self, pairs: Sequence[tuple[str, str]]) -> list[float]:
        """Return one raw logit score per (query, document) pair."""


class FastEmbedBiEncoder:
    """CPU ONNX Bi-Encoder backed by fastembed TextEmbedding."""

    def __init__(
        self,
        model_name: str = DEFAULT_BI_ENCODER_MODEL,
        cache_dir: str | None = None,
        threads: int | None = None,
    ) -> None:
        from fastembed import TextEmbedding

        self._model = TextEmbedding(
            model_name=model_name,
            cache_dir=cache_dir,
            threads=threads,
        )

    def embed(self, texts: Sequence[str]) -> np.ndarray:
        if not texts:
            return np.empty((0, 0), dtype=np.float32)
        vectors = list(self._model.embed(list(texts)))
        return np.asarray(vectors, dtype=np.float32)


class FastEmbedCrossEncoder:
    """CPU ONNX Cross-Encoder backed by fastembed TextCrossEncoder."""

    def __init__(
        self,
        model_name: str = DEFAULT_RERANKER_MODEL,
        cache_dir: str | None = None,
        threads: int | None = None,
    ) -> None:
        from fastembed.rerank.cross_encoder import TextCrossEncoder

        self._model = TextCrossEncoder(
            model_name=model_name,
            cache_dir=cache_dir,
            threads=threads,
        )

    def score_pairs(self, pairs: Sequence[tuple[str, str]]) -> list[float]:
        if not pairs:
            return []
        return [float(score) for score in self._model.rerank_pairs(list(pairs))]


def normalize_vectors(arr: np.ndarray) -> np.ndarray:
    """L2-normalize rows of a 2D embedding matrix safely."""
    matrix = np.asarray(arr, dtype=np.float32)
    if matrix.size == 0:
        return matrix
    if matrix.ndim == 1:
        matrix = matrix.reshape(1, -1)
    norms = np.linalg.norm(matrix, axis=1, keepdims=True)
    return matrix / (norms + 1e-12)


def sigmoid(x: float) -> float:
    """Numerically stable sigmoid converting a raw logit into [0.0, 1.0]."""
    if x >= 0.0:
        z = math.exp(-x)
        return 1.0 / (1.0 + z)
    z = math.exp(x)
    return z / (1.0 + z)


def _dedupe_cards(cards: Sequence[str]) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for raw in cards:
        cleaned = clean_text(raw)
        if not cleaned or cleaned in seen:
            continue
        seen.add(cleaned)
        result.append(cleaned)
    return result


def compute_negative_penalty(max_neg_sim: float, trigger: float, weight: float) -> float:
    """Subtract a scaled penalty when similarity to avoid cards exceeds trigger."""
    if max_neg_sim <= trigger or weight <= 0.0:
        return 0.0
    return max(0.0, (max_neg_sim - trigger) * weight)


def compute_skill_bonus(
    job: JobInput,
    experience: str | None,
    base_score: float,
    weight: float,
) -> float:
    """Award a small bonus when an explicit job skill appears in the matched card."""
    if not experience or base_score < 0.40 or weight <= 0.0 or not job.skills:
        return 0.0
    exp_lower = experience.lower()
    for raw_skill in job.skills:
        skill = clean_text(raw_skill).lower()
        if len(skill) < 2:
            continue
        pattern = r"(?<![a-z0-9])" + re.escape(skill) + r"(?![a-z0-9])"
        if re.search(pattern, exp_lower):
            return float(weight)
    return 0.0


class SemanticScorer:
    """Two-stage semantic matcher with SHA-256 card embedding caching."""

    def __init__(
        self,
        bi_encoder_model: str = DEFAULT_BI_ENCODER_MODEL,
        reranker_model: str | None = DEFAULT_RERANKER_MODEL,
        cache_dir: str | None = None,
        threads: int | None = 2,
        embedder: EmbedderBackend | None = None,
        reranker: RerankerBackend | None = None,
    ) -> None:
        self.bi_encoder_model = bi_encoder_model
        self.reranker_model = reranker_model
        self.cache_dir = cache_dir
        self.threads = threads
        self._embedder = embedder
        self._reranker = reranker
        self._card_cache: dict[str, np.ndarray] = {}
        self.models_loaded: bool = embedder is not None and (
            reranker is not None or reranker_model is None
        )

    @property
    def cached_card_count(self) -> int:
        return len(self._card_cache)

    def _cache_key(self, text: str) -> str:
        payload = f"{self.bi_encoder_model}\0{text}".encode("utf-8")
        return hashlib.sha256(payload).hexdigest()

    def load_models(self) -> None:
        """Load ONNX Bi-Encoder and Cross-Encoder models into memory."""
        if self._embedder is None:
            self._embedder = FastEmbedBiEncoder(
                model_name=self.bi_encoder_model,
                cache_dir=self.cache_dir,
                threads=self.threads,
            )
        if self._reranker is None and self.reranker_model:
            self._reranker = FastEmbedCrossEncoder(
                model_name=self.reranker_model,
                cache_dir=self.cache_dir,
                threads=self.threads,
            )
        self.models_loaded = True

    def _ensure_embedder(self) -> EmbedderBackend:
        if self._embedder is None:
            self.load_models()
        assert self._embedder is not None
        return self._embedder

    def embed_cards(self, cards: Sequence[str]) -> np.ndarray:
        """Embed cards with SHA-256 caching, returning normalized (N, D) vectors."""
        if not cards:
            return np.empty((0, 0), dtype=np.float32)

        keys = [self._cache_key(card) for card in cards]
        missing_indices: list[int] = []
        missing_texts: list[str] = []
        for idx, (key, card) in enumerate(zip(keys, cards)):
            if key not in self._card_cache:
                missing_indices.append(idx)
                missing_texts.append(card)

        if missing_texts:
            embedder = self._ensure_embedder()
            new_vecs = normalize_vectors(embedder.embed(missing_texts))
            for idx, vec in zip(missing_indices, new_vecs):
                self._card_cache[keys[idx]] = vec

        return np.vstack([self._card_cache[key] for key in keys]).astype(np.float32)

    def score_job(
        self,
        job: JobInput,
        profile: ProfileInput,
        exp_cards: Sequence[str],
        exp_vecs: np.ndarray,
        neg_cards: Sequence[str],
        neg_vecs: np.ndarray,
    ) -> JobScoreResult:
        """Score a single job against pre-embedded experience and avoid cards."""
        job_start = time.perf_counter()
        chunks = build_job_chunks(job)

        if not chunks or not exp_cards or exp_vecs.size == 0:
            latency_ms = round((time.perf_counter() - job_start) * 1000.0, 2)
            return JobScoreResult(
                id=job.id,
                score=0.0,
                scorePercent=0,
                matched=False,
                latencyMs=latency_ms,
            )

        embedder = self._ensure_embedder()
        chunk_vecs = normalize_vectors(embedder.embed(chunks))

        # Stage 1: Bi-Encoder MaxSim across (job_chunk, experience_card) pairs.
        sim_pos = chunk_vecs @ exp_vecs.T
        flat_indices = np.argsort(sim_pos.ravel())[::-1]
        top_k = min(profile.topK, sim_pos.size)
        top_pairs: list[tuple[int, int, float]] = []
        for flat_idx in flat_indices[:top_k]:
            c_idx, e_idx = divmod(int(flat_idx), sim_pos.shape[1])
            top_pairs.append((c_idx, e_idx, float(sim_pos[c_idx, e_idx])))

        best_c_idx, best_e_idx, stage1_score = top_pairs[0]
        best_chunk = chunks[best_c_idx]
        best_experience = exp_cards[best_e_idx]

        # Negative anchor screening via Stage 1 cosine similarity.
        max_neg_sim = 0.0
        best_negative: str | None = None
        if neg_cards and neg_vecs.size > 0:
            sim_neg = chunk_vecs @ neg_vecs.T
            neg_flat_idx = int(np.argmax(sim_neg))
            _, neg_idx = divmod(neg_flat_idx, sim_neg.shape[1])
            max_neg_sim = float(sim_neg.ravel()[neg_flat_idx])
            best_negative = neg_cards[neg_idx]

        reranked = False
        stage2_score: float | None = None
        base_score = max(0.0, stage1_score)

        # Stage 2: Cross-Encoder reranking on top-K candidate pairs above floor.
        can_rerank = (
            profile.enableReranker
            and self._reranker is not None
            and stage1_score >= profile.stage1Floor
        )
        if can_rerank:
            assert self._reranker is not None
            pair_texts = [(chunks[c_idx], exp_cards[e_idx]) for c_idx, e_idx, _ in top_pairs]
            raw_logits = self._reranker.score_pairs(pair_texts)
            if len(raw_logits) == len(top_pairs):
                best_prob = -1.0
                for (c_idx, e_idx, _), logit in zip(top_pairs, raw_logits):
                    prob = sigmoid(float(logit) + profile.rerankerLogitShift)
                    if prob > best_prob:
                        best_prob = prob
                        best_c_idx = c_idx
                        best_e_idx = e_idx
                best_chunk = chunks[best_c_idx]
                best_experience = exp_cards[best_e_idx]
                stage2_score = best_prob
                base_score = best_prob
                reranked = True

        negative_penalty = compute_negative_penalty(
            max_neg_sim,
            profile.negativeTrigger,
            profile.negativePenaltyWeight,
        )
        skill_bonus = compute_skill_bonus(
            job,
            best_experience,
            base_score,
            profile.skillBonusWeight,
        )

        final_score = float(np.clip(base_score - negative_penalty + skill_bonus, 0.0, 1.0))
        score_percent = int(round(final_score * 100))
        matched = final_score >= profile.threshold
        latency_ms = round((time.perf_counter() - job_start) * 1000.0, 2)

        return JobScoreResult(
            id=job.id,
            score=round(final_score, 4),
            scorePercent=score_percent,
            matched=matched,
            bestExperience=best_experience,
            bestChunk=best_chunk,
            bestNegative=best_negative if negative_penalty > 0.0 else None,
            negativeScore=round(max(0.0, max_neg_sim), 4),
            negativePenalty=round(negative_penalty, 4),
            skillBonus=round(skill_bonus, 4),
            stage1Score=round(max(0.0, stage1_score), 4),
            stage2Score=round(stage2_score, 4) if stage2_score is not None else None,
            reranked=reranked,
            latencyMs=latency_ms,
        )

    def score_batch(self, jobs: Sequence[JobInput], profile: ProfileInput) -> ScoreResponse:
        """Score a batch of jobs, embedding unique profile cards once."""
        batch_start = time.perf_counter()
        if not jobs:
            return ScoreResponse(results=[], totalLatencyMs=0.0)

        exp_cards = _dedupe_cards(profile.experiences)
        neg_cards = _dedupe_cards(profile.negatives)
        exp_vecs = self.embed_cards(exp_cards)
        neg_vecs = self.embed_cards(neg_cards)

        results = [
            self.score_job(job, profile, exp_cards, exp_vecs, neg_cards, neg_vecs)
            for job in jobs
        ]
        total_ms = round((time.perf_counter() - batch_start) * 1000.0, 2)
        return ScoreResponse(results=results, totalLatencyMs=total_ms)
