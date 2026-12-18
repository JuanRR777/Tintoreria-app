"""Cliente HTTP hacia la API de tintorería expuesta por PEDIDOS."""

from __future__ import annotations

from typing import Any, Optional
from urllib.parse import quote

import httpx

from config import PEDIDOS_API_KEY, PEDIDOS_API_URL


class PedidosConfigError(RuntimeError):
    pass


class PedidosApiError(RuntimeError):
    def __init__(self, message: str, *, status_code: int = 502, detail: Any = None):
        super().__init__(message)
        self.status_code = status_code
        self.detail = detail


def _require_config() -> tuple[str, str]:
    base = (PEDIDOS_API_URL or "").rstrip("/")
    key = (PEDIDOS_API_KEY or "").strip()
    if not base or not key:
        raise PedidosConfigError(
            "PEDIDOS_API_URL y PEDIDOS_API_KEY no estan configurados. "
            "Agregalos en api/.env o en %LOCALAPPDATA%\\Tintoreria\\.env"
        )
    return base, key


def _headers(key: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {key}",
        "Accept": "application/json",
        "Content-Type": "application/json",
    }


def _request(
    method: str,
    path: str,
    *,
    params: Optional[dict] = None,
    json_body: Optional[dict] = None,
    timeout: float = 45.0,
) -> dict:
    base, key = _require_config()
    url = f"{base}{path}"
    try:
        with httpx.Client(timeout=timeout) as client:
            resp = client.request(
                method,
                url,
                headers=_headers(key),
                params=params,
                json=json_body,
            )
    except httpx.RequestError as exc:
        raise PedidosApiError(f"No se pudo conectar con PEDIDOS: {exc}", status_code=502) from exc

    try:
        data = resp.json()
    except Exception:
        data = {"ok": False, "error": resp.text[:500] if resp.text else "respuesta no JSON"}

    if resp.status_code == 401:
        raise PedidosApiError(
            "No autorizado en PEDIDOS (revisa PEDIDOS_API_KEY)",
            status_code=401,
            detail=data,
        )
    if resp.status_code >= 400:
        msg = data.get("error") if isinstance(data, dict) else None
        raise PedidosApiError(
            str(msg or f"Error PEDIDOS HTTP {resp.status_code}"),
            status_code=resp.status_code if resp.status_code < 500 else 502,
            detail=data,
        )
    if isinstance(data, dict) and data.get("ok") is False:
        raise PedidosApiError(
            str(data.get("error") or "Error en PEDIDOS"),
            status_code=400,
            detail=data,
        )
    return data if isinstance(data, dict) else {"ok": True, "data": data}


def list_programas(
    *,
    estado: Optional[str] = "en_produccion",
    semana: Optional[str] = None,
    q: Optional[str] = None,
    page: int = 1,
    limit: int = 50,
) -> dict:
    params: dict[str, Any] = {"page": page, "limit": limit}
    # La API de PEDIDOS solo entrega en_produccion; se mantiene el param por compatibilidad.
    params["estado"] = estado or "en_produccion"
    if semana:
        params["semana"] = semana
    if q:
        params["q"] = q
    return _request("GET", "/api/tintoreria/programas", params=params)


def get_programa(numero: str, *, timeout: float = 45.0) -> dict:
    numero = (numero or "").strip()
    if not numero:
        raise PedidosApiError("numero_programa requerido", status_code=400)
    return _request("GET", "/api/tintoreria/programas/" + quote(numero, safe=""), timeout=timeout)


def post_consumos(payload: dict) -> dict:
    return _request("POST", "/api/tintoreria/consumos", json_body=payload)


def is_configured() -> bool:
    return bool((PEDIDOS_API_URL or "").strip() and (PEDIDOS_API_KEY or "").strip())
