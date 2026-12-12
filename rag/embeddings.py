import os
from pathlib import Path

import requests
from fastembed import TextEmbedding
from fastembed.common.model_description import ModelSource, PoolingType

DIMENSION = 384
MODEL = "intfloat/multilingual-e5-small"
LOCAL_MODEL = "pi-harness/multilingual-e5-small-q8"


class Embedder:
    def __init__(self, data: Path) -> None:
        self.endpoint = os.getenv("RAG_EMBEDDING_BASE_URL", "").rstrip("/")
        self.version = f"{MODEL}:tei:{self.endpoint}" if self.endpoint else f"{MODEL}:onnx-q8"
        self.model = None
        if not self.endpoint:
            os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
            TextEmbedding.add_custom_model(
                model=LOCAL_MODEL,
                pooling=PoolingType.MEAN,
                normalization=True,
                sources=ModelSource(hf="Xenova/multilingual-e5-small"),
                dim=DIMENSION,
                model_file="onnx/model_quantized.onnx",
            )
            local_model = Path(os.getenv("RAG_E5_MODEL_DIR") or data / "models" / "e5-q8")
            options = {}
            if (local_model / "onnx" / "model_quantized.onnx").is_file():
                options["specific_model_path"] = str(local_model)
            self.model = TextEmbedding(LOCAL_MODEL, cache_dir=str(data / "models"), threads=2, **options)

    def encode(self, texts: list[str], prefix: str) -> list[list[float]]:
        inputs = [f"{prefix}: {text}" for text in texts]
        if self.endpoint:
            response = requests.post(
                f"{self.endpoint}/embed", json={"inputs": inputs, "truncate": True}, timeout=30
            )
            response.raise_for_status()
            vectors = response.json()
        else:
            vectors = [vector.tolist() for vector in self.model.embed(inputs, batch_size=16)]
        if len(vectors) != len(inputs) or any(len(vector) != DIMENSION for vector in vectors):
            raise ValueError(f"E5 向量维度应为 {DIMENSION}。")
        return vectors
