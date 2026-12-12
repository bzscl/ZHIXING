"""Replay the RAG Harness and score the resulting answers with RAGAS."""

import argparse
from datetime import datetime
from hashlib import sha256
import json
import os
import re
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
DATASET = ROOT / "evals" / "datasets" / "scau-policy-100.jsonl"
MANIFEST = ROOT / "rag" / "corpus" / "scau" / "sources.json"
INDEX = ROOT / "rag" / ".local" / "scau-eval"
RAG_PYTHON = ROOT / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def read_jsonl(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    subset = parser.add_mutually_exclusive_group()
    subset.add_argument("--limit", type=int)
    subset.add_argument("--id", action="append", help="Sample ID, repeat for multiple samples")
    variant = parser.add_mutually_exclusive_group()
    variant.add_argument("--skill", default="v2")
    variant.add_argument("--skill-file", type=Path)
    parser.add_argument("--dataset", type=Path, default=DATASET)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--jobs", type=int, default=3)
    parser.add_argument("--reindex", action="store_true")
    parser.add_argument("--replay-only", action="store_true")
    args = parser.parse_args()
    skill_file = args.skill_file and args.skill_file.resolve()
    if skill_file:
        args.skill = json.loads(skill_file.read_text(encoding="utf-8"))["version"]
    if not re.fullmatch(r"(v[1-9]\d*|e-[0-9a-f]{16})" if skill_file else r"v[1-9]\d*", args.skill):
        parser.error("--skill 必须使用 v1、v2 等格式。")
    if not 1 <= args.jobs <= 8:
        parser.error("--jobs 必须在 1 至 8 之间。")

    dataset = args.dataset.resolve()
    samples = read_jsonl(dataset)
    by_id = {sample["id"]: sample for sample in samples}
    if args.id:
        if len(set(args.id)) != len(args.id) or any(value not in by_id for value in args.id):
            parser.error("--id 包含重复或未知样本。")
        samples = [by_id[value] for value in args.id]
    if args.limit is not None:
        if args.limit < 1 or args.limit > len(samples):
            parser.error("--limit 超出样本范围。")
        samples = samples[:args.limit]

    marker = INDEX / "corpus-version.json"
    versions = {
        "manifest_sha256": digest(MANIFEST),
        "index_builder_sha256": digest(ROOT / "evals" / "prepare.py"),
        "parser_sha256": digest(ROOT / "rag" / "parser.py"),
        "chunker_sha256": digest(ROOT / "rag" / "chunker.py"),
        "embedder_sha256": digest(ROOT / "rag" / "embeddings.py"),
    }
    env = {
        **os.environ,
        "PYTHONUTF8": "1",
        "RAG_PYTHON": str(RAG_PYTHON),
        "RAG_DATA_DIR": str(INDEX),
        "RAG_DATABASE_URL": f"sqlite:///{(INDEX / 'metadata.db').as_posix()}",
        "RAG_MILVUS_URI": str(INDEX / "vectors.db"),
        "RAG_MILVUS_COLLECTION": "pi_harness_e5_chunks_v1",
        "RAG_MILVUS_TOKEN": "",
        "RAG_EMBEDDING_BASE_URL": "",
        "RAG_E5_MODEL_DIR": str(ROOT / "rag" / ".local" / "models" / "e5-q8"),
    }
    valid_index = (
        marker.is_file() and json.loads(marker.read_text(encoding="utf-8")) == versions
        and (INDEX / "metadata.db").is_file() and (INDEX / "vectors.db").exists()
    )
    if args.reindex or not valid_index:
        subprocess.run([str(RAG_PYTHON), "-m", "evals.prepare"], cwd=ROOT, env=env, check=True)
        marker.write_text(json.dumps(versions, indent=2), encoding="utf-8")

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    directory = args.output.resolve() if args.output else ROOT / ".local" / "evals" / f"{stamp}-{args.skill}-{uuid4().hex[:8]}"
    directory.mkdir(parents=True)
    # The replay input contains only user questions. References are read by the evaluator.
    input_path = directory / "questions.json"
    input_path.write_text(json.dumps([
        {"id": sample["id"], "user_input": sample["user_input"]} for sample in samples
    ], ensure_ascii=False, indent=2), encoding="utf-8")
    trace_path = directory / "trace.jsonl"
    workflow_version = subprocess.check_output([
        "node", "--input-type=module", "-e",
        "import { workflowVersion } from './src/config/workflow-version.ts'; console.log(workflowVersion)",
    ], cwd=ROOT, text=True).strip()
    (directory / "configuration.json").write_text(json.dumps({
        "dataset_sha256": digest(dataset),
        "corpus": versions,
        "skill_sha256": digest(skill_file or ROOT / "skills" / "campus-policy" / f"{args.skill}.json"),
        "harness_sha256": workflow_version,
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    print(directory, flush=True)
    subprocess.run([
        "node", "--env-file-if-exists=.env", str(ROOT / "evals" / "replay.ts"),
        str(input_path), str(trace_path), args.skill, str(args.jobs),
        *([str(skill_file)] if skill_file else []),
    ], cwd=ROOT, env=env, check=True)
    if not args.replay_only:
        subprocess.run([
            sys.executable, "-m", "evals.evaluate", str(trace_path),
            "--dataset", str(dataset), "--jobs", str(args.jobs),
        ], cwd=ROOT, env=env, check=True)


if __name__ == "__main__":
    run()
