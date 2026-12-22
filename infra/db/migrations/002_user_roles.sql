ALTER TABLE identity.users
ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'rider';

ALTER TABLE identity.users
ADD CONSTRAINT users_role_check
CHECK (role IN ('rider', 'organiser', 'admin'));
