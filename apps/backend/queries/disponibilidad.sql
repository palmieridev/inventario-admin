-- name: ListarDisponibilidad :many
SELECT DISTINCT ON (d.elemento_id) d.elemento_id, d.estado, d.actualizada_en
FROM confirmaciones_disponibilidad d
JOIN elementos_inventario e ON e.negocio_id = d.negocio_id AND e.id = d.elemento_id
WHERE d.negocio_id = sqlc.arg(negocio_id) AND e.activo
ORDER BY d.elemento_id, d.orden DESC;

-- name: BuscarConfirmacionDisponibilidad :one
SELECT elemento_id, autor_id, estado, actualizada_en
FROM confirmaciones_disponibilidad
WHERE negocio_id = sqlc.arg(negocio_id) AND clave_reintento = sqlc.arg(clave_reintento);

-- name: InsertarConfirmacionDisponibilidad :one
INSERT INTO confirmaciones_disponibilidad (negocio_id, clave_reintento, elemento_id, autor_id, estado)
VALUES (sqlc.arg(negocio_id), sqlc.arg(clave_reintento), sqlc.arg(elemento_id), sqlc.arg(autor_id), sqlc.arg(estado))
ON CONFLICT (negocio_id, clave_reintento) DO NOTHING
RETURNING elemento_id, estado, actualizada_en;
