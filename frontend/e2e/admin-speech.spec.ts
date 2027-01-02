/** Speech outside Iris Chat: the microphone for messages to agents, its setting, the setup step and files without words. */
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { installFixtures } from "./admin-fixtures";

test.use({ permissions: ["microphone"], launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

const AGENT = "11111111-1111-4111-8111-111111111111", ROOM = "20000000-0000-4000-8000-000000000001", FILE = "30000000-0000-4000-8000-000000000001";
type State = "off" | "unreachable" | "missing" | "downloading" | "ready";

async function serve(page: Page, first: State, capabilities?: string[]) {
  const server = { state: first as State, error: null as string | null, enabled: first !== "off", asked: [] as string[], sockets: [] as Array<{ ws: WebSocketRoute; sent: any[] }>, posted: [] as string[], missing: "" };
  const speech = () => ({ enabled: server.enabled, state: server.state, bytes: 1_100_000_000, done: server.state === "downloading" ? 275_000_000 : 0, error: server.error, voices: ["F1"] });
  const room = { id: ROOM, kind: "group", title: "Release team", description: "", status: "open", created_at: "2027-01-01T10:00:00Z", members: [{ id: "m1", name: "Rita", engine: "codex", session_id: null, reachable: true, role: "member" }], online_count: 1, member_count: 1, working_count: 0, unread: 0, last_activity_at: "2027-01-01T10:00:00Z" };
  await installFixtures(page, (path, body): any => {
    if (path === "/admin/auth/status" && capabilities) return { authenticated: true, enforced: true, user: { id: 1, username: "operator", roles: ["operator"] }, capabilities };
    if (path === "/admin/speech/status") return { state: server.state };
    if (path === "/admin/speech/prepare") { server.asked.push("prepare"); server.state = "downloading"; server.error = null; return speech(); }
    if (path === "/admin/speech") {
      if (body) { server.enabled = (body as { enabled: boolean }).enabled; server.state = server.enabled ? first : "off"; server.asked.push(`enabled ${server.enabled}`); }
      return speech();
    }
    if (path === "/admin/agent-messaging/chats") return { enabled: true, rooms: [room], has_more: false, next_offset: null };
    if (path === "/admin/agent-messaging/chats/read") return { room, events: server.missing ? [{ id: "e1", created_at: "2027-01-01T10:00:00Z", actor: "agent:rita", name: "Rita", content: "Listen to this", kind: "chat", attachments: [FILE] }] : [], next_before: null, pinned: [] };
    if (path === `/admin/agent-sessions/${AGENT}/messages`) { server.posted.push(JSON.stringify(body)); return { message_id: "m", status: "queued" }; }
    if (path.endsWith(`/attachments/${FILE}`)) return { id: FILE, name: "memo.m4a", mime_type: "audio/mp4", size_bytes: 5000, status: "ready", uploaded_bytes: 5000, processing: { state: "ready", frames: [], transcript_missing: server.missing } };
    return undefined;
  });
  await page.routeWebSocket("**/admin/speech/dictate", (ws) => {
    const socket = { ws, sent: [] as any[] };
    server.sockets.push(socket);
    ws.onMessage((message) => { if (typeof message === "string") socket.sent.push(JSON.parse(message)); });
  });
  return server;
}
const clean = async (page: Page, within = "body") => expect((await new AxeBuilder({ page }).include(within).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`)).toEqual([]);
const fits = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

for (const [where, url, label] of [["an agent", `/admin/agents?session=${AGENT}`, "Message this agent"], ["a room", `/admin/agents?room=${ROOM}`, "Message this conversation"]] as const)
  for (const [colorScheme, width] of [["light", 1440], ["dark", 390]] as const)
    test(`dictating to ${where} ${colorScheme} ${width}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 850 });
      const server = await serve(page, "ready");
      await page.goto(url);
      const field = page.getByRole("textbox", { name: label });
      await field.fill("Please today.");
      await page.screenshot({ path: info.outputPath("before.png") });
      await field.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(6, 6));
      await page.getByRole("button", { name: "Dictate" }).click();
      await expect.poll(() => server.sockets[0]?.sent[0]).toEqual({ type: "start", mode: "dictate" });
      const say = (event: object) => server.sockets[0]!.ws.send(JSON.stringify(event));
      say({ type: "ready" });
      await expect(page.getByText("Listening. Enter or Escape stops.")).toBeVisible();
      say({ type: "heard", text: "check the", final: false });
      await expect(field).toHaveValue("Please check the today.");
      await expect(page.getByTestId("provisional")).toHaveText("check the");
      await fits(page);
      await page.screenshot({ path: info.outputPath("dictating.png") });
      await clean(page);
      say({ type: "heard", text: "check the backup", final: true });
      await field.press("Enter");
      await expect.poll(() => server.sockets[0]!.sent.at(-1)).toEqual({ type: "finish" });
      say({ type: "finished" });
      await expect(page.getByRole("button", { name: "Dictate" })).toBeVisible();
      await expect(field).toHaveValue("Please check the backup today.");
      expect(server.posted).toEqual([]);
    });

test("the microphone stays away while speech is off, and before its download for whoever may not start it", async ({ page }) => {
  const server = await serve(page, "missing", ["agent_portal.read", "agent_portal.manage", "agent_portal.reveal_transcript", "admin.read"]);
  await page.goto(`/admin/agents?session=${AGENT}`);
  await expect(page.getByRole("textbox", { name: "Message this agent" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Dictate" })).toHaveCount(0);
  server.state = "ready";
  await page.reload();
  await expect(page.getByRole("button", { name: "Dictate" })).toBeVisible();
  server.state = "off";
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Message this agent" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Dictate" })).toHaveCount(0);
});

test("the first press offers the download, and the microphone works once it is there", async ({ page }) => {
  const server = await serve(page, "missing");
  await page.goto(`/admin/agents?session=${AGENT}`);
  await page.getByRole("button", { name: "Dictate" }).click();
  const dialog = page.getByRole("dialog", { name: "Set up speech" });
  await dialog.getByRole("button", { name: "Download" }).click();
  await expect(dialog.getByRole("progressbar")).toBeVisible();
  expect(server.sockets).toHaveLength(0);
  server.state = "ready";
  await expect(dialog.getByRole("status")).toHaveText("Speech is ready.", { timeout: 8000 });
  await dialog.getByRole("button", { name: "Close" }).first().click();
  await page.getByRole("button", { name: "Dictate" }).click();
  await expect.poll(() => server.sockets.length).toBe(1);
});

for (const [colorScheme, width] of [["light", 1440], ["dark", 390]] as const) {
  test(`the setting switches speech and downloads its models ${colorScheme} ${width}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 850 });
    const server = await serve(page, "missing");
    server.error = "The download did not match its checksum.";
    await page.goto("/admin/settings#speech");
    const row = page.locator("#speech");
    await expect(row).toContainText("The download failed: The download did not match its checksum.");
    await row.getByRole("button", { name: "Set up speech" }).click();
    await page.getByRole("dialog", { name: "Set up speech" }).getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("progressbar")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(row).toContainText("The speech models are being downloaded.");
    await expect(row.getByRole("button", { name: "Show progress" })).toBeVisible();
    await fits(page);
    await row.screenshot({ path: info.outputPath("row.png") });
    await clean(page);
    await row.getByRole("switch").click();
    await expect(row.getByRole("switch")).not.toBeChecked();
    expect(server.asked).toEqual(["prepare", "enabled false"]);
    await expect(row).not.toContainText("being downloaded");
  });

  test(`setup offers the download and goes on without it ${colorScheme} ${width}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 850 });
    const server = await serve(page, "missing");
    await page.goto("/admin/setup?step=modules");
    await page.getByRole("button", { name: "Set up speech" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Download" }).click();
    await expect(page.getByRole("progressbar")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Show progress" })).toBeVisible();
    expect(server.asked).toEqual(["prepare"]);
    await fits(page);
    await page.screenshot({ path: info.outputPath("modules.png"), fullPage: true });
    await clean(page, "main");
  });
}

test("a file without words says why", async ({ page }) => {
  const server = await serve(page, "ready");
  server.missing = "not_set_up";
  await page.goto(`/admin/agents?room=${ROOM}`);
  await expect(page.getByText("No transcript: speech was not set up.")).toBeVisible();
});
