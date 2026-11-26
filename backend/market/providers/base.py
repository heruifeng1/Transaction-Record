from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Any, Iterable


Bar = dict[str, int | float]


class ProviderError(RuntimeError):
    """Normalized market-data provider error."""

    def __init__(
        self,
        message: str,
        *,
        retryable: bool = True,
        code: str | None = None,
        retry_after: float | None = None,
    ):
        super().__init__(message)
        self.retryable = retryable
        self.code = code
        self.retry_after = retry_after


class ResolutionNotSupported(ProviderError):
    def __init__(self, provider: str, resolution: str):
        super().__init__(
            f"{provider} does not support resolution {resolution!r}",
            retryable=False,
            code="unsupported_resolution",
        )


@dataclass(frozen=True, slots=True)
class ProviderRef:
    provider: str
    symbol: str

    @property
    def canonical(self) -> str:
        return f"{self.provider}:{self.symbol}"


class KlineStream(ABC):
    @abstractmethod
    def recv(self) -> Bar | None:
        """Return the latest complete snapshot of the current kline or None on idle timeout."""
        raise NotImplementedError

    @abstractmethod
    def close(self) -> None:
        raise NotImplementedError

    def __enter__(self) -> "KlineStream":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()


class MarketDataProvider(ABC):
    code: str
    display_name: str
    supported_resolutions: tuple[str, ...]

    @abstractmethod
    def normalize_symbol(self, symbol: str) -> str:
        raise NotImplementedError

    @abstractmethod
    def symbol_info(self, symbol: str) -> dict[str, Any]:
        raise NotImplementedError

    @abstractmethod
    def search(self, query: str, limit: int = 30) -> list[dict[str, Any]]:
        raise NotImplementedError

    @abstractmethod
    def history(
        self,
        symbol: str,
        resolution: str,
        from_ts: int,
        to_ts: int,
        count_back: int = 0,
    ) -> list[Bar]:
        """Return ascending bars. to_ts is exclusive; count_back has priority over from_ts."""
        raise NotImplementedError

    @abstractmethod
    def open_kline_stream(self, symbol: str, resolution: str) -> KlineStream:
        raise NotImplementedError

    def earliest_available_time(self, symbol: str) -> int | None:
        """Best known listing/market-data start time in Unix seconds.

        Providers may override this with exchange metadata (for example the
        earliest published bar time).  The caller must still
        verify an actual candle exists at or after this timestamp.
        """
        return None

    def health(self) -> dict[str, Any]:
        return {
            "provider": self.code,
            "name": self.display_name,
            "supported_resolutions": list(self.supported_resolutions),
        }
