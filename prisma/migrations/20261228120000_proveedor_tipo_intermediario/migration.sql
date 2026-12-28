-- Agrega el tipo de proveedor "intermediario" al constraint de la tabla transportistas.
ALTER TABLE "transportistas" DROP CONSTRAINT IF EXISTS "transportistas_tipo_check";
ALTER TABLE "transportistas" ADD CONSTRAINT "transportistas_tipo_check"
  CHECK ("tipo" IN ('transportista', 'intermediario', 'taller', 'otro'));
