-- name: ListarJornadasHistorial :many
SELECT id, iniciada_en, cerrada_en
FROM jornadas
WHERE negocio_id = sqlc.arg(negocio_id) AND iniciada_en <= CURRENT_TIMESTAMP
ORDER BY iniciada_en DESC, id DESC;

-- name: ListarMovimientosHistorial :many
SELECT o.id AS operacion_id, o.autor_id, u.nombre AS autor_nombre, o.jornada_id, o.tipo,
       o.registrada_en, m.motivo, m.observacion
FROM operaciones_inventario AS o
JOIN movimientos_inventario AS m ON m.negocio_id = o.negocio_id AND m.operacion_id = o.id
JOIN usuarios AS u ON u.negocio_id = o.negocio_id AND u.id = o.autor_id
WHERE o.negocio_id = sqlc.arg(negocio_id)
  AND (sqlc.narg(jornada_id)::uuid IS NULL OR o.jornada_id = sqlc.narg(jornada_id))
  AND (sqlc.narg(tipo)::text IS NULL OR o.tipo = sqlc.narg(tipo))
  AND (sqlc.narg(elemento_id)::uuid IS NULL OR EXISTS (
      SELECT 1 FROM lineas_movimiento AS l
      WHERE l.negocio_id = o.negocio_id AND l.operacion_id = o.id AND l.elemento_id = sqlc.narg(elemento_id)
  ))
  AND (sqlc.narg(cursor)::uuid IS NULL OR (o.registrada_en, o.id) < (
      SELECT anterior.registrada_en, anterior.id
      FROM operaciones_inventario AS anterior
      JOIN movimientos_inventario AS ancla
        ON ancla.negocio_id = anterior.negocio_id AND ancla.operacion_id = anterior.id
      WHERE anterior.negocio_id = sqlc.arg(negocio_id) AND anterior.id = sqlc.narg(cursor)
  ))
ORDER BY o.registrada_en DESC, o.id DESC
LIMIT sqlc.arg(maximo)::integer;

-- name: ListarLineasHistorial :many
SELECT l.operacion_id, l.elemento_id, l.unidad_id, l.saldo_anterior::text AS saldo_anterior,
       l.saldo_resultante::text AS saldo_resultante, l.variacion::text AS variacion,
       e.nombre, e.variante, u.simbolo
FROM lineas_movimiento AS l
JOIN elementos_inventario AS e ON e.negocio_id = l.negocio_id AND e.id = l.elemento_id
JOIN unidades_medida AS u ON u.negocio_id = l.negocio_id AND u.id = l.unidad_id
WHERE l.negocio_id = sqlc.arg(negocio_id) AND l.operacion_id = ANY(sqlc.arg(operacion_ids)::uuid[])
ORDER BY l.operacion_id, l.elemento_id;
