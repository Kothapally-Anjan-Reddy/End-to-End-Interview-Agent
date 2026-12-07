"""Build the final report using already collected research sources."""

from __future__ import annotations

from collections import Counter, defaultdict
from typing import Any

from src.offline.resources import RESOURCES
from src.providers.base import LLMProvider


class ReportAgent:
    def __init__(self, provider: LLMProvider, offline_mode: bool) -> None:
        self._provider = provider
        self._offline_mode = offline_mode

    def create_report(
        self, evaluations: list[dict], research_results: list[dict[str, Any]] | None = None,
        state: Any | None = None,
    ) -> dict:
        if not evaluations:
            raise ValueError("Cannot create a final report with no answer evaluations.")
        topic_scores: dict[str, list[int]] = defaultdict(list)
        missing_concepts: Counter[str] = Counter()
        for evaluation in evaluations:
            topic_scores[evaluation["topic"]].append(evaluation["score"])
            missing_concepts.update(evaluation["missing_concepts"])
        averages = {topic: round(sum(scores) / len(scores), 1) for topic, scores in topic_scores.items()}
        ordered = sorted(averages, key=averages.get)
        computed_weak = [topic for topic in ordered if averages[topic] < 6]
        computed_strong = [topic for topic in reversed(ordered) if averages[topic] >= 7]
        batch = getattr(state, "batch_evaluation", {}) if state is not None else {}
        weak = batch.get("weak_topics") or computed_weak
        strong = batch.get("strong_topics") or computed_strong
        priorities = batch.get("preparation_topics") or weak or ordered[:3]
        research = research_results or []
        sources = _research_sources(research)
        research_status = research[0].get("mode", "not_available") if research else "not_available"
        question_metadata = {
            question.text: {"source": question.source, "source_url": question.source_url, "grounding": question.grounding}
            for question in getattr(state, "selected_questions", [])
        }
        report = {
            "overall_score": round(float(batch.get("overall_score", sum(item["score"] for item in evaluations) / len(evaluations))) * 10),
            "scoring_note": "Score is an interview-preparation signal, not a hiring decision.",
            "question_wise_scores": [{
                "question": item["question"], "topic": item["topic"], "score": item["score"],
                "feedback": item.get("feedback", ""),
                "strengths": item.get("strengths", []),
                "missing_concepts": item.get("missing_concepts", []),
                "topics_to_prepare": item.get("topics_to_prepare", []),
                "source": question_metadata.get(item["question"], {}).get("source", "not recorded"),
                "source_url": question_metadata.get(item["question"], {}).get("source_url"),
                "grounding": question_metadata.get(item["question"], {}).get("grounding", []),
            } for item in evaluations],
            "topic_averages_out_of_10": averages, "strongest_topics": strong, "weakest_topics": weak,
            "recurring_missing_concepts": [concept for concept, _ in missing_concepts.most_common(10)],
            "preparation_priorities": priorities,
            "recommended_resources": self._resources(priorities, sources),
            "research_availability": research_status,
            "research_sources": sources,
            "interview_summary": batch.get("summary", "All answers were evaluated after the interview completed."),
        }
        if research_status in {"online_unavailable", "online_partially_available"}:
            report["research_note"] = (
                "Online research was temporarily unavailable; fallback questions were generated "
                "from supplied candidate and job context."
            )
            if research_status == "online_partially_available":
                report["research_note"] += " Sources collected before the quota failure are retained below."
        if state is not None:
            report["candidate_context"] = {
                "candidate": (state.resume_profile.name if state.resume_profile and state.resume_profile.name else "Candidate"),
                "company": state.company,
                "role": state.role,
            }
            report["match_score"] = (state.resume_analysis or {}).get("scores", {}).get("overall_score")
            report["resume_improvement_suggestions"] = (state.resume_analysis or {}).get("recommendations", [])
        return report

    def _resources(self, topics: list[str], sources: list[dict[str, str]]) -> list[dict[str, str]]:
        if self._offline_mode:
            return [self._offline_resource(topic) for topic in topics]
        resources = []
        for topic in topics:
            source = _source_for_topic(topic, sources)
            if source:
                resources.append({
                    "topic": topic, "title": source["title"], "url": source["url"],
                    "reason": "Reused from the interview research collected for this run.",
                })
            else:
                resources.append({
                    "topic": topic, "title": "No verified resource in collected research", "url": "",
                    "reason": "No additional web search was performed for this report.",
                })
        return resources

    @staticmethod
    def _offline_resource(topic: str) -> dict[str, str]:
        title, url = RESOURCES.get(topic.lower(), ("MDN Learn Web Development", "https://developer.mozilla.org/en-US/docs/Learn"))
        return {"topic": topic, "title": title, "url": url, "reason": "Offline reference resource"}

    @staticmethod
    def as_markdown(report: dict) -> str:
        lines = ["# Mock Interview Report", ""]
        if report.get("candidate_context"):
            context = report["candidate_context"]
            lines.extend([f"Candidate: **{context['candidate']}**", f"Company: **{context['company']}**", f"Role: **{context['role']}**", ""])
        lines.extend([f"Overall score: **{report['overall_score']}/100**", "", report["scoring_note"], "", "## Topic scores"])
        if report.get("match_score") is not None:
            lines.insert(5, f"Resume/JD match score: **{report['match_score']}/100**")
        lines.extend(f"- {topic}: {score}/10" for topic, score in report["topic_averages_out_of_10"].items())
        lines.extend(["", "## Question-by-question results"])
        for item in report["question_wise_scores"]:
            line = f"- {item['topic']}: {item['score']}/10 — {item['question']}"
            if item["missing_concepts"]:
                line += f" (review: {', '.join(item['missing_concepts'])})"
            lines.append(line)
            if item["feedback"]:
                lines.append(f"  Feedback: {item['feedback']}")
            if item["source"] != "not recorded":
                lines.append(f"  Grounding: {item['source']}")
        lines.extend(["", "## Strong and weak areas"])
        lines.append("- Strong: " + (", ".join(report["strongest_topics"]) or "None identified"))
        lines.append("- Needs preparation: " + (", ".join(report["weakest_topics"]) or "None identified"))
        if report.get("interview_summary"):
            lines.extend(["", "## Interview summary", report["interview_summary"]])
        lines.extend(["", "## Preparation priorities"])
        lines.extend(f"- {topic}" for topic in report["preparation_priorities"])
        lines.extend(["", "## Recommended resources"])
        for item in report["recommended_resources"]:
            lines.append(f"- [{item['title']}]({item['url']}) — {item['topic']}" if item["url"] else f"- {item['title']} — {item['topic']}")
        lines.extend(["", "## Research availability", f"- {report.get('research_availability', 'not_available')}"])
        if report.get("research_note"):
            lines.append(f"- {report['research_note']}")
        if report.get("research_sources"):
            lines.extend(["", "## Research sources"])
            lines.extend(f"- [{source['title']}]({source['url']})" for source in report["research_sources"])
        if report.get("resume_improvement_suggestions"):
            lines.extend(["", "## Resume improvement suggestions"])
            lines.extend(f"- {item.get('recommendation', '')}" for item in report["resume_improvement_suggestions"])
        return "\n".join(lines) + "\n"


def _research_sources(research_results: list[dict[str, Any]]) -> list[dict[str, Any]]:
    sources: dict[str, dict[str, Any]] = {}
    for research in research_results:
        for source in research.get("sources", []):
            if not isinstance(source, dict):
                continue
            url = source.get("url")
            if isinstance(url, str) and url:
                item = sources.setdefault(url, {"url": url, "title": str(source.get("title") or url), "topics": []})
                if isinstance(source.get("topics"), list):
                    item["topics"] = list(dict.fromkeys(item["topics"] + [
                        str(topic) for topic in source["topics"] if isinstance(topic, str) and topic
                    ]))
    return list(sources.values())


def _source_for_topic(topic: str, sources: list[dict[str, Any]]) -> dict[str, Any] | None:
    words = [word.lower() for word in topic.split() if len(word) > 2]
    for source in sources:
        haystack = f"{source['title']} {source['url']} {' '.join(source.get('topics', []))}".lower()
        if any(word in haystack for word in words):
            return source
    return None
