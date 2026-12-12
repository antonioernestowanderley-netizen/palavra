-- A viewer can open Palavra on another device. The iPhone Home Screen app keeps its own cookies, apart from Safari, so a
-- signed-in viewer mints a one-time link (15 min) for a copy of itself. parent_id ties the copy to the original:
-- revoking the original revokes every copy.
ALTER TABLE viewers ADD COLUMN parent_id INTEGER REFERENCES viewers(id);
