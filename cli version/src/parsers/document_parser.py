"""Extract plain text from supported resume and job-description documents."""

from __future__ import annotations

from pathlib import Path

from src.models import ParsedDocument


class DocumentParser:
    _SUPPORTED_SUFFIXES = {".txt", ".md", ".pdf", ".docx"}

    def parse(self, path: Path) -> ParsedDocument:
        if not path.is_file():
            raise FileNotFoundError(f"Document does not exist: {path}")
        suffix = path.suffix.lower()
        if suffix not in self._SUPPORTED_SUFFIXES:
            supported = ", ".join(sorted(self._SUPPORTED_SUFFIXES))
            raise ValueError(f"Unsupported document type '{suffix}'. Supported: {supported}")

        extractors = {
            ".txt": self._extract_text_file,
            ".md": self._extract_text_file,
            ".pdf": self._extract_pdf,
            ".docx": self._extract_docx,
        }
        text = extractors[suffix](path).strip()
        if not text:
            raise ValueError(f"No readable text was found in: {path}")
        return ParsedDocument(
            source_path=str(path), file_type=suffix.removeprefix("."), text=text,
            character_count=len(text),
        )

    @staticmethod
    def _extract_text_file(path: Path) -> str:
        return path.read_text(encoding="utf-8", errors="replace")

    @staticmethod
    def _extract_pdf(path: Path) -> str:
        try:
            from pypdf import PdfReader
        except ImportError as error:
            raise RuntimeError("PDF support is missing. Run: python -m pip install -r requirements.txt") from error

        return "\n".join(page.extract_text() or "" for page in PdfReader(path).pages)

    @staticmethod
    def _extract_docx(path: Path) -> str:
        try:
            from docx import Document
        except ImportError as error:
            raise RuntimeError("DOCX support is missing. Run: python -m pip install -r requirements.txt") from error

        return "\n".join(paragraph.text for paragraph in Document(path).paragraphs)
