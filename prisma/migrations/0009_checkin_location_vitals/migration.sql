-- Check-in geofence result and SpO2 / abnormal-vitals flag. Additive only: every column is nullable.
ALTER TABLE "caregiver_check_ins"
  ADD COLUMN "checkInLat" DOUBLE PRECISION,
  ADD COLUMN "checkInLng" DOUBLE PRECISION,
  ADD COLUMN "checkInDistanceM" INTEGER,
  ADD COLUMN "locationStatus" TEXT,
  ADD COLUMN "vitalsSpo2" TEXT,
  ADD COLUMN "vitalsAlert" TEXT;

-- Vitals shown to the family in Ayuxa Live.
ALTER TABLE "ayuxa_service_visits"
  ADD COLUMN "vitalsBp" TEXT,
  ADD COLUMN "vitalsPulse" TEXT,
  ADD COLUMN "vitalsTemp" TEXT,
  ADD COLUMN "vitalsSpo2" TEXT,
  ADD COLUMN "vitalsAlert" TEXT;
