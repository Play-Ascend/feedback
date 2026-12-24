// Second half of the 10-minute sync, for every open issue:
//  1. Copies new replies from the issue's Discord post onto the issue as comments.
//  2. Files the issue in the private tracker (GitHub Issues of TRACKER_REPO) once. The tracker issue
//     names this one in its body, which is how the pair is found again.
//  3. Closes the issue when its tracker issue is closed, and tells the Discord post.
// Issues closed with the Actions token fire no workflow, so step 3 notifies Discord itself.
import { discord, env, github, threadIdFrom } from "./discord.mjs";
import { notifyThread } from "./notify-lib.mjs";

const REPO = env("GITHUB_REPOSITORY");
const TRACKER_REPO = env("TRACKER_REPO");
const TRACKER_LABEL = "community-report";
const DRY_RUN = process.env.DRY_RUN === "true";
const LAST_RE = /<!-- discord-last:(\d+) -->/;
// Left on an issue once it is filed. Issues filed before the move carry the Linear one.
const FILED = "<!-- tracker-filed -->";
const FILED_RE = /<!-- (?:tracker-filed|linear:[0-9a-f-]{36}) -->/;

/** GitHub API with the token that can write issues in the tracker. The default token cannot. */
const tracker = (path, init = {}) =>
  github(`/repos/${TRACKER_REPO}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${env("TRACKER_TOKEN")}`, ...init.headers },
  });

// Tracker issue for each issue number here, read from the "[Play-Ascend/feedback#12]" link in its body.
const tracked = new Map();
for (let page = 1; ; page++) {
  const batch = await tracker(`/issues?labels=${TRACKER_LABEL}&state=all&per_page=100&page=${page}`);
  for (const t of batch) {
    const number = t.body?.match(/\[Play-Ascend\/feedback#(\d+)\]/)?.[1];
    if (number && !t.pull_request) tracked.set(Number(number), t);
  }
  if (batch.length < 100) break;
}

// A post a mod re-tags Off-topic after it was filed: close the issue (not planned) and close its
// tracker issue, silently. The post is already tagged or locked, so nothing is posted back to Discord.
const forum = await discord(`/channels/${env("DISCORD_FORUM_CHANNEL_ID")}`);
const offTopicTagId = forum.available_tags.find((t) => t.name.toLowerCase() === "off-topic")?.id;

const open = [];
for (let page = 1; ; page++) {
  const batch = await github(`/repos/${REPO}/issues?state=open&per_page=100&page=${page}`);
  open.push(...batch.filter((i) => !i.pull_request));
  if (batch.length < 100) break;
}

const clean = (body) => (body ?? "").replace(/<!--[\s\S]*?-->/g, "").trim();
let comments = 0, filed = 0, closed = 0;

for (const issue of open) {
  let body = issue.body ?? "";
  // Anyone can write a thread marker into a public issue, so only trust one that
  // points at a post in the reports forum. Other channels must never be copied here.
  const markedId = threadIdFrom(body);
  const post = markedId ? await discord(`/channels/${markedId}`).catch(() => null) : null;
  const threadId = post?.parent_id === env("DISCORD_FORUM_CHANNEL_ID") ? markedId : null;

  if (threadId && offTopicTagId) {
    if (post?.applied_tags?.includes(offTopicTagId)) {
      if (!DRY_RUN) {
        await github(`/repos/${REPO}/issues/${issue.number}`, {
          method: "PATCH",
          body: JSON.stringify({ state: "closed", state_reason: "not_planned" }),
        });
        const trackedForPost = tracked.get(issue.number);
        if (trackedForPost?.state === "open") {
          await tracker(`/issues/${trackedForPost.number}`, {
            method: "PATCH",
            body: JSON.stringify({ state: "closed", state_reason: "not_planned" }),
          }).catch((e) => console.warn(`Closed #${issue.number}, tracker issue not closed: ${e.message}`));
        }
      }
      closed++;
      console.log(`Closed #${issue.number}: post re-tagged Off-topic`);
      continue;
    }
  }

  // 1. Follow-up replies from the Discord post (people only; the bots' own lines are skipped).
  const last = body.match(LAST_RE)?.[1];
  if (threadId && last) {
    const messages = await discord(`/channels/${threadId}/messages?after=${last}&limit=100`).catch(() => []);
    const fresh = messages.filter((m) => !m.author?.bot && (m.content || m.attachments?.length)).reverse();
    for (const m of fresh) {
      const text = (m.content || "")
        .replace(/<@!?\d+>/g, "@member")
        .replace(/<@&\d+>/g, "@role")
        .replace(/<#\d+>/g, "#channel");
      const files = m.attachments?.length ? `\n\n_${m.attachments.length} attachment(s) in the Discord post._` : "";
      if (!DRY_RUN) {
        await github(`/repos/${REPO}/issues/${issue.number}/comments`, {
          method: "POST",
          body: JSON.stringify({ body: `**Added in Discord:**\n\n${text || "_(attachment only)_"}${files}` }),
        });
      }
      comments++;
    }
    const newest = messages.reduce((max, m) => (BigInt(m.id) > BigInt(max) ? m.id : max), last);
    if (newest !== last) body = body.replace(LAST_RE, `<!-- discord-last:${newest} -->`);
  }

  // 2. File in the tracker once.
  const trackerIssue = tracked.get(issue.number);
  if (!trackerIssue && FILED_RE.test(body)) {
    console.warn(`#${issue.number} was filed, but no ${TRACKER_LABEL} tracker issue names it. Not filing again.`);
  } else if (!trackerIssue) {
    const isFeature = issue.labels.some((l) => l.name === "feature");
    const products = issue.labels.map((l) => l.name).filter((n) => !["discord", "triage", "bug", "feature"].includes(n));
    const description = [
      `Community report from [Play-Ascend/feedback#${issue.number}](${issue.html_url})${threadId ? " (Discord #bug-reports)" : ""}.`,
      products.length ? `Product: ${products.join(", ")}` : null,
      "",
      clean(body),
      "",
      "_Closing this issue closes the public GitHub issue and tells the reporter on Discord._",
    ].filter((l) => l !== null).join("\n");
    if (DRY_RUN) {
      console.log(`[dry run] would file #${issue.number} in the tracker`);
    } else {
      await tracker("/issues", {
        method: "POST",
        body: JSON.stringify({
          title: issue.title,
          body: description,
          labels: [TRACKER_LABEL],
          type: isFeature ? "Feature" : "Bug",
        }),
      });
      body = `${body}\n${FILED}`;
      filed++;
      console.log(`Filed #${issue.number}`);
    }
  }

  if (!DRY_RUN && body !== (issue.body ?? "")) {
    await github(`/repos/${REPO}/issues/${issue.number}`, { method: "PATCH", body: JSON.stringify({ body }) });
  }

  // 3. Close when the tracker issue is closed.
  if (trackerIssue?.state === "closed" && !DRY_RUN) {
    const updated = await github(`/repos/${REPO}/issues/${issue.number}`, {
      method: "PATCH",
      body: JSON.stringify({
        state: "closed",
        state_reason: trackerIssue.state_reason === "completed" ? "completed" : "not_planned",
      }),
    });
    if (trackerIssue.state_reason === "duplicate") updated.state_reason = "duplicate";
    await notifyThread(updated, "closed").catch((e) => console.warn(`Closed #${issue.number}, Discord not told: ${e.message}`));
    closed++;
    console.log(`Closed #${issue.number}`);
  }
}
console.log(`Done. ${comments} follow-up comment(s), ${filed} filed in the tracker, ${closed} closed.`);
