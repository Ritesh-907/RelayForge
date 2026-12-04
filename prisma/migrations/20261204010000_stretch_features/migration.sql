-- CreateEnum
CREATE TYPE "CircuitState" AS ENUM ('CLOSED', 'OPEN', 'HALF_OPEN');

-- AlterTable
ALTER TABLE "endpoints"
  ADD COLUMN "event_types" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "rate_limit_per_sec" INTEGER,
  ADD COLUMN "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "circuit_state" "CircuitState" NOT NULL DEFAULT 'CLOSED',
  ADD COLUMN "circuit_opened_at" TIMESTAMP(3),
  ADD COLUMN "circuit_open_until" TIMESTAMP(3),
  ADD COLUMN "auto_disable_threshold" INTEGER;
