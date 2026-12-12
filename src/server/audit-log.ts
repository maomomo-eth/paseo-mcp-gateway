import fs from "node:fs";
import path from "node:path";
import { auditSchema, type AuditEntry } from "../shared/types";
import { atomic } from "./config-store";

export class Audit {
  private file: string;
  private entries: AuditEntry[];
  constructor(dir: string) {
    this.file = path.join(dir, "audit.json");
    this.entries = fs.existsSync(this.file)
      ? auditSchema
          .array()
          .parse(JSON.parse(fs.readFileSync(this.file, "utf8")))
          .slice(0, 100)
      : [];
  }
  recent() {
    return this.entries.slice();
  }
  record(entry: AuditEntry) {
    this.entries.unshift(entry);
    if (this.entries.length > 100) this.entries.pop();
    atomic(this.file, this.entries);
  }
}
