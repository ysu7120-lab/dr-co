import type { Handler } from "./mock.js";

const pad = (n: number) => String(n).padStart(2, "0");
/** Jira JQL 의 `updated >= "yyyy/MM/dd HH:mm"` 에서 시각을 뽑는다 */
export const jqlSince = (jql: string): number => {
  const m = /updated >= "(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})"/.exec(jql);
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!) : 0;
};

export interface Store<T> { items: T[] }

export function jiraServer(s: { issues: { key: string; summary: string; updated: string; status: string; cat: string; assignee: string; due?: string; desc?: string }[] }, cloud = true): Handler {
  return (r) => {
    if (r.path.endsWith("/myself")) return { json: { displayName: "이서연", emailAddress: "seoyeon@example.com", name: "seoyeon" } };
    if (r.path.endsWith("/search/jql") || r.path.endsWith("/search")) {
      const since = jqlSince(r.query.get("jql") ?? "");
      const hit = s.issues.filter((i) => Date.parse(i.updated) >= since);
      const fields = (i: (typeof s.issues)[number]) => ({
        summary: i.summary, status: { name: i.status, statusCategory: { key: i.cat } }, assignee: { displayName: i.assignee }, duedate: i.due ?? null, labels: [], updated: i.updated, project: { key: i.key.split("-")[0] },
        description: cloud ? { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: i.desc ?? "" }] }] } : (i.desc ?? ""),
      });
      return { json: cloud ? { issues: hit.map((i) => ({ key: i.key, fields: fields(i) })), isLast: true } : { issues: hit.map((i) => ({ key: i.key, fields: fields(i) })), total: hit.length, startAt: 0 } };
    }
    if (r.method === "POST" && /\/issue\/[A-Z]+-\d+\/comment$/.test(r.path)) return { status: 201, json: { id: "1" } };
    return undefined;
  };
}

export function githubServer(s: { issues: { repo: string; n: number; title: string; body?: string; updated: string; state?: string; assignee?: string; pr?: boolean }[]; reviews?: { repo: string; n: number; title: string; updated: string }[] }): Handler {
  return (r) => {
    if (r.path === "/user") return { json: { login: "seoyeon" } };
    if (r.path === "/issues") {
      const since = Date.parse(r.query.get("since") ?? "1970-01-01");
      const hit = s.issues.filter((i) => Date.parse(i.updated) >= since);
      return { json: hit.map((i) => ({ number: i.n, title: i.title, body: i.body ?? "", state: i.state ?? "open", html_url: `https://github.com/${i.repo}/${i.pr ? "pull" : "issues"}/${i.n}`, updated_at: i.updated, assignee: i.assignee ? { login: i.assignee } : null, labels: [{ name: "bug" }], repository: { full_name: i.repo }, ...(i.pr ? { pull_request: {} } : {}) })) };
    }
    if (r.path === "/search/issues") return { json: { items: (s.reviews ?? []).map((i) => ({ number: i.n, title: i.title, body: "", state: "open", html_url: `https://github.com/${i.repo}/pull/${i.n}`, updated_at: i.updated, repository_url: `https://api.github.com/repos/${i.repo}`, pull_request: {}, labels: [] })) } };
    const m = /^\/repos\/(.+)\/issues\/(\d+)\/comments$/.exec(r.path);
    if (m && r.method === "POST") return { status: 201, json: { id: 1 } };
    return undefined;
  };
}

export function gitlabServer(s: { issues: { id: number; iid: number; proj: string; title: string; updated: string; due?: string; state?: string; assignee?: string }[]; mrs?: { id: number; iid: number; proj: string; title: string; updated: string }[] }): Handler {
  return (r) => {
    if (r.path === "/api/v4/user") return { json: { id: 7, username: "seoyeon" } };
    const since = Date.parse(r.query.get("updated_after") ?? "1970-01-01");
    if (r.path === "/api/v4/issues") {
      const scope = r.query.get("scope");
      const hit = s.issues.filter((i) => Date.parse(i.updated) >= since && (scope === "assigned_to_me" ? i.assignee === "seoyeon" : scope === "created_by_me" ? i.assignee !== "seoyeon" && false : true));
      return { json: hit.map((i) => ({ id: i.id, iid: i.iid, project_id: 1, title: i.title, description: "", state: i.state ?? "opened", web_url: `https://gitlab.example.com/${i.proj}/-/issues/${i.iid}`, updated_at: i.updated, due_date: i.due ?? null, assignees: i.assignee ? [{ username: i.assignee }] : [], labels: [], references: { full: `${i.proj}#${i.iid}` } })) };
    }
    if (r.path === "/api/v4/merge_requests") {
      const reviewer = r.query.get("reviewer_id");
      const hit = (s.mrs ?? []).filter((i) => Date.parse(i.updated) >= since && (reviewer ? true : r.query.get("scope") === "assigned_to_me" ? false : true));
      return { json: hit.map((i) => ({ id: i.id, iid: i.iid, project_id: 1, title: i.title, description: "", state: "opened", web_url: `https://gitlab.example.com/${i.proj}/-/merge_requests/${i.iid}`, updated_at: i.updated, references: { full: `${i.proj}!${i.iid}` }, labels: [] })) };
    }
    if (r.method === "POST" && /\/notes$/.test(r.path)) return { status: 201, json: { id: 1 } };
    return undefined;
  };
}

export function chatServer(s: { spaces: { name: string; displayName: string; type?: string }[]; messages: { space: string; name: string; text: string; created: string; sender: string; mention?: boolean }[] }): Handler {
  return (r) => {
    if (r.path === "/v1/spaces") return { json: { spaces: s.spaces.map((x) => ({ name: x.name, displayName: x.displayName, spaceType: x.type ?? "SPACE" })) } };
    const m = /^\/v1\/(spaces\/[^/]+)\/messages$/.exec(r.path);
    if (m && r.method === "GET") {
      const f = /createTime > "([^"]+)"/.exec(r.query.get("filter") ?? "");
      const since = f ? Date.parse(f[1]!) : 0;
      return { json: { messages: s.messages.filter((x) => x.space === m[1] && Date.parse(x.created) > since).map((x) => ({ name: x.name, text: x.text, createTime: x.created, sender: { displayName: x.sender, type: "HUMAN" }, annotations: x.mention ? [{ type: "USER_MENTION", userMention: { type: "MENTION", user: { displayName: "서연" } } }] : [] })) } };
    }
    if (m && r.method === "POST") return { status: 200, json: { name: `${m[1]}/messages/new` } };
    return undefined;
  };
}

export function figmaServer(s: { comments: { file: string; id: string; msg: string; created: string; resolved?: string; parent?: string }[] }): Handler {
  return (r) => {
    if (r.path === "/v1/me") return { json: { handle: "seoyeon", email: "seoyeon@example.com" } };
    const m = /^\/v1\/files\/([^/]+)\/comments$/.exec(r.path);
    if (m) return { json: { comments: s.comments.filter((c) => c.file === m[1]).map((c) => ({ id: c.id, message: c.msg, created_at: c.created, resolved_at: c.resolved ?? null, parent_id: c.parent ?? "", user: { handle: "디자이너" }, client_meta: { node_id: "1:2" } })) } };
    return undefined;
  };
}
export { pad };
