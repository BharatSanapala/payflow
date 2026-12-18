-- One PostgreSQL server, one database and one user per service.
-- (Each service only gets access to its own data.)
CREATE USER auth_user WITH PASSWORD 'auth_pass';
CREATE USER accounts_user WITH PASSWORD 'accounts_pass';
CREATE USER payments_user WITH PASSWORD 'payments_pass';
CREATE DATABASE auth_db OWNER auth_user;
CREATE DATABASE accounts_db OWNER accounts_user;
CREATE DATABASE payments_db OWNER payments_user;
