-- The icon shown with a notification: the URL it was sent with, or else its source's icon at the time.
ALTER TABLE notifications ADD COLUMN icon TEXT;
