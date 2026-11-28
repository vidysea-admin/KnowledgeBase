import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../api/client.js";
import { createStandingMeeting, deleteStandingMeeting, listStandingMeetings, setStandingMeetingEnabled, type StandingMeeting } from "./standing-api.js";

/**
 * D-266 R2: recurring meetings the bot has no invite for (e.g. a weekly group session at a fixed link). The bot queues one
 * capture a few minutes before each occurrence, waits at most 10 minutes to be let in, and mails the summary either way.
 * The join link is sent once on save and never shown again (the server returns only its host).
 */
export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export const DEFAULT_ZONE = "Asia/Kolkata";

export function nextOccurrenceText(m: Pick<StandingMeeting, "enabled" | "nextStart">): string {
  if (!m.enabled) return "paused";
  if (!m.nextStart) return "no upcoming occurrence";
  return `Next: ${new Date(m.nextStart).toLocaleString()}`;
}
const scheduleText = (m: StandingMeeting) => `${m.weekdays.map(d => WEEKDAYS[d]).join(", ")} ${m.time} (${m.timeZone}), ${m.lengthMinutes} min`;

function failureText(error: unknown, doing: string): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return "Only an admin (send-now scope) can manage standing meetings.";
    if (error.status === 503) return "Standing meetings are not available on this server.";
    if (error.status === 409) return "This tenant already has the maximum of 50 standing meetings.";
    if (error.status === 400) return `Refused (400).${error.message && !/^HTTP \d+$/.test(error.message) ? ` Server said: ${error.message.slice(0, 200)}` : ""}`;
  }
  return `Could not ${doing}.`;
}

export function StandingMeetingsSection({ apiKey }: { apiKey: string | null }): React.ReactElement {
  const [items, setItems] = useState<StandingMeeting[]>([]), [message, setMessage] = useState(""), [busy, setBusy] = useState(false), [loaded, setLoaded] = useState(false);
  const [title, setTitle] = useState(""), [link, setLink] = useState(""), [days, setDays] = useState<number[]>([]);
  const [time, setTime] = useState("10:00"), [zone, setZone] = useState(DEFAULT_ZONE), [length, setLength] = useState("60");
  const generation = useRef(0);

  useEffect(() => {
    const g = ++generation.current;
    setItems([]); setMessage(""); setLoaded(false);
    if (!apiKey) return;
    setBusy(true);
    void listStandingMeetings(apiKey).then(values => { if (g === generation.current) { setItems(values); setLoaded(true); } })
      .catch(error => { if (g === generation.current) setMessage(failureText(error, "read standing meetings")); })
      .finally(() => { if (g === generation.current) setBusy(false); });
    return () => { generation.current++; };
  }, [apiKey]);

  async function act(doing: string, fn: () => Promise<void>): Promise<void> {
    if (!apiKey || busy) return;
    const g = generation.current;
    setBusy(true); setMessage("");
    try { await fn(); } catch (error) { if (g === generation.current) setMessage(failureText(error, doing)); }
    finally { if (g === generation.current) setBusy(false); }
  }
  async function add(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (days.length === 0) { setMessage("Pick at least one weekday."); return; }
    const minutes = Number(length);
    await act("save the standing meeting", async () => {
      const created = await createStandingMeeting(apiKey, { title: title.trim(), meetingUrl: link.trim(), weekdays: [...days].sort((a, b) => a - b), time, timeZone: zone.trim(), lengthMinutes: minutes });
      setItems(values => [...values, created]);
      setTitle(""); setLink(""); setDays([]);
      setMessage("Saved. The bot will queue itself a few minutes before each occurrence.");
    });
  }
  const toggle = (m: StandingMeeting) => act(m.enabled ? "pause the entry" : "resume the entry", async () => {
    const next = await setStandingMeetingEnabled(apiKey, m.id, !m.enabled);
    setItems(values => values.map(v => v.id === m.id ? next : v));
  });
  const remove = (m: StandingMeeting) => {
    if (!window.confirm(`Delete the standing meeting "${m.title}"? The bot stops going to it.`)) return;
    void act("delete the entry", async () => { await deleteStandingMeeting(apiKey, m.id); setItems(values => values.filter(v => v.id !== m.id)); });
  };

  return <section className="card" aria-label="Standing meetings">
    <h2>Standing meetings</h2>
    <p>Recurring meetings the bot has no invite for, such as a weekly group session at a fixed link. Before each occurrence the bot
      queues itself, waits up to 10 minutes to be let in, records if the meeting is on, and mails a summary either way.</p>
    {message && <p role="status">{message}</p>}
    {loaded && items.length === 0 && <p>No standing meetings yet.</p>}
    <ul>
      {items.map(m => <li key={m.id}>
        <p>{m.title} — {scheduleText(m)} — {m.platform} ({m.linkHost || "link hidden"}) — {m.enabled ? "on" : "paused"}</p>
        <p>{nextOccurrenceText(m)}</p>
        <button type="button" disabled={busy || !apiKey} onClick={() => void toggle(m)}>{m.enabled ? "Pause" : "Resume"}</button>
        <button type="button" disabled={busy || !apiKey} onClick={() => remove(m)}>Delete</button>
      </li>)}
    </ul>
    <form onSubmit={e => void add(e)}>
      <label htmlFor="standing-title">Title</label>
      <input id="standing-title" type="text" value={title} maxLength={120} autoComplete="off" onChange={e => setTitle(e.target.value)} />
      <label htmlFor="standing-link">Join link</label>
      <input id="standing-link" type="url" value={link} maxLength={2048} autoComplete="off" onChange={e => setLink(e.target.value)} />
      <fieldset><legend>Weekdays</legend>
        {WEEKDAYS.map((name, day) => <label key={name}>
          <input type="checkbox" aria-label={name} checked={days.includes(day)} onChange={e => setDays(values => e.target.checked ? [...values, day] : values.filter(v => v !== day))} />{name}
        </label>)}
      </fieldset>
      <label htmlFor="standing-time">Start time</label>
      <input id="standing-time" type="time" value={time} onChange={e => setTime(e.target.value)} />
      <label htmlFor="standing-zone">Time zone</label>
      <input id="standing-zone" type="text" value={zone} maxLength={64} autoComplete="off" onChange={e => setZone(e.target.value)} />
      <label htmlFor="standing-length">Length (minutes)</label>
      <input id="standing-length" type="number" min={5} max={480} value={length} onChange={e => setLength(e.target.value)} />
      <button type="submit" disabled={busy || !apiKey}>Add standing meeting</button>
    </form>
  </section>;
}
