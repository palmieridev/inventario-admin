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

CREATE TRIGGER negocios_primera_jornada
    AFTER INSERT ON negocios
    FOR EACH ROW EXECUTE FUNCTION iniciar_primera_jornada();

-- +goose Down
-- Las jornadas creadas pueden tener operaciones confirmadas.
DROP TRIGGER negocios_primera_jornada ON negocios;
DROP FUNCTION iniciar_primera_jornada();
