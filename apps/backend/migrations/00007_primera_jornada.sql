-- +goose Up
-- +goose StatementBegin
CREATE FUNCTION iniciar_primera_jornada() RETURNS trigger
LANGUAGE plpgsql
SET search_path FROM CURRENT
AS $$
BEGIN
    INSERT INTO jornadas (negocio_id)
    SELECT NEW.id
    WHERE NOT EXISTS (SELECT 1 FROM jornadas WHERE negocio_id = NEW.id);
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

-- Instalar el disparador primero cubre las altas que coincidan con la migración.
-- La carga de demostración puede registrar su jornada antes de la confirmación.
CREATE CONSTRAINT TRIGGER negocios_primera_jornada
    AFTER INSERT ON negocios
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION iniciar_primera_jornada();

INSERT INTO jornadas (negocio_id)
SELECT n.id
FROM negocios AS n
WHERE NOT EXISTS (SELECT 1 FROM jornadas AS j WHERE j.negocio_id = n.id);

-- +goose Down
-- Las jornadas creadas pueden tener operaciones confirmadas.
DROP TRIGGER negocios_primera_jornada ON negocios;
DROP FUNCTION iniciar_primera_jornada();
