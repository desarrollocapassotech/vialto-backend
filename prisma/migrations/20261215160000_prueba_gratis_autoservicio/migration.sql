-- Prueba gratis por autoservicio (funnel vialto.uno/combustible).
-- Todas las columnas son nuevas, con default o nullables: las empresas existentes quedan
-- en 'ACTIVE' y no cambia nada para ellas.

-- AlterTable
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "estadoSuscripcion" TEXT NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "trialEndsAt" TIMESTAMP(3);
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "trialExtendido" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "origenAlta" TEXT;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "contactoNombre" TEXT;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "contactoEmail" TEXT;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "contactoCelular" TEXT;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "origenUtm" JSONB;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "activadoAt" TIMESTAMP(3);
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "trialMailsEnviados" TEXT[] DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "vehiculos" ADD COLUMN IF NOT EXISTS "esEjemplo" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "choferes" ADD COLUMN IF NOT EXISTS "esEjemplo" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "cargas_combustible" ADD COLUMN IF NOT EXISTS "esEjemplo" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "tenants_estadoSuscripcion_idx" ON "tenants"("estadoSuscripcion");
