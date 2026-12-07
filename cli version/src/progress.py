"""Small terminal progress display for the ten-stage workflow."""

from __future__ import annotations

from threading import Event, Thread


class WorkflowProgress:
    total_steps = 10

    def __init__(self) -> None:
        self._stop_event: Event | None = None
        self._animation: Thread | None = None

    def start(self, step: int, label: str, animate: bool = True) -> None:
        self._stop_animation()
        if not animate:
            self._print(0, f"[{step}/{self.total_steps}] {label}...")
            return
        self._print(0, f"[{step}/{self.total_steps}] {label}...", end="\r")
        self._stop_event = Event()
        self._animation = Thread(
            target=self._animate, args=(step, label, self._stop_event), daemon=True
        )
        self._animation.start()

    def finish(self, step: int, label: str) -> None:
        self._stop_animation()
        self._print(100, f"[{step}/{self.total_steps}] {label} complete.")

    def failed(self, step: int, label: str, error: Exception) -> None:
        """Leave a useful terminal state instead of appearing to freeze on a stage."""
        message = " ".join(str(error).split())
        if len(message) > 150:
            message = message[:147] + "..."
        self._stop_animation()
        self._print(0, f"[{step}/{self.total_steps}] {label} failed: {message}")

    def complete(self) -> None:
        self._stop_animation()
        print("Workflow progress complete.", flush=True)

    def _animate(self, step: int, label: str, stop_event: Event) -> None:
        """Show activity for operations whose exact completion percentage is unknown."""
        percent = 0
        while not stop_event.wait(0.25):
            percent = min(percent + 5, 95)
            self._print(percent, f"[{step}/{self.total_steps}] {label}...", end="\r")

    def _stop_animation(self) -> None:
        if self._stop_event is not None:
            self._stop_event.set()
        if self._animation is not None:
            self._animation.join()
        self._stop_event = None
        self._animation = None

    def _print(self, percent: int, label: str, end: str = "\n") -> None:
        filled = round(percent / 100 * 20)
        bar = "#" * filled + "-" * (20 - filled)
        print(f"{label:<62} [{bar}] {percent:>3}%", end=end, flush=True)
