-- +goose Up
-- +goose StatementBegin
CREATE FUNCTION iniciar_primera_jornada() RETURNS trigger
LANGUAGE plpgsql
SET search_path FROM CURRENT
AS $$
BEGIN
    INSERT INTO jornadas (negocio_id) VALUES (NEW.id);
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

-- Instalar el disparador primero cubre las altas que coincidan con la migración.
CREATE TRIGGER negocios_primera_jornada
    AFTER INSERT ON negocios
    FOR EACH ROW EXECUTE FUNCTION iniciar_primera_jornada();

INSERT INTO jornadas (negocio_id)
SELECT n.id
FROM negocios AS n
WHERE NOT EXISTS (SELECT 1 FROM jornadas AS j WHERE j.negocio_id = n.id);

-- +goose Down
-- Las jornadas creadas pueden tener operaciones confirmadas.
DROP TRIGGER negocios_primera_jornada ON negocios;
DROP FUNCTION iniciar_primera_jornada();
