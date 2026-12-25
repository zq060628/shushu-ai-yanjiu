"""Install the optional offline BGE weights with python -m research_ledger.semantic_models."""

import hashlib
from pathlib import Path

import httpx

VERSION = "bge-int8-v1"
# Local file, Hugging Face repository, revision, upstream file, bytes and SHA-256.
FILES = (
    ("bge-m3/model.onnx", "Xenova/bge-m3",
     "4de13258303883538bd53b696b452bf8099f0858", "onnx/model_quantized.onnx",
     569694530, "0826f8c1ab9edf1801db86c61919d4d108e8bfc0b809ec823ad366882ff0b77d"),
    ("bge-reranker-v2-m3/onnx/model_int8.onnx", "onnx-community/bge-reranker-v2-m3-ONNX",
     "6f5ff65298512715a1e669753bc754d2bc8f367b", "onnx/model_quantized.onnx",
     570727094, "912fc1215c2dbff6499700534bd8d31253af01573861abbfc43afd1fab6cce5d"),
    ("bge-m3/tokenizer.json", "BAAI/bge-m3",
     "5617a9f61b028005a4858fdac845db406aefb181", "tokenizer.json",
     17098108, "21106b6d7dab2952c1d496fb21d5dc9db75c28ed361a05f5020bbba27810dd08"),
    ("bge-reranker-v2-m3/tokenizer.json", "BAAI/bge-reranker-v2-m3",
     "953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e", "tokenizer.json",
     17098273, "69564b696052886ed0ac63fa393e928384e0f8caada38c1f4864a9bfbf379c15"),
    ("bge-m3/config.json", "BAAI/bge-m3",
     "5617a9f61b028005a4858fdac845db406aefb181", "config.json",
     687, "26159e7ad065073448460117eb24b7a4572f6f4e78eadff65dc0a11c052449fa"),
    ("bge-m3/special_tokens_map.json", "BAAI/bge-m3",
     "5617a9f61b028005a4858fdac845db406aefb181", "special_tokens_map.json",
     964, "8c785abebea9ae3257b61681b4e6fd8365ceafde980c21970d001e834cf10835"),
    ("bge-m3/tokenizer_config.json", "BAAI/bge-m3",
     "5617a9f61b028005a4858fdac845db406aefb181", "tokenizer_config.json",
     444, "a62b2b6784f990259fddef5f16388693a8043be4f69179e6a5257eeb3f9abac4"),
    ("bge-reranker-v2-m3/config.json", "BAAI/bge-reranker-v2-m3",
     "953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e", "config.json",
     795, "13dcd6c31d9fec9d1d8e158702072f62d7fa7d312a64b9fe057bec9a08cfe41a"),
    ("bge-reranker-v2-m3/special_tokens_map.json", "BAAI/bge-reranker-v2-m3",
     "953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e", "special_tokens_map.json",
     964, "8c785abebea9ae3257b61681b4e6fd8365ceafde980c21970d001e834cf10835"),
    ("bge-reranker-v2-m3/tokenizer_config.json", "BAAI/bge-reranker-v2-m3",
     "953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e", "tokenizer_config.json",
     1173, "7e4c1cc848840aeccdd763458c18dd525eb0f795c992e00ebe9c28554e7db2d4"),
)


def directory(settings):
    return Path(settings.model_config_dir).parent / "semantic-models" / VERSION


def installed(root):
    return all((root / name).is_file() and (root / name).stat().st_size == size
               for name, _, _, _, size, _ in FILES)


def verify(path, size, checksum):
    with path.open("rb") as handle:
        if path.stat().st_size != size or hashlib.file_digest(handle, "sha256").hexdigest() != checksum:
            raise ValueError(f"Model checksum mismatch: {path.name}")


def install(root):
    for name, repo, revision, source, size, checksum in FILES:
        path = root / name
        if not path.exists():
            path.parent.mkdir(exist_ok=True, parents=True)
            partial = path.with_suffix(path.suffix + ".part")
            url = f"https://huggingface.co/{repo}/resolve/{revision}/{source}?download=true"
            with httpx.stream("GET", url, follow_redirects=True, timeout=60) as response:
                response.raise_for_status()
                with partial.open("wb") as handle:
                    for chunk in response.iter_bytes(256 * 1024):
                        handle.write(chunk)
            verify(partial, size, checksum)
            partial.replace(path)
        else:
            verify(path, size, checksum)
        print("SHA256 OK", name, size)


if __name__ == "__main__":
    from .config import Settings

    install(directory(Settings()))
