-- Runs once, when the local Postgres volume is first initialised (docker-compose.yml).
-- POSTGRES_DB (cctv_crm) already exists at this point; add the test and shadow databases.
CREATE DATABASE cctv_crm_test;
CREATE DATABASE cctv_crm_shadow;
