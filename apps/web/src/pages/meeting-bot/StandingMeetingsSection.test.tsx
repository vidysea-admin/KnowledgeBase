import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { StandingMeetingsSection, nextOccurrenceText } from "./StandingMeetingsSection.js";

const entry = { id: "standing-0123456789ab", title: "TOC weekly group", platform: "meet", linkHost: "meet.google.com", weekdays: [2, 4], time: "19:00",
  timeZone: "Asia/Kolkata", lengthMinutes: 60, enabled: true, createdAt: "2026-11-28T10:00:00.000Z", updatedAt: "2026-11-28T10:00:00.000Z",
  nextStart: "2026-12-01T13:30:00.000Z", nextEnd: "2026-12-01T14:30:00.000Z" };
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

test("lists entries with schedule, host only and next occurrence; never a link", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => reply({ meetings: [entry, { ...entry, id: "standing-0123456789ac", enabled: false, nextStart: undefined, nextEnd: undefined, title: "Paused one" }] })));
  render(<StandingMeetingsSection apiKey="k" />);
  const row = await screen.findByText(/TOC weekly group/);
  expect(row.textContent).toContain("Tue, Thu 19:00 (Asia/Kolkata), 60 min");
  expect(row.textContent).toContain("meet.google.com");
  expect(screen.getByText(/Paused one/).textContent).toContain("paused");
  expect(screen.getAllByText(/^Next: /)).toHaveLength(1);
  expect(document.body.textContent).not.toMatch(/https?:\/\//);
});

test("create sends exactly the form fields (weekdays as numbers, default zone Asia/Kolkata) and shows the new entry", async () => {
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => init?.method === "POST" ? reply(entry, 201) : reply({ meetings: [] }));
  vi.stubGlobal("fetch", fetcher);
  render(<StandingMeetingsSection apiKey="k" />);
  await screen.findByText("No standing meetings yet.");
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "TOC weekly group" } });
  fireEvent.change(screen.getByLabelText("Join link"), { target: { value: "https://meet.google.com/abc-defg-hij" } });
  fireEvent.click(screen.getByLabelText("Tue")); fireEvent.click(screen.getByLabelText("Thu"));
  fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "19:00" } });
  fireEvent.change(screen.getByLabelText("Length (minutes)"), { target: { value: "60" } });
  expect((screen.getByLabelText("Time zone") as HTMLInputElement).value).toBe("Asia/Kolkata");
  fireEvent.click(screen.getByRole("button", { name: "Add standing meeting" }));
  await screen.findByText(/TOC weekly group/);
  const post = fetcher.mock.calls.find(c => c[1]?.method === "POST")!;
  expect(String(post[0])).toMatch(/\/calendar\/standing-meetings$/);
  expect(JSON.parse(String(post[1]!.body))).toEqual({ title: "TOC weekly group", meetingUrl: "https://meet.google.com/abc-defg-hij", weekdays: [2, 4], time: "19:00", timeZone: "Asia/Kolkata", lengthMinutes: 60 });
  expect((screen.getByLabelText("Join link") as HTMLInputElement).value).toBe(""); // the link is cleared after a save
});

test("no weekday picked: refused in the browser, nothing sent", async () => {
  const fetcher = vi.fn(async () => reply({ meetings: [] }));
  vi.stubGlobal("fetch", fetcher);
  render(<StandingMeetingsSection apiKey="k" />);
  await screen.findByText("No standing meetings yet.");
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "x" } });
  fireEvent.change(screen.getByLabelText("Join link"), { target: { value: "https://meet.google.com/abc-defg-hij" } });
  fireEvent.click(screen.getByRole("button", { name: "Add standing meeting" }));
  await screen.findByText(/Pick at least one weekday/);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("pause, resume and delete (after confirm) call the entry's routes; cancelled confirm sends nothing", async () => {
  const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/pause")) return reply({ ...entry, enabled: false, nextStart: undefined, nextEnd: undefined });
    if (u.endsWith("/resume")) return reply(entry);
    if (init?.method === "DELETE") return reply({ id: entry.id, deleted: true });
    return reply({ meetings: [entry] });
  });
  vi.stubGlobal("fetch", fetcher);
  render(<StandingMeetingsSection apiKey="k" />);
  const item = (await screen.findByText(/TOC weekly group/)).closest("li")!;
  fireEvent.click(within(item).getByRole("button", { name: "Pause" }));
  await within(item).findByRole("button", { name: "Resume" });
  fireEvent.click(within(item).getByRole("button", { name: "Resume" }));
  await within(item).findByRole("button", { name: "Pause" });
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  fireEvent.click(within(item).getByRole("button", { name: "Delete" }));
  expect(fetcher.mock.calls.some(c => c[1]?.method === "DELETE")).toBe(false);
  fireEvent.click(within(item).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(screen.queryByText(/TOC weekly group/)).toBeNull());
  expect(confirm).toHaveBeenCalledTimes(2);
  const routes = fetcher.mock.calls.slice(1).map(c => `${c[1]?.method ?? "GET"} ${String(c[0]).replace(/^.*\/calendar/, "/calendar")}`);
  expect(routes).toEqual(["POST /calendar/standing-meetings/standing-0123456789ab/pause", "POST /calendar/standing-meetings/standing-0123456789ab/resume", "DELETE /calendar/standing-meetings/standing-0123456789ab"]);
});

test("403 says an admin is needed; 503 says it is not available; a malformed reply is refused", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => reply({ error: "forbidden" }, 403)));
  const view = render(<StandingMeetingsSection apiKey="k" />);
  await screen.findByText(/Only an admin/);
  view.unmount();
  vi.stubGlobal("fetch", vi.fn(async () => reply({ error: "standing_unavailable" }, 503)));
  const v2 = render(<StandingMeetingsSection apiKey="k" />);
  await screen.findByText(/not available on this server/);
  v2.unmount();
  vi.stubGlobal("fetch", vi.fn(async () => reply({ meetings: [{ ...entry, id: "../x", meetingUrl: "https://secret" }] })));
  render(<StandingMeetingsSection apiKey="k" />);
  await screen.findByText(/Could not read standing meetings/);
  expect(document.body.textContent).not.toContain("secret");
});

test("nextOccurrenceText: paused, none, and a local time", () => {
  expect(nextOccurrenceText({ ...entry, enabled: false })).toBe("paused");
  expect(nextOccurrenceText({ ...entry, nextStart: undefined })).toBe("no upcoming occurrence");
  expect(nextOccurrenceText(entry)).toMatch(/^Next: /);
});

test("fix cycle 1: Edit fills the form, a blank link keeps the stored one, Save changes PUTs and shows the updated entry", async () => {
  const updated = { ...entry, title: "Renamed", time: "23:00", weekdays: [2] };
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => init?.method === "PUT" ? reply(updated) : reply({ meetings: [entry] }));
  vi.stubGlobal("fetch", fetcher);
  render(<StandingMeetingsSection apiKey="k" />);
  const item = (await screen.findByText(/TOC weekly group/)).closest("li")!;
  fireEvent.click(within(item).getByRole("button", { name: "Edit" }));
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("TOC weekly group");
  expect((screen.getByLabelText("Join link") as HTMLInputElement).value).toBe("");
  expect((screen.getByLabelText("Tue") as HTMLInputElement).checked).toBe(true);
  expect((screen.getByLabelText("Start time") as HTMLInputElement).value).toBe("19:00");
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Renamed" } });
  fireEvent.click(screen.getByLabelText("Thu"));
  fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "23:00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText(/Renamed/);
  const put = fetcher.mock.calls.find(c => c[1]?.method === "PUT")!;
  expect(String(put[0])).toMatch(/\/calendar\/standing-meetings\/standing-0123456789ab$/);
  expect(JSON.parse(String(put[1]!.body))).toEqual({ title: "Renamed", weekdays: [2], time: "23:00", timeZone: "Asia/Kolkata", lengthMinutes: 60 });
  expect(screen.queryByText(/TOC weekly group/)).toBeNull();
  expect(screen.getByRole("button", { name: "Add standing meeting" })).toBeInTheDocument();
});

test("fix cycle 1: a new link typed while editing is sent; a 400 keeps the form in edit mode with the server's reason", async () => {
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => init?.method === "PUT"
    ? reply({ error: "bad_request", message: "the join link was refused: not-https" }, 400) : reply({ meetings: [entry] }));
  vi.stubGlobal("fetch", fetcher);
  render(<StandingMeetingsSection apiKey="k" />);
  const item = (await screen.findByText(/TOC weekly group/)).closest("li")!;
  fireEvent.click(within(item).getByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Join link"), { target: { value: "http://meet.google.com/abc-defg-hij" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText(/Refused \(400\)\. Server said: the join link was refused: not-https/);
  expect(JSON.parse(String(fetcher.mock.calls.find(c => c[1]?.method === "PUT")![1]!.body)).meetingUrl).toBe("http://meet.google.com/abc-defg-hij");
  expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
  expect(screen.getByText(/TOC weekly group/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
  expect(screen.getByRole("button", { name: "Add standing meeting" })).toBeInTheDocument();
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("");
});

test("fix cycle 2: a 409 edit conflict says someone else changed the entry (not the 50-entry limit)", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => init?.method === "PUT"
    ? reply({ error: "standing_edit_conflict", message: "the entry changed during the edit; reload and try again" }, 409) : reply({ meetings: [entry] })));
  render(<StandingMeetingsSection apiKey="k" />);
  const item = (await screen.findByText(/TOC weekly group/)).closest("li")!;
  fireEvent.click(within(item).getByRole("button", { name: "Edit" }));
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText(/Someone else changed this entry/);
  expect(screen.queryByText(/maximum of 50/)).toBeNull();
});
