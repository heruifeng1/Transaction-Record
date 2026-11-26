from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from typing import Callable, Iterable

from providers import ProviderError, ProviderManager


@dataclass(slots=True)
class _Worker:
    symbol: str
    stop: threading.Event
    thread: threading.Thread


class BackgroundMarketListener:
    """Server-side market listener independent from any browser session.

    The supervisor reconciles a dynamic set of canonical symbols and keeps one
    provider kline stream per symbol. Every incoming bar is forwarded to the
    supplied callback. Streams reconnect with exponential backoff and are
    stopped as soon as the symbol is no longer required.
    """

    def __init__(
        self,
        provider_manager: ProviderManager,
        desired_symbols: Callable[[], Iterable[str]],
        on_bar: Callable[[str, dict], None],
        *,
        enabled: Callable[[], bool] | None = None,
        resolution: str = "1",
        reconcile_interval: float = 1.0,
        reconnect_max_seconds: float = 30.0,
        logger: logging.Logger | None = None,
    ) -> None:
        self.provider_manager = provider_manager
        self.desired_symbols = desired_symbols
        self.on_bar = on_bar
        self.enabled = enabled or (lambda: True)
        self.resolution = str(resolution or "1")
        self.reconcile_interval = max(0.2, float(reconcile_interval))
        self.reconnect_max_seconds = max(1.0, float(reconnect_max_seconds))
        self.log = logger or logging.getLogger("market-watch")

        self._lock = threading.RLock()
        self._workers: dict[str, _Worker] = {}
        self._states: dict[str, dict] = {}
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._supervisor: threading.Thread | None = None

    def start(self) -> None:
        with self._lock:
            if self._supervisor and self._supervisor.is_alive():
                return
            self._stop.clear()
            self._wake.clear()
            self._supervisor = threading.Thread(
                target=self._run_supervisor,
                name="tv-market-watch-supervisor",
                daemon=True,
            )
            self._supervisor.start()
        self.log.info("独立行情监听已启动")

    def stop(self, timeout: float = 8.0) -> None:
        self._stop.set()
        self._wake.set()
        with self._lock:
            workers = list(self._workers.values())
        for worker in workers:
            worker.stop.set()
        deadline = time.monotonic() + max(0.0, timeout)
        for worker in workers:
            remaining = max(0.0, deadline - time.monotonic())
            worker.thread.join(min(remaining, 1.5))
        supervisor = self._supervisor
        if supervisor:
            remaining = max(0.0, deadline - time.monotonic())
            supervisor.join(remaining)
        with self._lock:
            self._workers.clear()
        self.log.info("独立行情监听已停止")

    def wake(self) -> None:
        self._wake.set()

    def status(self) -> dict:
        with self._lock:
            states = {key: dict(value) for key, value in self._states.items()}
            active = sorted(self._workers)
        return {
            "running": bool(self._supervisor and self._supervisor.is_alive() and not self._stop.is_set()),
            "resolution": self.resolution,
            "symbols": active,
            "streams": states,
        }

    def _desired(self) -> set[str]:
        if not self.enabled():
            return set()
        try:
            return {str(x).strip() for x in self.desired_symbols() if str(x).strip()}
        except Exception as exc:  # noqa: BLE001
            self.log.warning("获取后台监听品种失败: %s", exc)
            return set()

    def _run_supervisor(self) -> None:
        while not self._stop.is_set():
            desired = self._desired()
            with self._lock:
                current = set(self._workers)

            for symbol in sorted(current - desired):
                self._stop_worker(symbol)
            for symbol in sorted(desired - current):
                self._start_worker(symbol)

            self._wake.wait(self.reconcile_interval)
            self._wake.clear()

        with self._lock:
            symbols = list(self._workers)
        for symbol in symbols:
            self._stop_worker(symbol)

    def _start_worker(self, symbol: str) -> None:
        stop = threading.Event()
        thread = threading.Thread(
            target=self._run_worker,
            args=(symbol, stop),
            name=f"tv-market-watch-{symbol.replace(':', '-')}",
            daemon=True,
        )
        with self._lock:
            if symbol in self._workers or self._stop.is_set():
                return
            self._workers[symbol] = _Worker(symbol=symbol, stop=stop, thread=thread)
            self._states[symbol] = {
                "connected": False,
                "reconnects": 0,
                "last_bar_time": 0,
                "last_error": "",
            }
        thread.start()

    def _stop_worker(self, symbol: str) -> None:
        with self._lock:
            worker = self._workers.pop(symbol, None)
        if worker:
            worker.stop.set()
        with self._lock:
            state = self._states.setdefault(symbol, {})
            state["connected"] = False

    def _set_state(self, symbol: str, **updates) -> None:
        with self._lock:
            state = self._states.setdefault(symbol, {})
            state.update(updates)

    def _run_worker(self, canonical: str, stop: threading.Event) -> None:
        backoff = 1.0
        reconnects = 0
        while not self._stop.is_set() and not stop.is_set():
            stream = None
            try:
                resolved = self.provider_manager.resolve(canonical)
                if resolved is None:
                    raise ProviderError(f"无法解析后台监听品种: {canonical}", retryable=False, code="bad_symbol")
                provider, ref = resolved
                stream = provider.open_kline_stream(ref.symbol, self.resolution)
                self._set_state(canonical, connected=True, provider=provider.code, last_error="", reconnects=reconnects)
                backoff = 1.0
                while not self._stop.is_set() and not stop.is_set():
                    bar = stream.recv()
                    if bar is None:
                        continue
                    self.on_bar(ref.canonical, bar)
                    self._set_state(
                        canonical,
                        connected=True,
                        last_bar_time=int(bar.get("time") or int(time.time() * 1000)),
                        last_error="",
                    )
            except ProviderError as exc:
                self._set_state(canonical, connected=False, last_error=str(exc), reconnects=reconnects)
                if not exc.retryable:
                    self.log.warning("后台行情监听不可重试 %s: %s", canonical, exc)
                    return
                reconnects += 1
                wait_for = float(exc.retry_after or backoff)
                wait_for = min(max(0.5, wait_for), self.reconnect_max_seconds)
                self.log.warning("后台行情断开 %s，%.1fs 后重连: %s", canonical, wait_for, exc)
                if stop.wait(wait_for) or self._stop.is_set():
                    return
                backoff = min(backoff * 2.0, self.reconnect_max_seconds)
            except Exception as exc:  # noqa: BLE001
                reconnects += 1
                self._set_state(canonical, connected=False, last_error=str(exc), reconnects=reconnects)
                wait_for = min(backoff, self.reconnect_max_seconds)
                self.log.warning("后台行情异常 %s，%.1fs 后重连: %s", canonical, wait_for, exc)
                if stop.wait(wait_for) or self._stop.is_set():
                    return
                backoff = min(backoff * 2.0, self.reconnect_max_seconds)
            finally:
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass
                self._set_state(canonical, connected=False)

        self._set_state(canonical, connected=False)
