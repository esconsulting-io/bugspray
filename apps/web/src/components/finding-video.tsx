import type { Artifact, ReproStepTiming } from "@shared/types";
import { activeReproStepIndex, formatVideoTime } from "@shared/video";
import { useEffect, useState } from "react";
import { VideoPlayer } from "./video-player";
import { cn } from "./ui";

const MILLISECONDS_PER_SECOND = 1000;

export function FindingVideo({ artifact, downloadArtifact, theaterMode, onToggleTheater, videoRef, stepTimings, controlsRequest, onActiveStepChange }: {
  artifact: Artifact; downloadArtifact: Artifact; theaterMode: boolean; onToggleTheater: () => void;
  videoRef: { current: HTMLVideoElement | null }; stepTimings: ReproStepTiming[]; controlsRequest: number;
  onActiveStepChange: (index: number | null) => void;
}) {
  const [currentTime, setCurrentTime] = useState(0);
  const activeStepIndex = activeReproStepIndex(stepTimings, currentTime);
  useEffect(() => { onActiveStepChange(activeStepIndex); }, [activeStepIndex, onActiveStepChange]);
  return <VideoPlayer artifact={artifact} downloadUrl={`${downloadArtifact.url}?download=1`} theaterMode={theaterMode}
    onToggleTheater={onToggleTheater} videoRef={videoRef} controlsRequest={controlsRequest} onTimeChange={setCurrentTime}
    renderTimeline={({ duration: videoDuration, currentTime, seek }) => <>
          {videoDuration > 0 && stepTimings.map((timing) => {
            const time = timing.startMs / MILLISECONDS_PER_SECOND;
            const percent = Math.min(100, Math.max(0, time / videoDuration * 100));
            const reached = timing.startMs <= currentTime * MILLISECONDS_PER_SECOND;
            return (
              <button
                key={timing.index}
                type="button"
                data-repro-step-marker={timing.index}
                className="group/marker absolute top-1/2 z-10 flex h-7 w-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
                style={{ left: `clamp(0.875rem, ${percent}%, calc(100% - 0.875rem))` }}
                onClick={() => {
                  seek(time);
                }}
                aria-label={`Jump to repro step ${timing.index} at ${formatVideoTime(time)}`}
                aria-current={activeStepIndex === timing.index ? "step" : undefined}
                title={`Repro step ${timing.index} · ${formatVideoTime(time)}`}
              >
                <span
                  data-repro-step-tooltip={timing.index}
                  className={cn(
                  "pointer-events-none absolute bottom-full mb-1 whitespace-nowrap rounded-md border border-white/15 bg-slate-950/95 px-2 py-1 text-[10px] font-medium text-white opacity-0 shadow-lg transition duration-150 group-hover/marker:-translate-y-0.5 group-hover/marker:opacity-100 group-focus-visible/marker:-translate-y-0.5 group-focus-visible/marker:opacity-100",
                  percent < 8 ? "left-0" : percent > 92 ? "right-0" : "left-1/2 -translate-x-1/2"
                )} aria-hidden="true">
                  Step {timing.index} <span className="ml-1 font-mono text-slate-300">{formatVideoTime(time)}</span>
                </span>
                <span className={cn(
                  "inline-flex h-1 rounded-[1px] shadow-[0_0_0_1px_rgba(0,0,0,0.4)] transition-all group-hover:h-2",
                  activeStepIndex === timing.index
                    ? "w-1.5 bg-white ring-1 ring-red-500 group-hover:w-2"
                    : reached ? "w-1.5 bg-white group-hover:w-2" : "w-1 bg-red-500"
                )} aria-hidden="true" />
              </button>
            );
          })}
    </>} />;
}

