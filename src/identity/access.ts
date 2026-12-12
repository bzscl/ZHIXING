import { createHash } from "node:crypto";

export type Principal = Readonly<{ project: string; subject: string; role: "member" | "reviewer" }>;
export const localUser: Principal = Object.freeze({ project: "local", subject: "local", role: "member" });
const validName = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);

export function createAccess(env = process.env) {
  const raw = env.PI_ACCESS_JSON;
  if (raw === undefined) {
    if (env.NODE_ENV === "production") throw new Error("生产环境必须配置 PI_ACCESS_JSON。");
    return { authenticate: (_authorization?: string) => localUser };
  }
  const grants = new Map<string, Principal>();
  let entries;
  try { entries = JSON.parse(raw); }
  catch { throw new Error("PI_ACCESS_JSON 必须是有效的 JSON 数组。"); }
  if (!Array.isArray(entries) || entries.length === 0) throw new Error("缺少访问授权。");
  for (const { project, subject, role, sha256 } of entries) {
    if (!validName(project) || project === "local" || !validName(subject) ||
        !["member", "reviewer"].includes(role) || typeof sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(sha256) || grants.has(sha256)) throw new Error("PI_ACCESS_JSON 授权配置无效。");
    grants.set(sha256, Object.freeze({ project, subject, role }));
  }
  for (const user of grants.values()) {
    if (user.role === "member" && !Array.from(grants.values()).some(other =>
      other.role === "reviewer" && other.project === user.project && other.subject !== user.subject)) {
      throw new Error("项目需要独立审核人 " + user.project);
    }
  }
  return {
    authenticate(authorization?: string) {
      const token = /^Bearer ([^\s]{32,256})$/i.exec(authorization ?? "")?.[1];
      return token ? grants.get(createHash("sha256").update(token).digest("hex")) : undefined;
    },
  };
}
