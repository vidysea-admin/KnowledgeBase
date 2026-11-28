import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { SendNowForm } from "./SendNowForm.js";
import { ManualJobsSection } from "./ManualJobsSection.js";

const id = "send-now-20261014100000-abcdef";
const job = { jobId: id, platform: "meet", state: "running", requestedAt: "2026-10-14T10:00:00Z", updatedAt: "2026-10-14T10:00:00Z", joined: "unknown", meetingUrl: "private-passcode", nonce: "private-nonce" };
const reply = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
test("actual mounted form opens persisted jobs and owning-key cancel consumes request intent without claiming shutdown", async () => {
  const fetcher = vi.fn(async (url, init) => String(url).endsWith("/cancel") ? reply({ ...job, state: "cancel-requested" }) : reply({ jobs: [job] }));
  vi.stubGlobal("fetch", fetcher);
  render(<SendNowForm apiKey="private-key" />);
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Manage manual jobs" }));
  await screen.findByText(`meet — running — meeting admission unknown — ${id}`);
  fireEvent.click(screen.getByRole("button", { name: "Cancel job" }));
  await screen.findByText(/Cancellation was requested/);
  expect(screen.getByText(`meet — cancel-requested — meeting admission unknown — ${id}`)).toBeInTheDocument();
  expect(fetcher.mock.calls[1]![1].headers.authorization).toBe("Bearer private-key");
  expect(JSON.parse(fetcher.mock.calls[1]![1].body)).toEqual({});
  expect(document.body.textContent).not.toContain("private-");
  expect(document.body.textContent).toContain("whether the bot got into the meeting");
});
test("changing owning key suppresses stale prior-tenant list results and refresh uses only replacement key", async () => {
  let resolve!: (value: Response) => void;
  const fetcher = vi.fn().mockReturnValueOnce(new Promise<Response>(r => { resolve = r; })).mockResolvedValue(reply({ jobs: [] }));
  vi.stubGlobal("fetch", fetcher);
  const view = render(<ManualJobsSection apiKey="old-key" refresh={0} />);
  view.rerender(<ManualJobsSection apiKey="new-key" refresh={0} />);
  await screen.findByText("No manual jobs were returned.");
  resolve(reply({ jobs: [job] })); await waitFor(() => expect(screen.queryByText(`meet — running — meeting admission unknown — ${id}`)).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Refresh jobs" }));
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  expect(fetcher.mock.calls[2]![1].headers.authorization).toBe("Bearer new-key");
});
test("joined status is shown per job: joined, assumed, no admission recorded", async () => {
  const jobs = [
    { ...job, joined: "yes", joinedAt: "2026-10-14T10:01:00Z" },
    { ...job, jobId: "send-now-20261014100000-bbbbbb", platform: "zoom", joined: "assumed" },
    { ...job, jobId: "send-now-20261014100000-cccccc", state: "failed", joined: "no" },
  ];
  vi.stubGlobal("fetch", vi.fn(async () => reply({ jobs })));
  render(<ManualJobsSection apiKey="k" refresh={0} />);
  await screen.findByText(/meet — running — joined the meeting at .* — send-now-20261014100000-abcdef/);
  expect(screen.getByText(/zoom — running — joined \(assumed, no lobby seen\) — /)).toBeInTheDocument();
  expect(screen.getByText(/meet — failed — no admission recorded — /)).toBeInTheDocument();
});
test("a joined value outside the four known ones is refused", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => reply({ jobs: [{ ...job, joined: "maybe" }] })));
  render(<ManualJobsSection apiKey="k" refresh={0} />);
  await waitFor(() => expect(screen.queryByText(/meet — running/)).toBeNull());
});
test("D-265 W2: the list shows each job's timeline as local times with how long the bot waited at the door", async () => {
  const jobs = [
    { ...job, state: "completed", joined: "yes", requestedAt: "2026-11-28T11:35:36Z", waitingAt: "2026-11-28T11:36:10Z", joinedAt: "2026-11-28T11:40:45Z", endedAt: "2026-11-28T12:30:00Z" },
    { ...job, jobId: "send-now-20261014100000-bbbbbb", state: "failed", joined: "no", requestedAt: "2026-11-28T11:35:36Z", waitingAt: "2026-11-28T11:36:00Z", endedAt: "2026-11-28T11:51:00Z" },
    { ...job, jobId: "send-now-20261014100000-cccccc", state: "queued", joined: "unknown", requestedAt: "2026-11-28T11:35:36Z", waitingAt: "junk", endedAt: 5 },
  ];
  vi.stubGlobal("fetch", vi.fn(async () => reply({ jobs })));
  render(<ManualJobsSection apiKey="k" refresh={0} />);
  const first = await screen.findByText(/^Sent \d.*at the door \d.*admitted \d.*ended \d/);
  expect(first.textContent).toContain("waited 5 min at the door");
  const second = screen.getByText(/waited 15 min at the door/);
  expect(second.textContent).toContain("not admitted"); expect(second.textContent).toMatch(/ended \d/);
  // a malformed stamp is dropped (the job shows only when it was sent); the main line is unchanged
  expect(screen.getAllByText(/^Sent /)).toHaveLength(3);
  expect(screen.getByText(`meet — queued — meeting admission unknown — send-now-20261014100000-cccccc`)).toBeInTheDocument();
  expect(document.body.textContent).not.toContain("private-");
});
test("W2 review: 'not admitted' only for joined no on a terminal job; joined unknown makes no wait or admission claim; 'waiting' only while running/launching", async () => {
  const { timelineText } = await import("./ManualJobsSection.js");
  const base = { requestedAt: "2026-11-28T11:35:36Z", waitingAt: "2026-11-28T11:36:00Z" };
  const now = Date.parse("2026-11-28T11:46:00Z");
  // A terminal job from an older worker: admission was never measured.
  const oldRow = timelineText({ ...base, state: "completed", joined: "unknown", endedAt: "2026-11-28T11:51:00Z" }, now);
  expect(oldRow).not.toContain("not admitted"); expect(oldRow).not.toMatch(/wait/); expect(oldRow).toMatch(/ended \d/);
  // Live and waiting: "waiting N min".
  expect(timelineText({ ...base, state: "running", joined: "unknown" }, now)).toContain("(waiting 10 min at the door)");
  expect(timelineText({ ...base, state: "launching", joined: "unknown" }, now)).toContain("(waiting 10 min at the door)");
  // Owner silent or cancel pending: no live wait claim, no admission claim.
  for (const state of ["unknown", "cancel-requested", "cancel-acknowledged"] as const) {
    const text = timelineText({ ...base, state, joined: "unknown" }, now);
    expect(text, state).not.toMatch(/wait|admitted/);
  }
  // joined "no" but the row is not terminal (cannot happen from the API, defensive): no "not admitted".
  expect(timelineText({ ...base, state: "running", joined: "no", endedAt: "2026-11-28T11:51:00Z" }, now)).not.toContain("not admitted");
  expect(timelineText({ ...base, state: "failed", joined: "no", endedAt: "2026-11-28T11:51:00Z" }, now)).toContain("(waited 15 min at the door) · not admitted");
});
