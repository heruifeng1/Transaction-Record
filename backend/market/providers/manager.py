from __future__ import annotations

import os
from collections import OrderedDict
from typing import Any

from .base import MarketDataProvider, ProviderError, ProviderRef


class ProviderManager:
    def __init__(self, providers: list[MarketDataProvider], default_provider: str | None = None):
        self._providers: OrderedDict[str, MarketDataProvider] = OrderedDict()
        for provider in providers:
            self._providers[provider.code.upper()] = provider
        env_default = os.getenv("TV_DEFAULT_PROVIDER", "").strip().upper()
        self.default_provider = (default_provider or env_default or "").upper() or None

    @property
    def providers(self) -> tuple[MarketDataProvider, ...]:
        return tuple(self._providers.values())

    def get(self, code: str) -> MarketDataProvider:
        try:
            return self._providers[str(code).upper()]
        except KeyError as exc:
            raise ProviderError(f"unknown provider: {code}", retryable=False, code="unknown_provider") from exc

    def resolve(self, raw_symbol: str) -> tuple[MarketDataProvider, ProviderRef] | None:
        raw = str(raw_symbol or "").strip()
        if not raw:
            return None
        if ":" in raw:
            prefix, symbol = raw.split(":", 1)
            provider = self._providers.get(prefix.strip().upper())
            if provider is not None:
                normalized = provider.normalize_symbol(symbol)
                if not normalized:
                    raise ProviderError(f"invalid {provider.code} symbol: {symbol}", retryable=False, code="bad_symbol")
                return provider, ProviderRef(provider.code, normalized)
        if self.default_provider and self.default_provider in self._providers:
            provider = self._providers[self.default_provider]
            normalized = provider.normalize_symbol(raw)
            if normalized:
                return provider, ProviderRef(provider.code, normalized)
        return None

    def search(self, query: str, exchange: str = "", limit: int = 30) -> list[dict[str, Any]]:
        exchange = str(exchange or "").strip().upper()
        chosen = [self.get(exchange)] if exchange in self._providers else list(self._providers.values())
        results: list[dict[str, Any]] = []
        errors: list[str] = []
        per_provider = max(5, limit if exchange else max(5, limit // max(1, len(chosen))))
        for provider in chosen:
            try:
                results.extend(provider.search(query, per_provider))
            except ProviderError as exc:
                errors.append(f"{provider.code}: {exc}")
        # Search is best-effort. A single unreachable exchange must not break the others.
        results = results[:limit]
        if not results and errors and exchange:
            raise ProviderError("; ".join(errors), retryable=True)
        return results

    def config_exchanges(self) -> list[dict[str, str]]:
        return [
            {"value": provider.code, "name": provider.display_name, "desc": f"{provider.display_name} public market data"}
            for provider in self._providers.values()
        ]
