"""Professional, intentionally simple PDF renderer for the prototype."""

from __future__ import annotations

from pathlib import Path

from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import cm
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer


class ResumePdfGenerator:
    def generate(self, content: str, destination: Path) -> Path:
        destination.parent.mkdir(parents=True, exist_ok=True)
        styles = getSampleStyleSheet()
        name_style = ParagraphStyle(
            "ResumeName", parent=styles["Title"], fontSize=18, leading=22,
            textColor=colors.HexColor("#17365D"), alignment=TA_LEFT,
        )
        section_style = ParagraphStyle(
            "ResumeSection", parent=styles["Heading2"], fontSize=11, leading=14,
            spaceBefore=9, spaceAfter=4, textColor=colors.HexColor("#17365D"),
        )
        body_style = ParagraphStyle(
            "ResumeBody", parent=styles["BodyText"], fontSize=9.5, leading=13,
        )
        story = []
        first_line = True
        for raw_line in content.splitlines():
            line = raw_line.strip()
            if not line:
                story.append(Spacer(1, 3))
            elif first_line:
                story.append(Paragraph(_escape(line), name_style))
                first_line = False
            elif line.isupper() and len(line) < 40:
                story.append(Paragraph(_escape(line), section_style))
            else:
                story.append(Paragraph(_escape(line), body_style))
        document = SimpleDocTemplate(
            str(destination), pagesize=A4, rightMargin=1.7 * cm, leftMargin=1.7 * cm,
            topMargin=1.5 * cm, bottomMargin=1.5 * cm,
            title="Improved Resume",
        )
        document.build(story)
        return destination.resolve()


def _escape(value: str) -> str:
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
