from fastapi import APIRouter, HTTPException, Depends, Query
from typing import Optional

import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent.parent))

from schemas.process import ProcessCreate, ProcessStatusUpdate, WeighingUpdate
from database.connection import get_db, rows_to_list, row_to_dict, generate_code, ensure_recipes_schema, ensure_inventory_schema
from routers.auth import get_current_user
from services import pedidos_client, sync_service
from services.recipe_formula import FormulaError, liquidate_ingredient, machine_bath_ratio
from services.units import convert_qty

router = APIRouter(prefix="/processes", tags=["processes"])


_SUGGESTED_LOT_SQL = """
    (SELECT cl.lot_number FROM chemical_lots cl
      WHERE cl.chemical_id = c.id AND cl.status = 'active'
        AND cl.quantity_remaining > 0.0001
      ORDER BY COALESCE(cl.expiry_date, '9999-12-31') ASC, cl.id ASC
      LIMIT 1) AS suggested_lot,
    (SELECT cl.expiry_date FROM chemical_lots cl
      WHERE cl.chemical_id = c.id AND cl.status = 'active'
        AND cl.quantity_remaining > 0.0001
      ORDER BY COALESCE(cl.expiry_date, '9999-12-31') ASC, cl.id ASC
      LIMIT 1) AS suggested_expiry,
    (SELECT cl.id FROM chemical_lots cl
      WHERE cl.chemical_id = c.id AND cl.status = 'active'
        AND cl.quantity_remaining > 0.0001
      ORDER BY COALESCE(cl.expiry_date, '9999-12-31') ASC, cl.id ASC
      LIMIT 1) AS suggested_lot_id
"""


_process_columns_ready = False


def _ensure_process_columns(conn) -> None:
    global _process_columns_ready
    if _process_columns_ready:
        return
    columns = {
        str(row.get("name"))
        for row in conn.execute("PRAGMA table_info(processes)").fetchall()
        if row.get("name")
    }
    if "scheduled_at" not in columns:
        try:
            conn.execute("ALTER TABLE processes ADD COLUMN scheduled_at TEXT")
        except Exception:
            pass
    _process_columns_ready = True


def _ensure_order_lines(conn) -> None:
    conn.execute(
        """CREATE TABLE IF NOT EXISTS process_order_lines (
            id               INTEGER PRIMARY KEY AUTOINCREMENT,
            process_id       INTEGER NOT NULL,
            numero_programa  TEXT NOT NULL,
            item_codigo      TEXT NOT NULL,
            color_codigo     TEXT,
            kg               REAL NOT NULL,
            created_at       TEXT DEFAULT (datetime('now'))
        )"""
    )


def _color_key(value) -> str:
    return str(value or "").strip()


def _guard_program_open(numero: str) -> None:
    """No deja teñir un programa que el vendedor ya dio por cumplido en PEDIDOS.

    Si PEDIDOS no responde no se frena la planta: queda el bloqueo de la pantalla.
    """
    try:
        data = pedidos_client.get_programa(numero, timeout=10.0)
    except (pedidos_client.PedidosConfigError, pedidos_client.PedidosApiError):
        return
    rows = data.get("programas") or [data.get("programa")]
    estados = {
        str(row.get("estado") or "").strip().lower()
        for row in rows
        if isinstance(row, dict)
    }
    if estados == {"completado"}:
        raise HTTPException(
            status_code=409,
            detail=f"El programa {numero} ya está completado en PEDIDOS: se dio por cumplido con lo remisionado",
        )


def _guard_order_lines(conn, numero: str, lines: list) -> float:
    grouped: dict[tuple, dict] = {}
    for line in lines:
        item = line.item_codigo.strip()
        if not item:
            raise HTTPException(status_code=400, detail="Falta el código del ítem")
        color = _color_key(line.color_codigo)
        slot = grouped.setdefault(item + "\0" + color, {"item": item, "color": color, "kg": 0.0, "pedido": None})
        slot["kg"] += float(line.kg)
        if line.pedido_kg is not None:
            slot["pedido"] = float(line.pedido_kg)
    for slot in grouped.values():
        if slot["pedido"] is None:
            continue
        used = conn.execute(
            """SELECT COALESCE(SUM(pol.kg), 0) AS used
               FROM process_order_lines pol
               JOIN processes p ON p.id = pol.process_id
               WHERE p.status != 'cancelled'
                 AND pol.numero_programa = ?
                 AND pol.item_codigo = ?
                 AND IFNULL(pol.color_codigo, '') = ?""",
            (numero, slot["item"], slot["color"]),
        ).fetchone()
        already = float(used["used"] if used else 0)
        if already + slot["kg"] > slot["pedido"] + 0.001:
            pending = max(0, slot["pedido"] - already)
            label = slot["item"] + (f" color {slot['color']}" if slot["color"] else "")
            raise HTTPException(
                status_code=409,
                detail=f"El ítem {label} solo tiene {pending:g} kg pendientes",
            )
    return round(sum(slot["kg"] for slot in grouped.values()), 3)


def _attach_weigh_totals(process: dict, weighings: list) -> dict:
    process["weighings"] = weighings
    process["weigh_total"] = len(weighings)
    process["weigh_done"] = sum(1 for w in weighings if w.get("status") in ("weighed", "validated"))
    return process


def _calculate_water(bath_ratio: Optional[float], fiber_weight_kg: float) -> Optional[float]:
    if bath_ratio and fiber_weight_kg:
        return round(bath_ratio * fiber_weight_kg, 2)
    return None


@router.get("")
def list_processes(
    status:   Optional[str] = Query(None),
    search:   Optional[str] = Query(None),
    machine_id: Optional[int] = Query(None),
    limit:    int           = Query(50, ge=1, le=200),
    current_user: dict = Depends(get_current_user),
):
    query = """
        SELECT p.*, r.code AS recipe_code, r.name AS recipe_name,
               r.commercial_ref AS recipe_ref, r.yarn_title AS recipe_yarn_title,
               r.fiber_type AS recipe_fiber, r.color_name AS recipe_color_name,
               r.color_reference AS recipe_color_ref, r.bath_ratio_l_per_kg,
               m.name AS machine_name, m.capacity_kg AS machine_capacity_kg,
               m.equipment_type AS machine_equipment,
               u.full_name AS operator_name,
               (SELECT pol.numero_programa FROM process_order_lines pol
                 WHERE pol.process_id = p.id AND IFNULL(pol.numero_programa, '') != ''
                 ORDER BY pol.id LIMIT 1) AS numero_programa
        FROM processes p
        JOIN recipes r ON p.recipe_id = r.id
        LEFT JOIN machines m ON p.machine_id = m.id
        JOIN users u ON p.operator_id = u.id
        WHERE 1=1
    """
    params: list = []

    if status:
        query += " AND p.status = ?"
        params.append(status)
    if search:
        query += " AND (p.batch_number LIKE ? OR r.name LIKE ?)"
        params += [f"%{search}%", f"%{search}%"]
    if machine_id:
        query += " AND p.machine_id = ?"
        params.append(machine_id)

    query += " ORDER BY p.created_at DESC LIMIT ?"
    params.append(limit)

    with get_db() as conn:
        _ensure_process_columns(conn)
        _ensure_order_lines(conn)
        rows = rows_to_list(conn.execute(query, params).fetchall())
        if not rows:
            return rows
        ids = [r["id"] for r in rows]
        weigh_rows = []
        for offset in range(0, len(ids), 80):
            chunk = ids[offset:offset + 80]
            placeholders = ",".join("?" * len(chunk))
            weigh_rows.extend(
                rows_to_list(
                    conn.execute(
                        f"""SELECT pw.id, pw.process_id, pw.status, pw.expected_quantity, pw.unit, pw.actual_quantity,
                                   c.name AS chemical_name, c.code AS chemical_code,
                                   {_SUGGESTED_LOT_SQL}
                            FROM process_weighings pw
                            JOIN chemicals c ON pw.chemical_id = c.id
                            WHERE pw.process_id IN ({placeholders})
                            ORDER BY pw.id""",
                        chunk,
                    ).fetchall()
                )
            )
    by_proc: dict[int, list] = {}
    for w in weigh_rows:
        by_proc.setdefault(w["process_id"], []).append(w)
    for row in rows:
        items = by_proc.get(row["id"], [])
        row["weighings"] = items
        row["weigh_total"] = len(items)
        row["weigh_done"] = sum(1 for w in items if w.get("status") in ("weighed", "validated"))
    return rows


@router.get("/allocations")
def list_allocations(current_user: dict = Depends(get_current_user)):
    """Kilos de programa ya tomados por un proceso que no está cancelado."""
    with get_db() as conn:
        _ensure_order_lines(conn)
        rows = conn.execute(
            """SELECT pol.process_id, pol.numero_programa, pol.item_codigo,
                      pol.color_codigo, pol.kg, p.batch_number, p.status,
                      p.color_reference, p.fiber_type,
                      r.name AS recipe_name, r.code AS recipe_code,
                      (SELECT COUNT(*) FROM process_weighings pw WHERE pw.process_id = p.id) AS weigh_total,
                      (SELECT COUNT(*) FROM process_weighings pw
                        WHERE pw.process_id = p.id AND pw.status IN ('weighed', 'validated')) AS weigh_done
               FROM process_order_lines pol
               JOIN processes p ON p.id = pol.process_id
               JOIN recipes r ON r.id = p.recipe_id
               WHERE p.status != 'cancelled'
               ORDER BY pol.id""",
        ).fetchall()
    return rows_to_list(rows)


@router.get("/{process_id}")
def get_process(process_id: int, current_user: dict = Depends(get_current_user)):
    with get_db() as conn:
        _ensure_process_columns(conn)
        row = conn.execute(
            """SELECT p.*, r.code AS recipe_code, r.name AS recipe_name,
                      r.commercial_ref AS recipe_ref, r.yarn_title AS recipe_yarn_title,
                      r.bath_ratio_l_per_kg, r.temperature_c AS recipe_temp,
                      r.fiber_type AS recipe_fiber, r.color_name AS recipe_color_name,
                      r.color_reference AS recipe_color_ref,
                      m.name AS machine_name, u.full_name AS operator_name
               FROM processes p
               JOIN recipes r ON p.recipe_id = r.id
               LEFT JOIN machines m ON p.machine_id = m.id
               JOIN users u ON p.operator_id = u.id
               WHERE p.id = ?""",
            (process_id,),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Proceso no encontrado")

        weighings = rows_to_list(
            conn.execute(
                f"""SELECT pw.*, c.name AS chemical_name, c.code AS chemical_code,
                          cl.lot_number, s.name AS scale_name,
                          {_SUGGESTED_LOT_SQL}
                   FROM process_weighings pw
                   JOIN chemicals c ON pw.chemical_id = c.id
                   LEFT JOIN chemical_lots cl ON pw.lot_id = cl.id
                   LEFT JOIN scales s ON pw.scale_id = s.id
                   WHERE pw.process_id = ?
                   ORDER BY pw.id""",
                (process_id,),
            ).fetchall()
        )

        logs = rows_to_list(
            conn.execute(
                """SELECT pl.*, u.full_name AS user_name
                   FROM process_logs pl
                   LEFT JOIN users u ON pl.user_id = u.id
                   WHERE pl.process_id = ?
                   ORDER BY pl.timestamp""",
                (process_id,),
            ).fetchall()
        )
        _ensure_order_lines(conn)
        order_lines = rows_to_list(
            conn.execute(
                """SELECT numero_programa, item_codigo, color_codigo, kg
                   FROM process_order_lines
                   WHERE process_id = ?
                   ORDER BY id""",
                (process_id,),
            ).fetchall()
        )

    process = _attach_weigh_totals(row_to_dict(row), weighings)
    process["logs"] = logs
    process["order_lines"] = order_lines
    return process


@router.post("", status_code=201)
def create_process(req: ProcessCreate, current_user: dict = Depends(get_current_user)):
    if req.order_lines and (req.numero_programa or "").strip():
        _guard_program_open(req.numero_programa.strip())
    with get_db() as conn:
        ensure_recipes_schema(conn)
        recipe = row_to_dict(
            conn.execute(
                "SELECT * FROM recipes WHERE id = ? AND is_active = 1 AND deleted_at IS NULL",
                (req.recipe_id,),
            ).fetchone()
        )
        if not recipe:
            raise HTTPException(status_code=404, detail="Receta no encontrada")

        _ensure_process_columns(conn)
        _ensure_order_lines(conn)
        order_lines = list(req.order_lines or [])
        numero = (req.numero_programa or "").strip()
        if order_lines and not numero:
            raise HTTPException(status_code=400, detail="Falta el número de programa")
        fiber_kg = _guard_order_lines(conn, numero, order_lines) if order_lines else req.fiber_weight_kg
        machine = None
        if req.machine_id:
            machine = row_to_dict(
                conn.execute("SELECT * FROM machines WHERE id = ?", (req.machine_id,)).fetchone()
            )
        bath_ratio = machine_bath_ratio(machine) or recipe.get("bath_ratio_l_per_kg")
        water_liters = _calculate_water(bath_ratio, fiber_kg)
        fiber_type = req.fiber_type or recipe.get("fiber_type")
        color_ref = req.color_reference or recipe.get("color_name") or recipe.get("color_reference")
        if order_lines and not req.color_reference:
            colors = sorted({_color_key(ln.color_codigo) for ln in order_lines if _color_key(ln.color_codigo)})
            if len(colors) == 1:
                color_ref = colors[0]

        ingredients = conn.execute(
            """SELECT ri.*, c.name AS chemical_name, c.code AS chemical_code
               FROM recipe_ingredients ri
               JOIN chemicals c ON ri.chemical_id = c.id
               WHERE ri.recipe_id = ?
               ORDER BY ri.sort_order, ri.id""",
            (req.recipe_id,),
        ).fetchall()
        pending = [
            row["chemical_name"]
            for row in ingredients
            if str(row["chemical_code"] or "").startswith("TMP")
        ]
        if pending:
            raise HTTPException(
                status_code=409,
                detail="Asocia estos productos temporales antes del proceso: " + ", ".join(pending),
            )
        planned = []
        for ing in ingredients:
            try:
                expected_qty, weigh_unit = liquidate_ingredient(
                    dict(ing), fiber_kg, bath_ratio
                )
            except FormulaError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            planned.append((ing["id"], ing["chemical_id"], expected_qty, weigh_unit))

        batch_number = generate_code("batch")
        statements = [(
            """INSERT INTO processes
               (batch_number, recipe_id, machine_id, fiber_type, fiber_weight_kg,
                water_volume_liters, color_reference, operator_id, notes, scheduled_at)
               VALUES (?,?,?,?,?,?,?,?,?,?)""",
            (
                batch_number, req.recipe_id, req.machine_id, fiber_type,
                fiber_kg, water_liters, color_ref,
                current_user["id"], req.notes, req.scheduled_at,
            ),
        )]
        for ingredient_id, chemical_id, expected_qty, weigh_unit in planned:
            statements.append((
                """INSERT INTO process_weighings
                   (process_id, recipe_ingredient_id, chemical_id, expected_quantity, unit)
                   SELECT id, ?, ?, ?, ? FROM processes WHERE batch_number = ?""",
                (ingredient_id, chemical_id, expected_qty, weigh_unit, batch_number),
            ))
        statements.append((
            """INSERT INTO process_logs (process_id, event_type, description, user_id)
               SELECT id, 'create', ?, ? FROM processes WHERE batch_number = ?""",
            (
                f"Proceso creado. Lote: {batch_number}. Fibra: {fiber_kg} kg",
                current_user["id"],
                batch_number,
            ),
        ))
        for line in order_lines:
            statements.append((
                """INSERT INTO process_order_lines
                   (process_id, numero_programa, item_codigo, color_codigo, kg)
                   SELECT id, ?, ?, ?, ? FROM processes WHERE batch_number = ?""",
                (
                    numero,
                    line.item_codigo.strip(),
                    _color_key(line.color_codigo) or None,
                    line.kg,
                    batch_number,
                ),
            ))
        conn.batch(statements)
        row = conn.execute(
            "SELECT * FROM processes WHERE batch_number = ?",
            (batch_number,),
        ).fetchone()
        process_id = row["id"]

    process = row_to_dict(row)
    sync_service.enqueue("process", process_id, "create", process)
    return process


@router.patch("/{process_id}/status")
def update_process_status(
    process_id: int,
    req: ProcessStatusUpdate,
    current_user: dict = Depends(get_current_user),
):
    with get_db() as conn:
        current = row_to_dict(
            conn.execute("SELECT * FROM processes WHERE id = ?", (process_id,)).fetchone()
        )
        if not current:
            raise HTTPException(status_code=404, detail="Proceso no encontrado")

        if req.status == "completed" and current.get("status") != "completed":
            _complete_process(conn, process_id, current_user["id"], req)
            sync_service.enqueue("process", process_id, "update", {"id": process_id, "status": "completed"})
            row = conn.execute("SELECT * FROM processes WHERE id = ?", (process_id,)).fetchone()
            return row_to_dict(row)

        updates: dict = {}
        if not (req.status == "completed" and current.get("status") == "completed"):
            updates["status"] = req.status
            if req.status == "in_progress" and not current.get("started_at"):
                updates["started_at"] = "datetime('now')"

        if req.quality_score is not None:
            updates["quality_score"] = req.quality_score
        if req.notes:
            updates["notes"] = req.notes

        if updates:
            set_parts = []
            params = []
            for key, val in updates.items():
                if isinstance(val, str) and val.startswith("datetime("):
                    set_parts.append(f"{key} = {val}")
                else:
                    set_parts.append(f"{key} = ?")
                    params.append(val)
            set_parts.append("updated_at = datetime('now')")
            params.append(process_id)
            conn.execute(
                f"UPDATE processes SET {', '.join(set_parts)} WHERE id = ?",
                params,
            )

        if current.get("status") != "completed":
            event_map = {
                "in_progress": "start",
                "paused": "pause",
                "completed": "complete",
                "cancelled": "cancel",
            }
            event = event_map.get(req.status, req.status)
            conn.execute(
                "INSERT INTO process_logs (process_id, event_type, description, user_id) VALUES (?,?,?,?)",
                (process_id, event, req.notes or f"Estado cambiado a {req.status}", current_user["id"]),
            )

        row = conn.execute("SELECT * FROM processes WHERE id = ?", (process_id,)).fetchone()

    return row_to_dict(row)


def _stock_qty(weighing, stock_unit: str) -> float:
    raw = weighing["actual_quantity"] or weighing["expected_quantity"]
    source = (weighing["unit"] or stock_unit or "kg").strip()
    target = (stock_unit or "kg").strip()
    converted = convert_qty(raw, source, target)
    if converted is None:
        raise HTTPException(
            status_code=409,
            detail=f"No se puede descontar {source} sobre un producto en {target}",
        )
    return converted


def _complete_process(conn, process_id: int, user_id: int, req: ProcessStatusUpdate) -> None:
    """Cierra el proceso y descuenta bodega una sola vez, en la unidad del producto."""
    ensure_inventory_schema(conn)
    weighings = conn.execute(
        """SELECT pw.*, c.unit AS stock_unit, c.name AS chemical_name
           FROM process_weighings pw
           JOIN chemicals c ON c.id = pw.chemical_id
           WHERE pw.process_id = ? AND pw.status IN ('weighed','validated')""",
        (process_id,),
    ).fetchall()

    open_guard = "EXISTS (SELECT 1 FROM processes WHERE id = ? AND status != 'completed')"
    statements = []
    for weighing in weighings:
        raw = weighing["actual_quantity"] or weighing["expected_quantity"]
        if not raw:
            continue
        stock_unit = weighing["stock_unit"] or "kg"
        qty = _stock_qty(weighing, stock_unit)
        source = (weighing["unit"] or stock_unit).strip()
        note = f"Consumo proceso #{process_id}"
        if source != stock_unit:
            note = f"{note} ({float(raw):g} {source})"
        if weighing["lot_id"]:
            statements.append((
                f"""UPDATE chemical_lots
                    SET quantity_remaining = MAX(0, quantity_remaining - ?),
                        updated_at = datetime('now')
                    WHERE id = ? AND {open_guard}""",
                (qty, weighing["lot_id"], process_id),
            ))
            statements.append((
                f"""UPDATE chemical_lots
                    SET status = CASE
                      WHEN quantity_remaining <= 0.000001 AND COALESCE(lab_quantity, 0) <= 0.000001 THEN 'depleted'
                      ELSE 'active'
                    END
                    WHERE id = ? AND {open_guard}""",
                (weighing["lot_id"], process_id),
            ))
        statements.append((
            f"""UPDATE chemicals
                SET stock_quantity = MAX(0, stock_quantity - ?), updated_at = datetime('now')
                WHERE id = ? AND {open_guard}""",
            (qty, weighing["chemical_id"], process_id),
        ))
        statements.append((
            f"""INSERT INTO stock_movements
                (chemical_id, lot_id, movement_type, quantity, unit, reference_type, reference_id, notes, user_id)
                SELECT ?, ?, 'out', ?, ?, 'process', ?, ?, ?
                WHERE {open_guard}""",
            (weighing["chemical_id"], weighing["lot_id"], qty, stock_unit, process_id, note, user_id, process_id),
        ))

    statements.append((
        """UPDATE processes
           SET status = 'completed',
               completed_at = datetime('now'),
               quality_score = COALESCE(?, quality_score),
               notes = COALESCE(?, notes),
               updated_at = datetime('now')
           WHERE id = ? AND status != 'completed'""",
        (req.quality_score, req.notes, process_id),
    ))
    results = conn.batch(statements)
    changes = ((results[-1].get("meta") or {}).get("changes") if results else 0) or 0
    if changes:
        conn.execute(
            "INSERT INTO process_logs (process_id, event_type, description, user_id) VALUES (?,?,?,?)",
            (process_id, "complete", req.notes or "Estado cambiado a completed", user_id),
        )


# ---------------------------------------------------------------------------
# Pesajes
# ---------------------------------------------------------------------------

@router.get("/{process_id}/weighings")
def list_weighings(process_id: int, current_user: dict = Depends(get_current_user)):
    with get_db() as conn:
        rows = conn.execute(
                f"""SELECT pw.*, c.name AS chemical_name, c.code AS chemical_code,
                      cl.lot_number, s.name AS scale_name,
                      {_SUGGESTED_LOT_SQL}
               FROM process_weighings pw
               JOIN chemicals c ON pw.chemical_id = c.id
               LEFT JOIN chemical_lots cl ON pw.lot_id = cl.id
               LEFT JOIN scales s ON pw.scale_id = s.id
               WHERE pw.process_id = ?
               ORDER BY pw.id""",
            (process_id,),
        ).fetchall()
    return rows_to_list(rows)


@router.patch("/{process_id}/weighings/{weighing_id}")
def update_weighing(
    process_id: int,
    weighing_id: int,
    req: WeighingUpdate,
    current_user: dict = Depends(get_current_user),
):
    with get_db() as conn:
        w = row_to_dict(
            conn.execute(
                "SELECT * FROM process_weighings WHERE id = ? AND process_id = ?",
                (weighing_id, process_id),
            ).fetchone()
        )
        if not w:
            raise HTTPException(status_code=404, detail="Pesaje no encontrado")

        expected = w["expected_quantity"]
        actual   = req.actual_quantity

        if expected > 0:
            variance = round(abs(actual - expected) / expected * 100, 2)
        else:
            variance = 0

        # Obtener tolerancia del ingrediente de la receta
        ing = row_to_dict(
            conn.execute(
                "SELECT tolerance_percentage FROM recipe_ingredients WHERE id = ?",
                (w["recipe_ingredient_id"],),
            ).fetchone()
        )
        tolerance = ing["tolerance_percentage"] if ing else 5
        within = int(variance <= tolerance)

        conn.execute(
            """UPDATE process_weighings
               SET actual_quantity = ?, lot_id = ?, scale_id = ?,
                   variance_percentage = ?, is_within_tolerance = ?,
                   status = 'weighed', weighed_at = datetime('now'),
                   notes = ?, updated_at = datetime('now')
               WHERE id = ?""",
            (actual, req.lot_id, req.scale_id, variance, within,
             req.notes, weighing_id),
        )

        # Log del pesaje
        conn.execute(
            """INSERT INTO process_logs (process_id, event_type, description, data, user_id)
               VALUES (?, 'weigh', ?, ?, ?)""",
            (
                process_id,
                f"Pesaje registrado: esperado={expected}, real={actual}, variacion={variance}%",
                f'{{"weighing_id":{weighing_id},"expected":{expected},"actual":{actual},"variance":{variance}}}',
                current_user["id"],
            ),
        )

        row = conn.execute(
            """SELECT pw.*, c.name AS chemical_name
               FROM process_weighings pw JOIN chemicals c ON pw.chemical_id = c.id
               WHERE pw.id = ?""",
            (weighing_id,),
        ).fetchone()

    return row_to_dict(row)
