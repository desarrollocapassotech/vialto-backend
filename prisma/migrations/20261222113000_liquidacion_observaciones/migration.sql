-- AlterTable
ALTER TABLE "liquidaciones" ADD COLUMN IF NOT EXISTS "observaciones" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
