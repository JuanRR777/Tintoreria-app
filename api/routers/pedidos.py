"""Puente local hacia la API de tintorería de PEDIDOS."""

from __future__ import annotations

from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from routers.auth import get_current_user
from services import pedidos_client

router = APIRouter(prefix="/pedidos", tags=["pedidos"])


class ConsumoLinea(BaseModel):
    item_id: Optional[str] = None
    item_codigo: Optional[str] = None
    color_codigo: Optional[str] = None
    kg: float = Field(..., gt=0)
    notas: Optional[str] = ""


class ConsumosBody(BaseModel):
    numero_programa: str
    fecha: str = Field(..., description="YYYY-MM-DD")
    externo_id: Optional[str] = None
    lineas: list[ConsumoLinea]


def _raise_from_client(exc: Exception) -> None:
    if isinstance(exc, pedidos_client.PedidosConfigError):
        raise HTTPException(status_code=503, detail=str(exc))
    if isinstance(exc, pedidos_client.PedidosApiError):
        raise HTTPException(
            status_code=exc.status_code,
            detail={"message": str(exc), "pedidos": exc.detail},
        )
    raise HTTPException(status_code=502, detail=str(exc))


@router.get("/status")
def pedidos_status(current_user: dict = Depends(get_current_user)):
    return {
        "configured": pedidos_client.is_configured(),
        "service": "pedidos-tintoreria",
    }


@router.get("/programas")
def list_programas(
    semana: Optional[str] = Query(None, description="Ej: 2026-W47"),
    q: Optional[str] = Query(None),
    page: int = Query(1, ge=1),
    limit: int = Query(50, ge=1, le=100),
    current_user: dict = Depends(get_current_user),
):
    try:
        # PEDIDOS solo expone programas en_produccion con ítems programados.
        return pedidos_client.list_programas(
            estado="en_produccion",
            semana=semana,
            q=q,
            page=page,
            limit=limit,
        )
    except Exception as exc:
        _raise_from_client(exc)


@router.get("/programas/{numero}")
def get_programa(numero: str, current_user: dict = Depends(get_current_user)):
    try:
        return pedidos_client.get_programa(numero)
    except Exception as exc:
        _raise_from_client(exc)


@router.post("/consumos")
def post_consumos(body: ConsumosBody, current_user: dict = Depends(get_current_user)):
    payload: dict[str, Any] = {
        "numero_programa": body.numero_programa.strip(),
        "fecha": body.fecha.strip(),
        "lineas": [ln.model_dump(exclude_none=True) for ln in body.lineas],
    }
    if body.externo_id:
        payload["externo_id"] = body.externo_id.strip()
    try:
        return pedidos_client.post_consumos(payload)
    except Exception as exc:
        _raise_from_client(exc)
