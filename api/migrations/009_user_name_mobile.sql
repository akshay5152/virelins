-- 009: the name and mobile number asked for at sign-up. Accounts created before this have none.
-- The mobile number is stored only as account information: the app doesn't send SMS or log in by phone.
ALTER TABLE users ADD COLUMN name text;
ALTER TABLE users ADD COLUMN mobile text;
