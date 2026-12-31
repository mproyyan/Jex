"""Job text cleaning and overlapping sentence chunking utilities."""

from __future__ import annotations

import html
import re

from app.schemas import JobInput

_HTML_TAG_RE = re.compile(r"<[^>]+>")
_MULTI_SPACE_RE = re.compile(r"[ \t\r\f\v]+")
_MULTI_NEWLINE_RE = re.compile(r"\n+")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+|\n+|(?:^|\s)[-•*]\s+")


def clean_text(text: str | None) -> str:
    """Strip HTML tags, unescape entities, and normalize whitespace."""
    if not text:
        return ""
    value = html.unescape(str(text))
    value = _HTML_TAG_RE.sub(" ", value)
    value = value.replace("\r\n", "\n").replace("\r", "\n")
    lines = [_MULTI_SPACE_RE.sub(" ", line).strip() for line in value.split("\n")]
    value = "\n".join(line for line in lines if line)
    return _MULTI_NEWLINE_RE.sub("\n", value).strip()


def split_sentences(text: str) -> list[str]:
    """Split cleaned text into non-empty sentence or bullet segments."""
    cleaned = clean_text(text)
    if not cleaned:
        return []
    parts = [part.strip() for part in _SENTENCE_SPLIT_RE.split(cleaned)]
    return [part for part in parts if part]


def _build_header(title: str, skills: list[str], max_skills: int = 15) -> str:
    header_parts: list[str] = []
    if title:
        header_parts.append(title)
    if skills:
        header_parts.append(f"Skills: {', '.join(skills[:max_skills])}")
    return "\n".join(header_parts)


def _build_questions_text(questions: list[str], max_chars: int = 400) -> str:
    cleaned_qs = [clean_text(q) for q in questions if clean_text(q)]
    if not cleaned_qs:
        return ""
    joined = "Questions: " + " | ".join(cleaned_qs)
    if len(joined) > max_chars:
        return joined[: max_chars - 3].rstrip() + "..."
    return joined


def build_job_chunks(
    job: JobInput,
    max_short_chars: int = 450,
    window_sentences: int = 3,
    stride: int = 2,
    max_chunks: int = 8,
) -> list[str]:
    """Build clean, deduplicated overlapping text chunks for a job post.

    Uses only semantic job fields (title, skills, description, screeningQuestions)
    and deliberately ignores volatile metadata.
    """
    title = clean_text(job.title)
    skills = [clean_text(s) for s in job.skills if clean_text(s)]
    description = clean_text(job.description)
    questions_text = _build_questions_text(job.screeningQuestions)
    header = _build_header(title, skills)

    if not description:
        parts = [p for p in (header, questions_text) if p]
        return ["\n".join(parts)] if parts else []

    if len(description) <= max_short_chars:
        parts = [p for p in (header, description, questions_text) if p]
        return ["\n".join(parts)] if parts else []

    sentences = split_sentences(description)
    if not sentences:
        parts = [p for p in (header, questions_text) if p]
        return ["\n".join(parts)] if parts else []

    safe_window = max(1, window_sentences)
    safe_stride = max(1, stride)
    short_title = title[:120].strip() if title else ""

    chunks: list[str] = []
    seen: set[str] = set()

    def add_chunk(chunk: str) -> None:
        normalized = chunk.strip()
        if not normalized or normalized in seen or len(chunks) >= max_chunks:
            return
        seen.add(normalized)
        chunks.append(normalized)

    idx = 0
    while idx < len(sentences) and len(chunks) < max_chunks:
        body = " ".join(sentences[idx : idx + safe_window])
        if idx == 0:
            chunk = f"{header}\n{body}" if header else body
        else:
            chunk = f"Title: {short_title}\n{body}" if short_title else body
        add_chunk(chunk)
        if idx + safe_window >= len(sentences):
            break
        idx += safe_stride

    if questions_text and len(chunks) < max_chunks:
        q_chunk = f"Title: {short_title}\n{questions_text}" if short_title else questions_text
        add_chunk(q_chunk)

    return chunks
