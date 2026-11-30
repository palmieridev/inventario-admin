// Código generado con pnpm db:generate.
import type { QueryArrayConfig, QueryArrayResult } from "pg";

interface Client {
    query: (config: QueryArrayConfig) => Promise<QueryArrayResult>;
}

export const listarJornadasHistorialQuery = `-- name: ListarJornadasHistorial :many
SELECT id, iniciada_en, cerrada_en
FROM jornadas
WHERE negocio_id = $1 AND iniciada_en <= CURRENT_TIMESTAMP
ORDER BY iniciada_en DESC, id DESC`;

export interface ListarJornadasHistorialArgs {
    negocioId: string;
}

export interface ListarJornadasHistorialRow {
    id: string;
    iniciadaEn: Date;
    cerradaEn: Date | null;
}

export async function listarJornadasHistorial(client: Client, args: ListarJornadasHistorialArgs): Promise<ListarJornadasHistorialRow[]> {
    const result = await client.query({
        text: listarJornadasHistorialQuery,
        values: [args.negocioId],
        rowMode: "array"
    });
    return result.rows.map(row => {
        return {
            id: row[0],
            iniciadaEn: row[1],
            cerradaEn: row[2]
        };
    });
}

export const listarMovimientosHistorialQuery = `-- name: ListarMovimientosHistorial :many
SELECT o.id AS operacion_id, o.autor_id, u.nombre AS autor_nombre, o.jornada_id, o.tipo,
       o.registrada_en, m.motivo, m.observacion
FROM operaciones_inventario AS o
JOIN movimientos_inventario AS m ON m.negocio_id = o.negocio_id AND m.operacion_id = o.id
JOIN usuarios AS u ON u.negocio_id = o.negocio_id AND u.id = o.autor_id
WHERE o.negocio_id = $1
  AND ($2::uuid IS NULL OR o.jornada_id = $2)
  AND ($3::text IS NULL OR o.tipo = $3)
  AND ($4::uuid IS NULL OR EXISTS (
      SELECT 1 FROM lineas_movimiento AS l
      WHERE l.negocio_id = o.negocio_id AND l.operacion_id = o.id AND l.elemento_id = $4
  ))
  AND ($5::uuid IS NULL OR (o.registrada_en, o.id) < (
      SELECT anterior.registrada_en, anterior.id
      FROM operaciones_inventario AS anterior
      JOIN movimientos_inventario AS ancla
        ON ancla.negocio_id = anterior.negocio_id AND ancla.operacion_id = anterior.id
      WHERE anterior.negocio_id = $1 AND anterior.id = $5
  ))
ORDER BY o.registrada_en DESC, o.id DESC
LIMIT $6::integer`;

export interface ListarMovimientosHistorialArgs {
    negocioId: string;
    jornadaId: string | null;
    tipo: string | null;
    elementoId: string | null;
    cursor: string | null;
    maximo: number;
}

export interface ListarMovimientosHistorialRow {
    operacionId: string;
    autorId: string;
    autorNombre: string;
    jornadaId: string;
    tipo: string;
    registradaEn: Date;
    motivo: string | null;
    observacion: string | null;
}

export async function listarMovimientosHistorial(client: Client, args: ListarMovimientosHistorialArgs): Promise<ListarMovimientosHistorialRow[]> {
    const result = await client.query({
        text: listarMovimientosHistorialQuery,
        values: [args.negocioId, args.jornadaId, args.tipo, args.elementoId, args.cursor, args.maximo],
        rowMode: "array"
    });
    return result.rows.map(row => {
        return {
            operacionId: row[0],
            autorId: row[1],
            autorNombre: row[2],
            jornadaId: row[3],
            tipo: row[4],
            registradaEn: row[5],
            motivo: row[6],
            observacion: row[7]
        };
    });
}

export const listarLineasHistorialQuery = `-- name: ListarLineasHistorial :many
SELECT l.operacion_id, l.elemento_id, l.unidad_id, l.saldo_anterior::text AS saldo_anterior,
       l.saldo_resultante::text AS saldo_resultante, l.variacion::text AS variacion,
       e.nombre, e.variante, u.simbolo
FROM lineas_movimiento AS l
JOIN elementos_inventario AS e ON e.negocio_id = l.negocio_id AND e.id = l.elemento_id
JOIN unidades_medida AS u ON u.negocio_id = l.negocio_id AND u.id = l.unidad_id
WHERE l.negocio_id = $1 AND l.operacion_id = ANY($2::uuid[])
ORDER BY l.operacion_id, l.elemento_id`;

export interface ListarLineasHistorialArgs {
    negocioId: string;
    operacionIds: string[];
}

export interface ListarLineasHistorialRow {
    operacionId: string;
    elementoId: string;
    unidadId: string;
    saldoAnterior: string;
    saldoResultante: string;
    variacion: string;
    nombre: string;
    variante: string | null;
    simbolo: string;
}

export async function listarLineasHistorial(client: Client, args: ListarLineasHistorialArgs): Promise<ListarLineasHistorialRow[]> {
    const result = await client.query({
        text: listarLineasHistorialQuery,
        values: [args.negocioId, args.operacionIds],
        rowMode: "array"
    });
    return result.rows.map(row => {
        return {
            operacionId: row[0],
            elementoId: row[1],
            unidadId: row[2],
            saldoAnterior: row[3],
            saldoResultante: row[4],
            variacion: row[5],
            nombre: row[6],
            variante: row[7],
            simbolo: row[8]
        };
    });
}
