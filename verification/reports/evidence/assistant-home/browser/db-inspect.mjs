import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("C:/Users/Administrator/AppData/Local/Temp/pi-browser-Y2Fh7T/data/control.db");
const items = db.prepare("SELECT id, title, owner_actor, project_id FROM work_items ORDER BY created_at").all();
for (const item of items) {
  const tickets = db.prepare("SELECT t.ticket_id, t.role, t.step_id, t.attempt, k.state FROM work_item_tickets t JOIN tasks k ON k.id=t.ticket_id WHERE t.item_id=?").all(item.id);
  const rev = db.prepare("SELECT revision, plan_id FROM work_item_revisions WHERE item_id=? ORDER BY revision DESC LIMIT 1").get(item.id);
  console.log(item.title, "|", item.project_id, "|", item.owner_actor, "| rev", rev?.revision, "| tickets:", JSON.stringify(tickets));
}
