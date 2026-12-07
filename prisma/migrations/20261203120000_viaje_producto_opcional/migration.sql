-- DropIndex
DROP INDEX IF EXISTS "viajes_productos_viajeId_productoId_key";

-- DropIndex
DROP INDEX IF EXISTS "viajes_clientes_productos_viajeClienteId_productoId_key";

-- AlterTable
ALTER TABLE "viajes_productos" ALTER COLUMN "productoId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "viajes_clientes_productos" ALTER COLUMN "productoId" DROP NOT NULL;
