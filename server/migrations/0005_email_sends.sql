-- The emails sent through AgentMail each day, to stay under its daily limit. Kept apart from
-- `deliveries` because tests count too, and a delivery's room is taken before it is sent.
CREATE TABLE email_sends (
    delivery_id TEXT NOT NULL,
    day         INTEGER NOT NULL,   -- days since 1970-01-01, UTC
    target_id   TEXT NOT NULL,
    account     TEXT NOT NULL,      -- SHA-256 of the API key, since targets with one key share a limit
    emails      INTEGER NOT NULL,   -- one per recipient, as AgentMail counts them
    PRIMARY KEY (delivery_id, day)
);
CREATE INDEX email_sends_day ON email_sends (day);
