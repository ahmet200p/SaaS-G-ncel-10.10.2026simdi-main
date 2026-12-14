const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const fs = require('fs');
const path = require('path');
const net = require('net');

function isPortOpen(port = 5432, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    socket.setTimeout(500);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

let activeServer = null;
let activeDb = null;

async function startServer() {
  const isOpen = await isPortOpen(5432);
  if (isOpen) {
    return { alreadyRunning: true };
  }

  const dbDir = path.join(__dirname, 'prisma', 'pgdata');
  activeDb = new PGlite(dbDir);

  const migrationFile = path.join(__dirname, 'prisma', 'migrations', '20261014180000_init_postgres', 'migration.sql');
  if (fs.existsSync(migrationFile)) {
    try {
      const sql = fs.readFileSync(migrationFile, 'utf8');
      await activeDb.exec(sql);
    } catch (e) {
      // Tablolar zaten mevcutsa hatayı yut
    }
  }

  try {
    await activeDb.exec(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'Role') THEN
          CREATE TYPE "Role" AS ENUM ('ADMIN', 'BAYI', 'MUSTERI', 'SUPER_ADMIN', 'TENANT_ADMIN', 'CUSTOMER');
        END IF;
      END$$;
    `);
    for (const rVal of ['ADMIN', 'BAYI', 'MUSTERI', 'SUPER_ADMIN', 'TENANT_ADMIN', 'CUSTOMER']) {
      try {
        await activeDb.exec(`ALTER TYPE "Role" ADD VALUE IF NOT EXISTS '${rVal}';`);
      } catch (_) {}
    }
    await activeDb.exec(`
      DO $$
      DECLARE
        col_udt TEXT;
      BEGIN
        SELECT udt_name INTO col_udt
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'User' AND column_name = 'role';

        IF col_udt IS NOT NULL AND col_udt <> 'Role' THEN
          UPDATE "User" SET "role" = UPPER(TRIM("role"::text)) WHERE "role" IS NOT NULL;
          UPDATE "User" SET "role" = 'MUSTERI'
          WHERE "role" IS NULL
             OR "role"::text NOT IN ('ADMIN', 'BAYI', 'MUSTERI', 'SUPER_ADMIN', 'TENANT_ADMIN', 'CUSTOMER');
          ALTER TABLE "User" ALTER COLUMN "role" DROP DEFAULT;
          ALTER TABLE "User" ALTER COLUMN "role" TYPE "Role" USING ("role"::text::"Role");
          ALTER TABLE "User" ALTER COLUMN "role" SET DEFAULT 'MUSTERI'::"Role";
        END IF;
      END$$;
      ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "customDomain" TEXT;
      ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "apiKeyHash" TEXT;
      ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "status" TEXT DEFAULT 'PENDING';
      ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "status" TEXT DEFAULT 'PENDING';
      ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "bayiId" TEXT;
      ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "rootOEM" TEXT;
      ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "originalOEMs" JSONB;
      ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "referenceCodes" JSONB;
      ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "technicalSpecs" JSONB;
      ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "schemaSourceCode" TEXT;
      ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "crossReferences" JSONB;
      ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "compatibleVehicles" JSONB;
      ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "attributes" JSONB;
      ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "diagramUrl" TEXT;
      ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "diagrams" JSONB;
      CREATE INDEX IF NOT EXISTS "Product_rootOEM_idx" ON "Product"("rootOEM");
      CREATE INDEX IF NOT EXISTS "Product_bayiId_idx" ON "Product"("bayiId");
      ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "musteriId" TEXT;
      CREATE INDEX IF NOT EXISTS "Order_musteriId_idx" ON "Order"("musteriId");
      CREATE TABLE IF NOT EXISTS "PartCrossReference" (
        "id" TEXT NOT NULL,
        "code" TEXT NOT NULL,
        "normalizedCode" TEXT NOT NULL,
        "brand" TEXT,
        "rootOEM" TEXT NOT NULL,
        "isOEM" BOOLEAN NOT NULL DEFAULT false,
        "productId" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "PartCrossReference_pkey" PRIMARY KEY ("id")
      );
      CREATE UNIQUE INDEX IF NOT EXISTS "PartCrossReference_normalizedCode_rootOEM_key" ON "PartCrossReference"("normalizedCode", "rootOEM");
      CREATE INDEX IF NOT EXISTS "PartCrossReference_normalizedCode_idx" ON "PartCrossReference"("normalizedCode");
      CREATE INDEX IF NOT EXISTS "PartCrossReference_rootOEM_idx" ON "PartCrossReference"("rootOEM");
      CREATE INDEX IF NOT EXISTS "PartCrossReference_productId_idx" ON "PartCrossReference"("productId");
      ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "vin" TEXT;
      CREATE INDEX IF NOT EXISTS "Order_vin_idx" ON "Order"("vin");
      CREATE TABLE IF NOT EXISTS "GarageVehicle" (
        "id" TEXT NOT NULL,
        "userId" TEXT NOT NULL,
        "vin" TEXT NOT NULL,
        "plate" TEXT,
        "customerName" TEXT,
        "lastServiceDate" TIMESTAMP(3),
        "vehicleBrand" TEXT,
        "model" TEXT,
        "notes" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "GarageVehicle_pkey" PRIMARY KEY ("id"),
        CONSTRAINT "GarageVehicle_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
      );
      CREATE INDEX IF NOT EXISTS "GarageVehicle_userId_idx" ON "GarageVehicle"("userId");
      CREATE INDEX IF NOT EXISTS "GarageVehicle_vin_idx" ON "GarageVehicle"("vin");
      CREATE TABLE IF NOT EXISTS "NoHitLog" (
        "id" TEXT NOT NULL,
        "searchTerm" TEXT NOT NULL,
        "searchType" TEXT NOT NULL,
        "userId" TEXT,
        "tenantId" TEXT,
        "metadata" JSONB,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "NoHitLog_pkey" PRIMARY KEY ("id")
      );
      CREATE INDEX IF NOT EXISTS "NoHitLog_searchTerm_idx" ON "NoHitLog"("searchTerm");
      CREATE INDEX IF NOT EXISTS "NoHitLog_searchType_idx" ON "NoHitLog"("searchType");
      CREATE INDEX IF NOT EXISTS "NoHitLog_userId_idx" ON "NoHitLog"("userId");
      CREATE INDEX IF NOT EXISTS "NoHitLog_tenantId_idx" ON "NoHitLog"("tenantId");
      CREATE TABLE IF NOT EXISTS "CustomerQuote" (
        "id" TEXT NOT NULL,
        "userId" TEXT,
        "tenantId" TEXT,
        "customerName" TEXT NOT NULL,
        "customerPhone" TEXT,
        "totalPrice" DOUBLE PRECISION NOT NULL,
        "items" JSONB NOT NULL,
        "notes" TEXT,
        "status" TEXT NOT NULL DEFAULT 'ACTIVE',
        "validUntil" TIMESTAMP(3),
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "CustomerQuote_pkey" PRIMARY KEY ("id")
      );
      CREATE INDEX IF NOT EXISTS "CustomerQuote_userId_idx" ON "CustomerQuote"("userId");
      CREATE INDEX IF NOT EXISTS "CustomerQuote_tenantId_idx" ON "CustomerQuote"("tenantId");
      CREATE INDEX IF NOT EXISTS "CustomerQuote_customerName_idx" ON "CustomerQuote"("customerName");
      ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "odooPartnerId" INTEGER;
      ALTER TABLE "CustomerProfile" ADD COLUMN IF NOT EXISTS "odooPartnerId" INTEGER;
      ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "odooProductId" INTEGER;
      ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "odooOrderId" INTEGER;
      ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "odooSyncStatus" TEXT;
      ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "odooSyncError" TEXT;
    `);
  } catch (e) {}

  activeServer = new PGLiteSocketServer({
    db: activeDb,
    port: 5432,
    host: '127.0.0.1',
    maxConnections: 100
  });
  await activeServer.start();
  console.log('🐘 Local PostgreSQL Server running on 127.0.0.1:5432');

  const shutdown = async () => {
    if (activeServer) {
      await activeServer.stop();
      activeServer = null;
    }
    if (activeDb) {
      await activeDb.close();
      activeDb = null;
    }
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { alreadyRunning: false, server: activeServer, db: activeDb };
}

if (require.main === module) {
  startServer().catch(console.error);
}

module.exports = { startServer, isPortOpen };
