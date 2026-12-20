import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("C:/Users/Administrator/AppData/Local/Temp/pi-browser-Y2Fh7T/data/control.db");
const rows = db.prepare(`SELECT t.id, t.state, t.failure_reason, k.title FROM tasks t JOIN work_items k ON k.id = (SELECT item_id FROM work_item_tickets WHERE ticket_id=t.id) WHERE t.state='FAILED' LIMIT 5`).all();
for (const row of rows) {
  const events = db.prepare("SELECT type, message, created_at FROM task_events WHERE ticket_id=? ORDER BY seq DESC LIMIT 5").all(row.id);
  console.log(row.id, "|", row.title, "|", row.state, "|", row.failure_reason);
  for (const e of events) console.log("   ", e.created_at, e.type, (e.message || "").slice(0, 120));
}
