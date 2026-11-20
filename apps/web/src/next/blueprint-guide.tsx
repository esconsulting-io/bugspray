import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { BLUEPRINTS_PATH, blueprintCrumbs } from "./blueprint-common";
import { ShellHeader, secondaryText } from "./shared";

type Actor = "Andy" | "Agent" | "Bugspray";
const actorStyle: Record<Actor, string> = {
  Andy: "bg-white text-[#171717]",
  Agent: "bg-[#dbeafe] text-[#1e40af]",
  Bugspray: "bg-[#171717] text-[#fafafa]"
};
const actorName: Record<Actor, string> = { Andy: "Product", Agent: "Agent", Bugspray: "Bugspray" };

const loop: Array<{ actor: Actor; title: string; body: string }> = [
  { actor: "Andy", title: "Publishes a blueprint", body: "Good and bad examples plus a checklist, written in plain words." },
  { actor: "Agent", title: "Picks the one that fits", body: "Before building a screen, it asks Bugspray which blueprint matches the job." },
  { actor: "Agent", title: "Builds the screen", body: "Following the examples and checklist, then sends screenshots of what it built." },
  { actor: "Bugspray", title: "Checks it", body: "Each checklist point passes, needs a fix, or couldn't be told. The agent fixes and re-checks." },
  { actor: "Andy", title: "Sees the results, improves it", body: "Every check shows up on the blueprint. A mistake that keeps happening becomes a new example or checklist point." }
];

const starts: Array<{ where: string; action: string; primary?: boolean; body: string }> = [
  { where: "Blueprints library", action: "New blueprint", primary: true, body: "Starts a blank draft. First question: what kind of page is this?" },
  { where: "A blueprint's page", action: "Edit", body: "Opens a draft on top of the live version. Agents don't see anything until it's published." },
  { where: "A blueprint's page", action: "Make a specific version", body: "A new draft that inherits everything from the parent. You only add what's different." },
  { where: "A check result", action: "Use as a “Not this” example", body: "Takes the agent's screenshot of a real mistake and drops it into the blueprint's draft." },
  { where: "A check result", action: "This point is wrong", body: "When a check fails for the wrong reason, open that checklist point in a draft and fix the wording." },
  { where: "An agent, while building", action: "Suggest a blueprint", body: "When nothing fits, the agent can propose one. It arrives as a draft waiting for review." }
];

/** E0: how agents use blueprints, and every place editing starts. */
export function BlueprintGuidePage() {
  return (
    <div className="flex flex-col gap-14 px-7 pb-12 pt-9">
      <ShellHeader crumbs={blueprintCrumbs([{ label: "How agents use these" }])} />
      <header className="flex max-w-[760px] flex-col gap-3">
        <p className={`text-xs font-medium uppercase tracking-[0.06em] ${secondaryText}`}>Blueprints · the loop</p>
        <acorn-heading size="2xl"><h1 className="tracking-[-0.02em]">A blueprint is used while an agent is building a screen</h1></acorn-heading>
        <p className="text-base leading-6 text-[#404040]">Product writes it once. Every time an agent builds or changes a screen, it picks the blueprint that fits, follows it, and gets checked against it before the work is handed off.</p>
      </header>

      <ol aria-label="How a blueprint is used" className="grid grid-cols-1 gap-3 md:grid-cols-[repeat(5,minmax(0,1fr))]">
        {loop.map((step, index) => (
          <li key={step.title} className="relative flex">
            <div className={`flex w-full flex-col gap-2.5 rounded-lg p-5 ${index === loop.length - 1 ? "border border-[#e5e5e5] bg-white" : "bg-[#f4f4f5]"}`}>
              <div className="flex items-center justify-between">
                <span className="bugspray-next-mono text-xs text-[#6b6b6b]">{String(index + 1).padStart(2, "0")}</span>
                <span className={`inline-flex h-[22px] items-center rounded-md px-2 text-xs font-medium ${actorStyle[step.actor]} ${step.actor === "Andy" && index === loop.length - 1 ? "bg-[#f4f4f5]" : ""}`}>{actorName[step.actor]}</span>
              </div>
              <h2 className="text-[15px] font-semibold leading-5">{step.title}</h2>
              <p className="text-[13px] leading-[19px] text-[#404040]">{step.body}</p>
            </div>
            {index < loop.length - 1 && <ArrowRight aria-hidden="true" className="absolute -right-[11px] top-1/2 z-10 hidden h-3.5 w-3.5 -translate-y-1/2 text-[#a3a3a3] md:block" />}
          </li>
        ))}
      </ol>

      <section aria-labelledby="editing-starts" className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 id="editing-starts" className="text-xl font-semibold leading-7">Where creating and editing starts</h2>
          <p className={`text-[13px] leading-[18px] ${secondaryText}`}>Every path lands in the same place: a draft. Agents keep using the published version until the draft is published.</p>
        </div>
        <ul className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {starts.map((start) => (
            <li key={start.action} className="flex flex-col items-start gap-3 rounded-lg border border-[#e5e5e5] p-5">
              <span className={`text-xs ${secondaryText}`}>{start.where}</span>
              <span className={`inline-flex h-7 items-center rounded-md px-2.5 text-xs font-medium ${start.primary ? "bg-[#171717] text-[#fafafa]" : "border border-[#e0e0e0]"}`}>{start.action}</span>
              <p className="text-sm leading-5 text-[#404040]">{start.body}</p>
            </li>
          ))}
        </ul>
      </section>

      <p><Link to={BLUEPRINTS_PATH} className="text-sm font-medium text-[#2563eb] hover:underline">Back to the blueprints library</Link></p>
    </div>
  );
}
