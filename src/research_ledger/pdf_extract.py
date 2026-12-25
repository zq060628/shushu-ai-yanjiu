"""Run the PDF parser in a bounded child process."""

import json
import logging
import os
import subprocess
import sys
import sysconfig
from contextlib import contextmanager, nullcontext
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import BoundedSemaphore

MAX_PDF_BYTES = 64 * 1024 * 1024
_MAX_RESULT = 8 * 1024 * 1024
_MEMORY_BYTES = 512 * 1024 * 1024
_CPU_SECONDS = 20
_WALL_SECONDS = 30
_SLOT = BoundedSemaphore(1)
_INPUT_ERRORS = {"encrypted_pdf", "page_limit_exceeded", "no_extractable_text_ocr_required"}


@contextmanager
def _windows_limits(pid):
    import ctypes
    from ctypes import wintypes

    class BasicLimits(ctypes.Structure):
        _fields_ = [
            ("process_time", ctypes.c_longlong),
            ("job_time", ctypes.c_longlong),
            ("flags", wintypes.DWORD),
            ("min_working_set", ctypes.c_size_t),
            ("max_working_set", ctypes.c_size_t),
            ("active_processes", wintypes.DWORD),
            ("affinity", ctypes.c_size_t),
            ("priority", wintypes.DWORD),
            ("scheduling", wintypes.DWORD),
        ]

    class ExtendedLimits(ctypes.Structure):
        _fields_ = [
            ("basic", BasicLimits),
            ("io", ctypes.c_ulonglong * 6),
            ("process_memory", ctypes.c_size_t),
            ("job_memory", ctypes.c_size_t),
            ("peak_process_memory", ctypes.c_size_t),
            ("peak_job_memory", ctypes.c_size_t),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = (ctypes.c_void_p, wintypes.LPCWSTR)
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = (
        wintypes.HANDLE,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
    )
    kernel.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise OSError("pdf_limits_unavailable")
    try:
        limits = ExtendedLimits()
        # Per-process CPU time, one process, per-process memory, kill when the parent closes the job.
        limits.basic.flags = 0x0002 | 0x0008 | 0x0100 | 0x2000
        limits.basic.process_time = _CPU_SECONDS * 10_000_000
        limits.basic.active_processes = 1
        limits.process_memory = _MEMORY_BYTES
        if not kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            raise OSError("pdf_limits_unavailable")
        process = kernel.OpenProcess(0x0100 | 0x0001, False, pid)
        if not process:
            raise OSError("pdf_limits_unavailable")
        try:
            if not kernel.AssignProcessToJobObject(job, process):
                raise OSError("pdf_limits_unavailable")
        finally:
            kernel.CloseHandle(process)
        yield
    finally:
        kernel.CloseHandle(job)


def _posix_limits():
    import resource

    for resource_type, cap in ((resource.RLIMIT_AS, _MEMORY_BYTES), (resource.RLIMIT_CPU, _CPU_SECONDS)):
        _, hard = resource.getrlimit(resource_type)
        limit = cap if hard == resource.RLIM_INFINITY else min(hard, cap)
        resource.setrlimit(resource_type, (limit, limit))


def _extract(raw, text_limit, parser):
    from pypdf import PdfReader
    from pypdf.errors import PyPdfError

    from research_ledger.document_sections import pdf_sections

    if parser == "pdfium":
        import pypdfium2 as pdfium

        reader = pdfium.PdfDocument(raw)
        page_count = len(reader)
    else:
        reader = PdfReader(BytesIO(raw))
        if reader.is_encrypted:
            raise ValueError("encrypted_pdf")
        page_count = len(reader.pages)
    if page_count > 300:
        raise ValueError("page_limit_exceeded")
    if parser.startswith("table-layout:"):
        page = reader.pages[int(parser.split(":")[1]) - 1]
        return {"layout": page.extract_text(extraction_mode="layout", layout_mode_space_vertically=False)[:text_limit]}
    offset = 0
    parts, segments, page_records = [], [], []
    truncated = False
    for i in range(page_count):
        if offset >= text_limit:
            page_records.append({"page": i + 1, "status": "not_read_text_limit", "saved_characters": 0})
            truncated = True
            continue
        try:
            if parser == "pdfium":
                page = reader[i]
                try:
                    text = page.get_textpage().get_text_bounded().replace("\r\n", "\n")
                finally:
                    page.close()
            else:
                text = reader.pages[i].extract_text() or ""
            status = "text" if len(text.strip()) >= 40 else "sparse_text" if text.strip() else "no_text"
        except (PyPdfError, ValueError, KeyError, TypeError, OverflowError, NotImplementedError):
            text, status = "", "extraction_failed"
        saved = text[: text_limit - offset]
        if len(saved) < len(text):
            status, truncated = "text_truncated", True
        segment = {"start": offset, "end": offset + len(saved), "page": i + 1}
        segments.append(segment)
        page_records.append(
            {
                **segment,
                "status": status,
                "saved_characters": len(saved),
                "extracted_characters": len(text),
            }
        )
        part = saved + ("\n" if offset + len(saved) < text_limit else "")
        parts.append(part)
        offset += len(part)
    text = "".join(parts)
    if not text.strip():
        raise ValueError("no_extractable_text_ocr_required")
    return {
        "text": text,
        "segments": segments,
        "coverage": {
            "format": "pdf",
            "page_count": page_count,
            "pages": page_records,
            "pages_requiring_review": [
                record["page"] for record in page_records if record["status"] != "text"
            ],
        },
        "truncated": truncated,
        "parser": parser,
        "navigation": pdf_sections(reader, text, segments) if parser == "pypdf" else {
            "method": "pdf_bookmarks", "status": "unavailable", "entries": [], "truncated": False
        },
    }


def _worker(source_root, site_packages, text_limit, output, parser):
    logging.disable(logging.CRITICAL)
    try:
        if os.name != "nt":
            _posix_limits()
    except (ImportError, OSError, ValueError):
        Path(output).write_text('{"error":"pdf_limits_unavailable"}', encoding="utf-8")
        return
    # On Windows, the parent attaches the job before sending any input.
    raw = sys.stdin.buffer.read(MAX_PDF_BYTES + 1)
    if len(raw) > MAX_PDF_BYTES:
        raise ValueError("document_size_limit")
    sys.path[:0] = [source_root, site_packages]
    try:
        payload = _extract(raw, int(text_limit), parser)
        encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    except ValueError as error:
        code = str(error) if str(error) in _INPUT_ERRORS else "pdf_parse_failed"
        encoded = json.dumps({"error": code}).encode("utf-8")
    except Exception:
        encoded = b'{"error":"pdf_parse_failed"}'
    if len(encoded) > _MAX_RESULT:
        encoded = b'{"error":"pdf_result_size_limit"}'
    Path(output).write_bytes(encoded)


def extract_pdf(raw, text_limit):
    try:
        return _run_parser(raw, text_limit, "pypdf")
    except ValueError as error:
        if str(error) not in {"pdf_parse_failed", "pdf_parse_timeout", "no_extractable_text_ocr_required"}:
            raise
    # Start fresh under the same process, memory, time, and page limits.
    return _run_parser(raw, text_limit, "pdfium")


def table_layout(raw, page):
    """Recover column gaps for a single page under the usual isolated PDF worker limits."""
    return _run_parser(raw, 50000, f"table-layout:{page}")["layout"]


def _run_parser(raw, text_limit, parser):
    if len(raw) > MAX_PDF_BYTES:
        raise ValueError("document_size_limit")
    if not _SLOT.acquire(blocking=False):
        raise ValueError("pdf_parser_busy")
    try:
        with TemporaryDirectory(prefix="ledger-pdf-") as scratch:
            result_path = Path(scratch) / "result.json"
            module = Path(__file__).resolve()
            # The base executable is the actual interpreter on Windows, even with a venv launcher.
            command = [
                sys._base_executable,
                "-I",
                "-S",
                str(module),
                str(module.parents[1]),
                sysconfig.get_path("purelib"),
                str(text_limit),
                str(result_path),
                parser,
            ]
            environment = {
                key: value
                for key, value in os.environ.items()
                if key.upper() in {"SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL"}
            }
            with subprocess.Popen(
                command,
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=environment,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            ) as child:
                try:
                    with _windows_limits(child.pid) if os.name == "nt" else nullcontext():
                        child.communicate(raw, timeout=_WALL_SECONDS)
                except subprocess.TimeoutExpired as error:
                    raise ValueError("pdf_parse_timeout") from error
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.wait()
                if child.returncode or not result_path.is_file():
                    raise ValueError("pdf_parse_failed")
            if result_path.stat().st_size > _MAX_RESULT:
                raise ValueError("pdf_result_size_limit")
            result = json.loads(result_path.read_text(encoding="utf-8"))
            if "error" in result:
                raise ValueError(result["error"])
            return result
    except OSError as error:
        raise ValueError("pdf_limits_unavailable") from error
    finally:
        _SLOT.release()


if __name__ == "__main__":
    _worker(*sys.argv[1:])
