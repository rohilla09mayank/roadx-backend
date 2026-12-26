ALTER TABLE profiles.rider_profiles
ADD COLUMN IF NOT EXISTS onboarding_completed
BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE profiles.rider_profiles
ADD COLUMN IF NOT EXISTS onboarding_completed_at
TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS rider_profiles_onboarding_idx
ON profiles.rider_profiles (onboarding_completed);