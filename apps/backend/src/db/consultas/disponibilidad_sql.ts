// Código generado con pnpm db:generate.
import type { QueryArrayConfig, QueryArrayResult } from "pg";

interface Client {
    query: (config: QueryArrayConfig) => Promise<QueryArrayResult>;
}

export const listarDisponibilidadQuery = `-- name: ListarDisponibilidad :many
SELECT DISTINCT ON (d.elemento_id) d.elemento_id, d.estado, d.actualizada_en
FROM confirmaciones_disponibilidad d
JOIN elementos_inventario e ON e.negocio_id = d.negocio_id AND e.id = d.elemento_id
WHERE d.negocio_id = $1 AND e.activo
ORDER BY d.elemento_id, d.orden DESC`;

export interface ListarDisponibilidadArgs {
    negocioId: string;
}

export interface ListarDisponibilidadRow {
    elementoId: string;
    estado: string;
    actualizadaEn: Date;
}

export async function listarDisponibilidad(client: Client, args: ListarDisponibilidadArgs): Promise<ListarDisponibilidadRow[]> {
    const result = await client.query({
        text: listarDisponibilidadQuery,
        values: [args.negocioId],
        rowMode: "array"
    });
    return result.rows.map(row => {
        return {
            elementoId: row[0],
            estado: row[1],
            actualizadaEn: row[2]
        };
    });
}

export const buscarConfirmacionDisponibilidadQuery = `-- name: BuscarConfirmacionDisponibilidad :one
SELECT elemento_id, autor_id, estado, actualizada_en
FROM confirmaciones_disponibilidad
WHERE negocio_id = $1 AND clave_reintento = $2`;

export interface BuscarConfirmacionDisponibilidadArgs {
    negocioId: string;
    claveReintento: string;
}

export interface BuscarConfirmacionDisponibilidadRow {
    elementoId: string;
    autorId: string;
    estado: string;
    actualizadaEn: Date;
}

export async function buscarConfirmacionDisponibilidad(client: Client, args: BuscarConfirmacionDisponibilidadArgs): Promise<BuscarConfirmacionDisponibilidadRow | null> {
    const result = await client.query({
        text: buscarConfirmacionDisponibilidadQuery,
        values: [args.negocioId, args.claveReintento],
        rowMode: "array"
    });
    if (result.rows.length !== 1) {
        return null;
    }
    const row = result.rows[0]!;
    return {
        elementoId: row[0],
        autorId: row[1],
        estado: row[2],
        actualizadaEn: row[3]
    };
}

export const insertarConfirmacionDisponibilidadQuery = `-- name: InsertarConfirmacionDisponibilidad :one
INSERT INTO confirmaciones_disponibilidad (negocio_id, clave_reintento, elemento_id, autor_id, estado)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (negocio_id, clave_reintento) DO NOTHING
RETURNING elemento_id, estado, actualizada_en`;

export interface InsertarConfirmacionDisponibilidadArgs {
    negocioId: string;
    claveReintento: string;
    elementoId: string;
    autorId: string;
    estado: string;
}

export interface InsertarConfirmacionDisponibilidadRow {
    elementoId: string;
    estado: string;
    actualizadaEn: Date;
}

export async function insertarConfirmacionDisponibilidad(client: Client, args: InsertarConfirmacionDisponibilidadArgs): Promise<InsertarConfirmacionDisponibilidadRow | null> {
    const result = await client.query({
        text: insertarConfirmacionDisponibilidadQuery,
        values: [args.negocioId, args.claveReintento, args.elementoId, args.autorId, args.estado],
        rowMode: "array"
    });
    if (result.rows.length !== 1) {
        return null;
    }
    const row = result.rows[0]!;
    return {
        elementoId: row[0],
        estado: row[1],
        actualizadaEn: row[2]
    };
}
