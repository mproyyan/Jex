"""Local accuracy, latency, and RAM benchmark comparing Cross-Encoder rerankers."""

from __future__ import annotations

import json
import os
import re
import resource
import shutil
import subprocess
import sys
import time
from pathlib import Path

from app.schemas import JobInput, ProfileInput
from app.scorer import DEFAULT_BI_ENCODER_MODEL, SemanticScorer

REPO_ROOT = Path(__file__).resolve().parent.parent
CARDS_PATH = REPO_ROOT / "experience-cards" / "ALL-CARDS.md"
CACHE_DIR = str(Path(os.getenv("FASTEMBED_CACHE_PATH", str(REPO_ROOT / "matcher-cache"))))
THREADS = int(os.getenv("ONNX_INTRA_OP_NUM_THREADS") or os.getenv("OMP_NUM_THREADS") or "2")

RERANKER_CANDIDATES = [
    "Xenova/ms-marco-MiniLM-L-6-v2",
    "BAAI/bge-reranker-base",
]

SYNTHETIC_CASES: list[dict] = [
    # Expected Matches (>= 70%)
    {
        "label": "MATCH",
        "name": "Glasses brand e-commerce site",
        "job": {
            "id": "syn-pos-1",
            "title": "I need to build a website for selling my glasses brand",
            "description": "Looking for someone to build an online store where customers can browse eyewear frames, select variants, add to cart, and check out.",
            "skills": ["Web Development", "Online Store"],
        },
    },
    {
        "label": "MATCH",
        "name": "Shopify/custom skincare store (must NOT penalize)",
        "job": {
            "id": "syn-pos-2",
            "title": "Build a Shopify or custom online store to sell our skincare products",
            "description": "We want an e-commerce website to launch our skincare brand online with clean product pages and inventory management.",
            "skills": ["Ecommerce", "Shopify", "Web Development"],
        },
    },
    {
        "label": "MATCH",
        "name": "Go REST API + Postgres + Docker",
        "job": {
            "id": "syn-pos-3",
            "title": "Need a Go REST API backend with PostgreSQL and Docker for our SaaS",
            "description": "Build and containerize a fast Golang API service backed by PostgreSQL with clean OpenAPI documentation.",
            "skills": ["Golang", "PostgreSQL", "Docker", "RESTful API"],
        },
    },
    {
        "label": "MATCH",
        "name": "iOS SwiftUI + Apple Watch live location",
        "job": {
            "id": "syn-pos-4",
            "title": "Looking for an iOS SwiftUI developer to build an iPhone and Apple Watch live location app",
            "description": "Users should share their live walk status with family members and view updates on Apple Watch using CloudKit.",
            "skills": ["SwiftUI", "iOS", "watchOS", "CloudKit"],
        },
    },
    {
        "label": "MATCH",
        "name": "Chrome extension + Telegram alerts",
        "job": {
            "id": "syn-pos-5",
            "title": "Build a Chrome extension that monitors a web page and sends Telegram alerts",
            "description": "Need a Manifest V3 extension to periodically check a dashboard page for new listings and push instant alerts to a Telegram bot.",
            "skills": ["Chrome Extension", "JavaScript", "Telegram Bot"],
        },
    },
    {
        "label": "MATCH",
        "name": "Multi-source job portal scraper",
        "job": {
            "id": "syn-pos-6",
            "title": "Scrape 4 job portals into one searchable web dashboard",
            "description": "Collect listings from multiple job sites, deduplicate them in PostgreSQL, and expose a fast filterable search web app.",
            "skills": ["Web Scraping", "PostgreSQL", "React"],
        },
    },
    {
        "label": "MATCH",
        "name": "Three.js 3D product landing page",
        "job": {
            "id": "syn-pos-7",
            "title": "Interactive 3D product showcase landing page with Three.js and React",
            "description": "Create a scroll-driven B2B showcase site featuring an interactive 3D model and smooth animations deployed on Vercel.",
            "skills": ["Three.js", "React", "TypeScript"],
        },
    },
    {
        "label": "MATCH",
        "name": "Laravel RabbitMQ email queue fix",
        "job": {
            "id": "syn-pos-8",
            "title": "Fix slow Laravel bulk email sending using RabbitMQ background queues",
            "description": "Our ERP platform freezes when sending bulk notifications. Move email triggers to async RabbitMQ workers.",
            "skills": ["Laravel", "PHP", "RabbitMQ"],
        },
    },
    # Expected Non-Matches / Design & Editing Traps (< 70%, target < 45%)
    {
        "label": "AVOID",
        "name": "Figma-only glasses mockup (trap)",
        "job": {
            "id": "syn-neg-1",
            "title": "Need a Figma UI/UX designer to design mockups for my glasses brand website",
            "description": "Design only, no coding or development required. Deliver wireframes, typography, and clickable Figma prototypes.",
            "skills": ["Figma", "UI/UX Design", "Wireframing"],
        },
    },
    {
        "label": "AVOID",
        "name": "Video editor for glasses brand ads (trap)",
        "job": {
            "id": "syn-neg-2",
            "title": "Looking for a video editor to edit TikTok and Instagram Reels ads for my glasses brand",
            "description": "Must be skilled in Premiere Pro, CapCut, and After Effects for fast-paced social media video ads.",
            "skills": ["Video Editing", "After Effects", "Premiere Pro"],
        },
    },
    {
        "label": "AVOID",
        "name": "Logo & Canva banner designer",
        "job": {
            "id": "syn-neg-3",
            "title": "Graphic designer needed for logo, brand identity, and Canva social media banners",
            "description": "Create a minimalist brand logo, color palette guide, and promotional Photoshop banners.",
            "skills": ["Graphic Design", "Logo Design", "Adobe Photoshop"],
        },
    },
    {
        "label": "AVOID",
        "name": "Virtual assistant data entry",
        "job": {
            "id": "syn-neg-4",
            "title": "Virtual assistant for daily spreadsheet data entry and customer support chat",
            "description": "Copy leads into Excel spreadsheets, reply to customer emails, and handle cold outreach messages.",
            "skills": ["Data Entry", "Virtual Assistant", "Customer Support"],
        },
    },
    {
        "label": "AVOID",
        "name": "Android-only Kotlin developer",
        "job": {
            "id": "syn-neg-5",
            "title": "Native Android developer (Kotlin / Jetpack Compose) to fix our Android-only app",
            "description": "Looking for a Kotlin specialist to resolve Gradle crashes and build screens exclusively for Android.",
            "skills": ["Kotlin", "Android", "Jetpack Compose"],
        },
    },
    {
        "label": "AVOID",
        "name": "SEO & Meta Ads manager",
        "job": {
            "id": "syn-neg-6",
            "title": "SEO specialist and Meta Ads manager to scale our e-commerce traffic",
            "description": "Run Facebook and Google Ads campaigns, build backlinks, and write promotional ad copywriting.",
            "skills": ["SEO", "Google Ads", "Facebook Ads"],
        },
    },
]


def load_cards_from_markdown(path: Path) -> tuple[list[str], list[str]]:
    """Extract positive experience cards and negative avoid cards from ALL-CARDS.md."""
    if not path.exists():
        raise FileNotFoundError(f"Experience cards file not found: {path}")
    text = path.read_text(encoding="utf-8")

    pos_match = re.search(
        r"## Ready-to-Paste Experience Cards.*?\n```text\n(.*?)\n```",
        text,
        re.S,
    )
    neg_match = re.search(
        r"## Starter Avoid / Negative Cards.*?\n```text\n(.*?)\n```",
        text,
        re.S,
    )
    if not pos_match:
        raise ValueError("Could not find 'Ready-to-Paste Experience Cards' block in ALL-CARDS.md")

    experiences = [line.strip() for line in pos_match.group(1).splitlines() if line.strip()]
    negatives = (
        [line.strip() for line in neg_match.group(1).splitlines() if line.strip()]
        if neg_match
        else []
    )
    return experiences, negatives


def load_real_upwork_jobs(max_feed_jobs: int = 8) -> list[dict]:
    """Parse real Upwork jobs from local HTML samples using extension/lib/parser.js via node."""
    node_bin = shutil.which("node")
    if not node_bin:
        return []
    example_html = REPO_ROOT / "example.html"
    detail_html = REPO_ROOT / "upwork-job.html"
    if not example_html.exists() and not detail_html.exists():
        return []

    js_script = r"""
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = process.argv[1];
const testParserPath = path.join(root, 'test', 'test-parser.mjs');
const src = fs.readFileSync(testParserPath, 'utf8');
const cutIdx = src.indexOf('const doc = buildDom');
if (cutIdx === -1) {
  console.log('[]');
  process.exit(0);
}
// Extract helper DOM builder from test-parser.mjs without executing assertions.
const header = src.slice(0, cutIdx)
  .replace(/^import .*;$/gm, '')
  .replace(/const __dirname = .*;/, '')
  .replace(/const rootDir = .*;/, '')
  .replace(/const html = .*;/, '')
  .replace(/const parserCode = .*;/, '');
const parserCode = fs.readFileSync(path.join(root, 'extension/lib/parser.js'), 'utf8');
const sandbox = { console: { log() {}, error() {}, warn() {} } };
vm.createContext(sandbox);
vm.runInContext(parserCode, sandbox);
const domHelpers = vm.runInContext(header + '\n;({ buildDom })', sandbox);
const out = [];
const examplePath = path.join(root, 'example.html');
if (fs.existsSync(examplePath)) {
  const feedHtml = fs.readFileSync(examplePath, 'utf8');
  const feedDoc = domHelpers.buildDom(feedHtml);
  const jobs = JSON.parse(JSON.stringify(sandbox.UpworkFeedParser.extractJobsFromDocument(feedDoc) || []));
  for (const j of jobs) {
    out.push({
      id: String(j.id || ''),
      title: String(j.title || ''),
      description: String(j.description || ''),
      skills: Array.isArray(j.skills) ? j.skills : [],
      screeningQuestions: Array.isArray(j.screeningQuestions) ? j.screeningQuestions : [],
      source: 'example.html'
    });
  }
}
const detailPath = path.join(root, 'upwork-job.html');
if (fs.existsSync(detailPath)) {
  const dHtml = fs.readFileSync(detailPath, 'utf8');
  const dDoc = domHelpers.buildDom(dHtml);
  const dj = JSON.parse(JSON.stringify(sandbox.UpworkFeedParser.extractJobDetailFromJobPage(dDoc) || null));
  if (dj && dj.title) {
    out.push({
      id: String(dj.jobId || 'detail-sample'),
      title: String(dj.title || ''),
      description: String(dj.description || ''),
      skills: Array.isArray(dj.skills) ? dj.skills : [],
      screeningQuestions: Array.isArray(dj.screeningQuestions) ? dj.screeningQuestions : [],
      source: 'upwork-job.html'
    });
  }
}
console.log(JSON.stringify(out));
"""
    try:
        proc = subprocess.run(
            [node_bin, "-e", js_script, str(REPO_ROOT)],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return []
        parsed = json.loads(proc.stdout.strip())
        if not isinstance(parsed, list):
            return []
        feed_jobs = [j for j in parsed if j.get("source") == "example.html"][:max_feed_jobs]
        detail_jobs = [j for j in parsed if j.get("source") == "upwork-job.html"]
        return feed_jobs + detail_jobs
    except Exception:
        return []


def current_rss_mb() -> float:
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    # macOS reports ru_maxrss in bytes; Linux reports kilobytes.
    if sys.platform == "darwin":
        return rss / (1024 * 1024)
    return rss / 1024


def run_for_reranker(
    reranker_model: str,
    experiences: list[str],
    negatives: list[str],
    real_jobs: list[dict],
) -> None:
    print(f"\n{'=' * 96}")
    print(f"Bi-Encoder: {DEFAULT_BI_ENCODER_MODEL} | Reranker: {reranker_model} | Threads: {THREADS}")
    print(f"Cache: {CACHE_DIR}")
    print("=" * 96)

    load_start = time.perf_counter()
    scorer = SemanticScorer(
        bi_encoder_model=DEFAULT_BI_ENCODER_MODEL,
        reranker_model=reranker_model,
        cache_dir=CACHE_DIR,
        threads=THREADS,
    )
    scorer.load_models()
    load_sec = time.perf_counter() - load_start
    print(f"Models loaded in {load_sec:.2f}s | Peak RSS: {current_rss_mb():.1f} MB")

    profile = ProfileInput(
        experiences=experiences,
        negatives=negatives,
        threshold=0.70,
        negativePenaltyWeight=0.50,
        negativeTrigger=0.55,
        stage1Floor=0.35,
        skillBonusWeight=0.05,
        enableReranker=True,
        topK=3,
    )

    # Warm card cache once so per-job latency reflects steady-state runtime.
    warm_start = time.perf_counter()
    scorer.embed_cards(experiences)
    scorer.embed_cards(negatives)
    warm_ms = (time.perf_counter() - warm_start) * 1000.0
    print(f"Card cache warmed ({scorer.cached_card_count} cards) in {warm_ms:.1f} ms")

    syn_jobs = [JobInput(**case["job"]) for case in SYNTHETIC_CASES]
    syn_resp = scorer.score_batch(syn_jobs, profile)

    print("\n--- Synthetic Benchmark ---")
    print(f"{'Status':<6} {'Exp':<5} {'Score':>6} {'S1':>5} {'S2':>5} {'NegP':>5} {'ms':>6}  {'Case'}")
    print("-" * 96)

    pos_scores: list[int] = []
    neg_scores: list[int] = []
    passed = 0
    for case, res in zip(SYNTHETIC_CASES, syn_resp.results):
        expect_match = case["label"] == "MATCH"
        ok = res.matched == expect_match
        if ok:
            passed += 1
        if expect_match:
            pos_scores.append(res.scorePercent)
        else:
            neg_scores.append(res.scorePercent)
        s2_str = f"{res.stage2Score:.2f}" if res.stage2Score is not None else "  -  "
        status = "PASS" if ok else "FAIL"
        print(
            f"{status:<6} {case['label']:<5} {res.scorePercent:>5}% {res.stage1Score:>5.2f} "
            f"{s2_str:>5} {res.negativePenalty:>5.2f} {res.latencyMs:>6.1f}  {case['name']}"
        )
        if res.bestExperience:
            print(f"       -> Card: {res.bestExperience}")
        if res.bestNegative:
            print(f"       -> Avoid: {res.bestNegative} (sim={res.negativeScore:.2f})")

    avg_pos = sum(pos_scores) / max(1, len(pos_scores))
    avg_neg = sum(neg_scores) / max(1, len(neg_scores))
    avg_ms = syn_resp.totalLatencyMs / max(1, len(syn_jobs))
    print(
        f"\nSynthetic Summary: {passed}/{len(SYNTHETIC_CASES)} passed | "
        f"Avg MATCH: {avg_pos:.1f}% | Avg AVOID: {avg_neg:.1f}% | "
        f"Separation: {avg_pos - avg_neg:.1f} pts | Avg latency: {avg_ms:.1f} ms/job | "
        f"Peak RSS: {current_rss_mb():.1f} MB"
    )

    if real_jobs:
        r_inputs = [JobInput(**{k: v for k, v in j.items() if k != "source"}) for j in real_jobs]
        r_resp = scorer.score_batch(r_inputs, profile)
        ranked = sorted(
            zip(real_jobs, r_resp.results),
            key=lambda item: item[1].score,
            reverse=True,
        )
        print(f"\n--- Real Upwork HTML Samples ({len(real_jobs)} jobs, avg {r_resp.totalLatencyMs / len(real_jobs):.1f} ms/job) ---")
        for raw, res in ranked:
            tag = "MATCH" if res.matched else "REG  "
            s2_str = f"{res.stage2Score:.2f}" if res.stage2Score is not None else "-"
            print(
                f"[{tag}] {res.scorePercent:>3}% (s1={res.stage1Score:.2f}, s2={s2_str}, neg={res.negativePenalty:.2f}) "
                f"[{raw.get('source', '')}] {raw['title'][:72]}"
            )
            if res.bestExperience:
                print(f"       -> Card: {res.bestExperience[:100]}")


def main() -> None:
    experiences, negatives = load_cards_from_markdown(CARDS_PATH)
    print(f"Loaded {len(experiences)} experience cards and {len(negatives)} negative cards from {CARDS_PATH.name}")
    real_jobs = load_real_upwork_jobs(max_feed_jobs=8)
    print(f"Loaded {len(real_jobs)} real Upwork job sample(s) from local HTML files")

    only_model = os.getenv("RERANKER_ONLY", "").strip()
    candidates = [only_model] if only_model else RERANKER_CANDIDATES

    for model_name in candidates:
        run_for_reranker(model_name, experiences, negatives, real_jobs)


if __name__ == "__main__":
    main()
