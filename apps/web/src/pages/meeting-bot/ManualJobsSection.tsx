import { useEffect, useRef, useState } from "react";
import { cancelManualJob, listManualJobs, type ManualJob } from "../../api/send-now.js";
import { ApiError } from "../../api/client.js";

/** Admission as the server bot reported it. "assumed": the platform shows no lobby, so being inside could not be confirmed on screen. */
export function joinedText(job: Pick<ManualJob, "joined" | "joinedAt">): string {
  const at = job.joinedAt ? ` at ${new Date(job.joinedAt).toLocaleTimeString()}` : "";
  switch (job.joined) {
    case "yes": return `joined the meeting${at}`;
    case "assumed": return `joined (assumed, no lobby seen)${at}`;
    case "no": return "no admission recorded";
    default: return "meeting admission unknown";
  }
}
/** D-265 W2: when the job was sent, reached the meeting door, was let in and ended, in the viewer's local time, plus how long the bot stood at the door. */
/** W2 review: "not admitted" only when the server measured it (joined "no") on an ended job; joined "unknown" (an older worker,
 * or a live job) makes no admission claim; "waiting N min" only while the job is launching or running. */
export function timelineText(job: Pick<ManualJob, "requestedAt" | "waitingAt" | "joinedAt" | "endedAt" | "joined" | "state">, now: number = Date.now()): string {
  const at = (iso: string) => new Date(iso).toLocaleTimeString();
  const parts = [`Sent ${at(job.requestedAt)}`];
  const admitted = (job.joined === "yes" || job.joined === "assumed") && !!job.joinedAt;
  const refused = job.joined === "no" && terminal(job) && !!job.endedAt;
  const live = job.state === "running" || job.state === "launching";
  if (job.waitingAt) {
    parts.push(`at the door ${at(job.waitingAt)}`);
    const min = (end: number) => { const m = Math.max(0, Math.round((end - Date.parse(job.waitingAt!)) / 60_000)); return m < 1 ? "less than 1 min" : `${m} min`; };
    if (admitted) parts.push(`(waited ${min(Date.parse(job.joinedAt!))} at the door)`);
    else if (refused) parts.push(`(waited ${min(Date.parse(job.endedAt!))} at the door)`);
    else if (live && !job.endedAt) parts.push(`(waiting ${min(now)} at the door)`);
  }
  if (admitted) parts.push(`admitted ${at(job.joinedAt!)}`);
  else if (job.waitingAt && refused) parts.push("not admitted");
  if (job.endedAt) parts.push(`ended ${at(job.endedAt)}`);
  return parts.join(" · ").replace(" · (", " (");
}
const terminal = (job: Pick<ManualJob, "state">) => ["cancelled", "completed", "failed"].includes(job.state);
/** Persistent server history survives navigation/reload. Cancel is intent until the owner acknowledges and exits. */
export function ManualJobsSection({ apiKey, refresh }: { apiKey: string | null; refresh: number }): React.ReactElement {
  const [jobs, setJobs] = useState<ManualJob[]>([]), [message, setMessage] = useState("");
  const [jobOwner, setJobOwner] = useState(apiKey);
  const [busy, setBusy] = useState(false), [tick, setTick] = useState(0);
  const owner = useRef({ key: apiKey, generation: 0 });
  if (owner.current.key !== apiKey) owner.current = { key: apiKey, generation: owner.current.generation + 1 };
  useEffect(() => {
    const generation = ++owner.current.generation;
    setJobOwner(apiKey); setJobs([]); setMessage(""); setBusy(false);
    if (!apiKey) return;
    setBusy(true);
    void listManualJobs(apiKey).then(values => {
      if (generation === owner.current.generation) setJobs(values);
    }).catch(error => {
      if (generation !== owner.current.generation) return;
      setMessage(error instanceof ApiError && error.status === 404
        ? "Durable manual job controls are not available on this server."
        : "Could not read manual jobs. Recorder state and meeting admission are unknown.");
    }).finally(() => { if (generation === owner.current.generation) setBusy(false); });
    return () => { owner.current.generation++; };
  }, [apiKey, refresh, tick]);
  const visibleJobs = jobOwner === apiKey ? jobs : [];
  const visibleMessage = jobOwner === apiKey ? message : "";
  async function cancel(jobId: string): Promise<void> {
    if (!apiKey || busy) return;
    const generation = owner.current.generation;
    setBusy(true); setMessage("");
    try {
      const job = await cancelManualJob(apiKey, jobId);
      if (generation !== owner.current.generation) return;
      setJobs(values => values.map(value => value.jobId === jobId ? job : value));
      setMessage(terminal(job) ? "The job is already terminal. Refresh to read its final state."
        : "Cancellation was requested. Recorder shutdown is confirmed only when the job becomes cancelled.");
    } catch {
      if (generation === owner.current.generation) setMessage("Cancellation could not be confirmed. Refresh before retrying; the recorder may still be running.");
    } finally { if (generation === owner.current.generation) setBusy(false); }
  }
  return <div aria-label="Manual bot jobs">
    <h3>Manual jobs</h3>
    <p>Recorder status and whether the bot got into the meeting are shown here. A requested cancellation can wait while the recorder starts.</p>
    <button type="button" disabled={!apiKey || busy} onClick={() => setTick(value => value + 1)}>{busy ? "Loading jobs..." : "Refresh jobs"}</button>
    {visibleMessage && <p role="status">{visibleMessage}</p>}
    {!busy && !visibleMessage && visibleJobs.length === 0 && <p>No manual jobs were returned.</p>}
    {visibleJobs.map(job => <div key={job.jobId}>
      <p>{job.platform} — {job.state} — {joinedText(job)} — {job.jobId}</p>
      <p>{timelineText(job)}</p>
      {!terminal(job) && <button type="button" disabled={busy || !apiKey || job.state === "cancel-requested" || job.state === "cancel-acknowledged"}
        onClick={() => void cancel(job.jobId)}>Cancel job</button>}
    </div>)}
  </div>;
}
