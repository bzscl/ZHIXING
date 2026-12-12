"""Score recorded Harness traces and triage retrieval and generation failures."""

import argparse
import asyncio
from collections import Counter
import json
import math
import os
from pathlib import Path
from statistics import mean

from dotenv import load_dotenv

from .run import DATASET, ROOT, digest, read_jsonl

METRICS = ("context_recall", "context_precision", "faithfulness")
THRESHOLDS = {name: 0.8 for name in METRICS}


def latest(trace, name):
    return next((step["output"] for step in reversed(trace) if step["name"] == name), {})


async def score_sample(sample, run, metrics, previous=None):
    trace = run["trace"]
    intent = latest(trace, "Intent")
    rewrite = latest(trace, "Rewrite")
    retrieval = latest(trace, "Retrieval")
    verify = latest(trace, "Verify")
    evidence = retrieval.get("evidence", [])
    gold_sources = {item["source"] for item in sample["source_evidence"]}
    matched_sources = gold_sources.intersection(item["source"] for item in evidence)
    status = run["run_status"]
    accepted = status == "ok" and intent.get("kind") == "policy" and verify.get("passed") is True
    scores = dict(previous["scores"]) if previous else dict.fromkeys(METRICS)
    reasons = dict(previous["score_reasons"]) if previous else {}
    pending = previous["score_errors"].keys() if previous else metrics.keys()
    errors = {}
    categories = []
    if status != "ok":
        categories.append("execution_error")
    else:
        inputs = {
            "user_input": sample["user_input"],
            "retrieved_contexts": [item["text"] for item in evidence],
        }
        for name in pending:
            metric = metrics[name]
            if name == "faithfulness" and (not accepted or not evidence):
                continue
            if not evidence:
                scores[name] = 0.0
                reasons[name] = "无检索证据，对可回答样本按 0 计。"
                continue
            extra = (
                {"response": run["response"]} if name == "faithfulness"
                else {"reference": sample["reference"]}
            )
            try:
                result = await metric.ascore(**inputs, **extra)
                score = float(result.value)
                if not math.isfinite(score) or not 0 <= score <= 1:
                    raise ValueError("Invalid score returned by RAGAS")
                scores[name] = score
                if result.reason:
                    reasons[name] = result.reason
            except Exception as exc:
                # SDK exceptions may contain request bodies or headers.
                errors[name] = type(exc).__name__

        if intent.get("kind") != "policy" or intent.get("department") not in (sample["department"], "all"):
            categories.append("intent")
        if not evidence or scores["context_recall"] is not None and scores["context_recall"] < THRESHOLDS["context_recall"]:
            categories.append("retrieval_miss")
        if scores["context_precision"] is not None and scores["context_precision"] < THRESHOLDS["context_precision"]:
            categories.append("retrieval_noise")
        if (
            scores["faithfulness"] is not None and scores["faithfulness"] < THRESHOLDS["faithfulness"]
            or not accepted and (run.get("diagnosis") or {}).get("category") == "generation"
            and scores["context_recall"] is not None and scores["context_recall"] >= THRESHOLDS["context_recall"]
        ):
            categories.append("generation")
        if verify.get("passed") is False:
            categories.append("verify_failed")
        if errors:
            categories.append("evaluation_error")
    draft = latest(trace, "Answer")
    return {
        "id": sample["id"],
        "department": sample["department"],
        "question_type": sample["question_type"],
        "question": sample["user_input"],
        "reference": sample["reference"],
        "run_status": status,
        "execution_error": run.get("error"),
        "policy_answer_accepted": accepted,
        "model": run["model"],
        "skill": run["skill"],
        "index_revision": retrieval.get("indexRevision"),
        "intent": intent,
        "query": rewrite.get("query"),
        "retrieved_evidence": [
            {k: item.get(k) for k in ("id", "source", "pageStart", "pageEnd", "score")}
            for item in evidence
        ],
        "gold_sources_found": sorted(matched_sources),
        "gold_sources_missing": sorted(gold_sources - matched_sources),
        "response": run.get("response"),
        "last_draft": draft.get("text"),
        "verify": verify,
        "harness_diagnosis": run.get("diagnosis"),
        "retries": max((step["attempt"] for step in trace), default=1) - 1,
        "scores": scores,
        "score_reasons": reasons,
        "score_errors": errors,
        "bad_case_categories": categories,
    }


def summarize(rows, dataset_count, judge, dataset_path, trace_path):
    metrics = {}
    for name in METRICS:
        values = [row["scores"][name] for row in rows if row["scores"][name] is not None]
        metrics[name] = {
            "mean": round(mean(values), 4) if values else None,
            "scored": len(values),
            "not_scored": len(rows) - len(values),
            "judge_errors": sum(name in row["score_errors"] for row in rows),
        }
    return {
        "dataset_size": dataset_count,
        "replayed": len(rows),
        "dataset_sha256": digest(dataset_path),
        "trace_sha256": digest(trace_path),
        "judge": judge,
        "model": sorted({row["model"] for row in rows}),
        "skill": sorted({row["skill"] for row in rows}),
        "index_revisions": sorted({row["index_revision"] for row in rows if row["index_revision"]}),
        "samples_by_department": dict(Counter(row["department"] for row in rows)),
        "execution_errors": sum(row["run_status"] != "ok" for row in rows),
        "accepted_policy_answers": sum(row["policy_answer_accepted"] for row in rows),
        "bad_cases": sum(bool(row["bad_case_categories"]) for row in rows),
        "bad_case_categories": dict(Counter(kind for row in rows for kind in row["bad_case_categories"])),
        "triage_thresholds": THRESHOLDS,
        "metrics": metrics,
    }


async def evaluate(args, samples, runs):
    os.environ.setdefault("RAGAS_DO_NOT_TRACK", "true")
    from instructor import Mode
    from openai import AsyncOpenAI
    from ragas.llms import llm_factory
    from ragas.metrics.collections import ContextPrecision, ContextRecall, Faithfulness

    load_dotenv(ROOT / ".env")
    default_endpoint = "https://api.deepseek.com"
    endpoint = os.getenv("RAGAS_JUDGE_BASE_URL", default_endpoint).rstrip("/")
    model = os.getenv("RAGAS_JUDGE_MODEL") or os.getenv("PI_MODEL") or "deepseek-flash"
    api_key = os.getenv("RAGAS_JUDGE_API_KEY")
    if endpoint in (default_endpoint, f"{default_endpoint}/v1"):
        api_key = api_key or os.getenv("DEEPSEEK_API_KEY")
    if not api_key:
        raise SystemExit("请配置评测模型凭据。自定义地址需要单独提供 RAGAS_JUDGE_API_KEY。")
    output = args.trace.parent
    previous = {}
    if args.retry_errors:
        summary = json.loads((output / "summary.json").read_text(encoding="utf-8"))
        if (
            summary["dataset_sha256"] != digest(args.dataset)
            or summary["trace_sha256"] != digest(args.trace)
            or summary["judge"] != model
        ):
            raise SystemExit("评审模型、评测集和 Trace 须与该次报告一致。")
        previous = {row["id"]: row for row in read_jsonl(output / "scores.jsonl")}

    client = AsyncOpenAI(api_key=api_key.strip(), base_url=endpoint, timeout=50, max_retries=2)
    options = {"extra_body": {"thinking": {"type": "disabled"}}} if endpoint in (
        default_endpoint, f"{default_endpoint}/v1"
    ) else {}
    semaphore = asyncio.Semaphore(args.jobs)
    try:
        llm = llm_factory(model, client=client, mode=Mode.JSON, temperature=0.01, max_tokens=4096, **options)
        metrics = dict(zip(METRICS, (ContextRecall(llm), ContextPrecision(llm), Faithfulness(llm))))

        async def score(run):
            async with semaphore:
                prior = previous.get(run["id"])
                if prior and not prior["score_errors"]:
                    return prior
                row = await score_sample(samples[run["id"]], run, metrics, prior)
                print(row["id"], json.dumps(row["scores"]), row["score_errors"], flush=True)
                return row

        rows = await asyncio.gather(*(score(run) for run in runs))
    finally:
        await client.close()

    for file_name, chosen in (("scores.jsonl", rows), ("bad-cases.jsonl", [r for r in rows if r["bad_case_categories"]])):
        (output / file_name).write_text(
            "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in chosen), encoding="utf-8"
        )
    summary = summarize(rows, len(samples), model, args.dataset, args.trace)
    (output / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trace", type=Path)
    parser.add_argument("--dataset", type=Path, default=DATASET)
    parser.add_argument("--jobs", type=int, default=3)
    parser.add_argument("--retry-errors", action="store_true", help="Retry failed metrics from the saved report")
    args = parser.parse_args()
    samples = {sample["id"]: sample for sample in read_jsonl(args.dataset)}
    runs = sorted(read_jsonl(args.trace), key=lambda row: row["id"])
    run_ids = {run["id"] for run in runs}
    if not 1 <= args.jobs <= 8:
        parser.error("--jobs 必须在 1 至 8 之间。")
    if not runs or len(run_ids) != len(runs) or not run_ids <= samples.keys():
        parser.error("回放记录为空、含重复 ID 或存在无法匹配的样本。")
    asyncio.run(evaluate(args, samples, runs))


if __name__ == "__main__":
    main()
