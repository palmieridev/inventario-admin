-- +goose Up
CREATE INDEX operaciones_inventario_historial
    ON operaciones_inventario (negocio_id, registrada_en DESC, id DESC);
CREATE INDEX lineas_movimiento_por_elemento
    ON lineas_movimiento (negocio_id, elemento_id, operacion_id);
CREATE INDEX jornadas_historial
    ON jornadas (negocio_id, iniciada_en DESC, id DESC);

-- +goose Down
DROP INDEX jornadas_historial;
DROP INDEX lineas_movimiento_por_elemento;
DROP INDEX operaciones_inventario_historial;
