-- Kilos de un programa de PEDIDOS que ya entraron a un proceso.
-- Un proceso puede llevar solo algunos ítems, y de cada ítem solo una parte.

CREATE TABLE IF NOT EXISTS process_order_lines (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    process_id       INTEGER NOT NULL,
    numero_programa  TEXT NOT NULL,
    item_codigo      TEXT NOT NULL,
    color_codigo     TEXT,
    kg               REAL NOT NULL,
    created_at       TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (process_id) REFERENCES processes(id)
);

CREATE INDEX IF NOT EXISTS idx_process_order_lines_program
    ON process_order_lines (numero_programa, item_codigo, color_codigo);
