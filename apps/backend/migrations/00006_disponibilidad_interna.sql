-- +goose Up
CREATE TABLE confirmaciones_disponibilidad (
    negocio_id uuid NOT NULL,
    clave_reintento uuid NOT NULL,
    elemento_id uuid NOT NULL,
    autor_id uuid NOT NULL,
    estado text NOT NULL CHECK (estado IN ('disponible', 'agotado', 'no_ofrecido')),
    orden bigint GENERATED ALWAYS AS IDENTITY,
    actualizada_en timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (negocio_id, clave_reintento),
    FOREIGN KEY (negocio_id, elemento_id) REFERENCES elementos_inventario (negocio_id, id),
    FOREIGN KEY (negocio_id, autor_id) REFERENCES usuarios (negocio_id, id)
);

CREATE INDEX confirmaciones_disponibilidad_ultima
    ON confirmaciones_disponibilidad (negocio_id, elemento_id, orden DESC);

-- +goose Down
DROP TABLE confirmaciones_disponibilidad;
