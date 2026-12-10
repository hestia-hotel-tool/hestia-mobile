-- Back office Step 10.19 (B21): a PMS access token never outlives its
-- connection. However the row goes (pms_disconnect, a deleted connection or
-- hotel cascading), its Vault secret goes with it.

CREATE OR REPLACE FUNCTION public._pms_secret_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM vault.secrets WHERE id = OLD.secret_id;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public._pms_secret_deleted() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS pms_connection_secrets_vault_trg ON public.pms_connection_secrets;
CREATE TRIGGER pms_connection_secrets_vault_trg
  AFTER DELETE ON public.pms_connection_secrets
  FOR EACH ROW EXECUTE FUNCTION public._pms_secret_deleted();
