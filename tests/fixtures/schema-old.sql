CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  email VARCHAR(100) NOT NULL,
  name TEXT,
  legacy_flag BOOLEAN
);
CREATE TABLE sessions (token TEXT PRIMARY KEY);
