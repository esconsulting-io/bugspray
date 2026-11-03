import { useEffect, useRef, useState, type ReactNode } from "react";
import { Download, RotateCcw, Play, Pause, VolumeX, Volume2, ChevronLeft, ChevronRight, Minimize2, Maximize2 } from "lucide-react";
import { formatVideoTime, nextVideoPlaybackRate, videoShortcut } from "@shared/video";
import { cn } from "./ui";
const playbackRates = [0.5, 1, 1.5, 2, 2.5, 3] as const;
type VideoFeedbackValue = "play" | "pause" | "mute" | "unmute" | `${number}x` | number;
export type VideoTimeline = { duration: number; currentTime: number; seek: (time: number) => void };
export function VideoPlayer({ artifact, downloadUrl = `${artifact.url}?download=1`, theaterMode = false, onToggleTheater, videoRef: suppliedRef, controlsRequest = 0, onTimeChange, renderTimeline }: {
  artifact: { id: string; url: string }; downloadUrl?: string; theaterMode?: boolean; onToggleTheater?: () => void;
  videoRef?: { current: HTMLVideoElement | null }; controlsRequest?: number; onTimeChange?: (time: number) => void;
  renderTimeline?: (state: VideoTimeline) => ReactNode;
}) {
  const internalRef = useRef<HTMLVideoElement | null>(null);
  const videoRef = suppliedRef ?? internalRef;
  const playerRef = useRef<HTMLDivElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const speedTriggerRef = useRef<HTMLButtonElement | null>(null);
  const controlsTimerRef = useRef<number | null>(null);
  const handledControlsRequestRef = useRef(controlsRequest);
  const resumeAfterSeekRef = useRef(false);
  const speedSliderOpenRef = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(false);
  const [controlsFadeOutDurationMs, setControlsFadeOutDurationMs] = useState(200);
  const [currentTime, setCurrentTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(0);
  const [progressHoverPercent, setProgressHoverPercent] = useState<number | null>(null);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [hasAudio, setHasAudio] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [speedSliderOpen, setSpeedSliderOpen] = useState(false);
  const [videoFeedback, setVideoFeedback] = useState<{ id: number; value: VideoFeedbackValue } | null>(null);
  const speedSliderId = `video-speed-${artifact.id}`;
  const progressHoverTime = progressHoverPercent === null ? null : videoDuration * progressHoverPercent / 100;


  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    setPlaying(false);
    setEnded(false);
    setCurrentTime(0);
    setVideoDuration(0);
    setHasAudio(false);
    let removeDurationListener: (() => void) | null = null;

    const discoverDuration = () => {
      if (video.duration !== Infinity) return;
      const originalTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const wasPaused = video.paused;
      const onDurationChange = () => {
        if (!Number.isFinite(video.duration)) return;
        removeDurationListener?.();
        removeDurationListener = null;
        try {
          video.currentTime = Math.min(originalTime, video.duration);
        } catch {
          video.currentTime = 0;
        }
        if (!wasPaused) void video.play().catch(() => undefined);
      };

      // Some recorded WebMs report Infinity until a seek forces duration discovery.
      video.addEventListener("durationchange", onDurationChange);
      removeDurationListener = () => video.removeEventListener("durationchange", onDurationChange);
      try {
        video.currentTime = Number.MAX_SAFE_INTEGER;
      } catch {
        removeDurationListener();
        removeDurationListener = null;
      }
    };

    const detectAudio = () => {
      const stream = (video as HTMLVideoElement & { captureStream?: () => MediaStream }).captureStream?.();
      setHasAudio(stream ? stream.getAudioTracks().length > 0 : true);
    };

    if (video.readyState >= 1) {
      discoverDuration();
      detectAudio();
    }
    video.addEventListener("loadedmetadata", discoverDuration);
    video.addEventListener("loadedmetadata", detectAudio);
    return () => {
      video.removeEventListener("loadedmetadata", discoverDuration);
      video.removeEventListener("loadedmetadata", detectAudio);
      removeDurationListener?.();
    };
  }, [artifact.url]);

  useEffect(() => {
    const preview = previewVideoRef.current;
    if (!preview || progressHoverTime === null) return;
    const seek = () => {
      try {
        preview.currentTime = progressHoverTime;
      } catch {
        // The next hover update retries after metadata becomes available.
      }
    };
    if (preview.readyState >= 1) seek();
    else preview.addEventListener("loadedmetadata", seek, { once: true });
    return () => preview.removeEventListener("loadedmetadata", seek);
  }, [artifact.url, progressHoverTime]);

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const updateProgress = () => {
      if (videoRef.current) setCurrentTime(videoRef.current.currentTime);
      frame = window.requestAnimationFrame(updateProgress);
    };
    frame = window.requestAnimationFrame(updateProgress);
    return () => window.cancelAnimationFrame(frame);
  }, [playing]);

  useEffect(() => {
    onTimeChange?.(currentTime);
  }, [currentTime, onTimeChange]);

  useEffect(() => {
    if (controlsRequest === handledControlsRequestRef.current) return;
    handledControlsRequestRef.current = controlsRequest;
    showControls(850, 100);
  }, [controlsRequest]);

  useEffect(() => {
    const updateFullscreen = () => setFullscreen(document.fullscreenElement === playerRef.current);
    const handleShortcut = (event: globalThis.KeyboardEvent) => {
      if (document.querySelectorAll("[data-video-player]").length > 1 && !playerRef.current?.contains(document.activeElement)) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
      const shortcut = videoShortcut(event.key);
      if (shortcut === null) return;
      event.preventDefault();
      if (shortcut === "toggle") {
        const resumedWithSpace = event.key === " " && videoRef.current?.paused && !videoRef.current.ended;
        togglePlayback();
        if (resumedWithSpace) showControls(1500);
      } else if (shortcut === "theater") onToggleTheater?.();
      else if (shortcut === "fullscreen") void toggleFullscreen();
      else if (shortcut === "mute") toggleMute();
      else seekBy(shortcut);
    };
    document.addEventListener("fullscreenchange", updateFullscreen);
    window.addEventListener("keydown", handleShortcut);
    return () => {
      document.removeEventListener("fullscreenchange", updateFullscreen);
      window.removeEventListener("keydown", handleShortcut);
      if (controlsTimerRef.current !== null) window.clearTimeout(controlsTimerRef.current);
    };
  }, []);

  function showControls(durationMs = 3000, fadeOutDurationMs = 200) {
    setControlsFadeOutDurationMs(fadeOutDurationMs);
    setControlsVisible(true);
    if (controlsTimerRef.current !== null) window.clearTimeout(controlsTimerRef.current);
    controlsTimerRef.current = window.setTimeout(() => {
      if (!speedSliderOpenRef.current) setControlsVisible(false);
    }, durationMs);
  }

  function handleSpeedSliderToggle(panel: HTMLDivElement) {
    const open = panel.matches(":popover-open");
    speedSliderOpenRef.current = open;
    setSpeedSliderOpen(open);
    if (controlsTimerRef.current !== null) window.clearTimeout(controlsTimerRef.current);
    if (open) setControlsVisible(true);
    else showControls();

    const trigger = speedTriggerRef.current;
    if (!open || !trigger) return;
    const triggerRect = trigger.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const padding = 8;
    const centeredLeft = triggerRect.left + (triggerRect.width - panelRect.width) / 2;
    panel.style.left = `${Math.min(Math.max(padding, centeredLeft), window.innerWidth - panelRect.width - padding)}px`;
    panel.style.top = `${Math.max(padding, triggerRect.top - panelRect.height - 8)}px`;
  }

  function togglePlayback() {
    const video = videoRef.current;
    if (!video) return;
    showControls();
    if (video.paused) {
      showVideoFeedback("play");
      if (video.ended || video.currentTime >= video.duration) {
        setEnded(false);
        video.currentTime = 0;
        setCurrentTime(0);
      }
      void video.play().catch(() => setPlaying(false));
    } else {
      showVideoFeedback("pause");
      video.pause();
    }
  }

  function seekTo(time: number) {
    if (videoRef.current) videoRef.current.currentTime = time;
    setEnded(false); setCurrentTime(time); showControls();
  }

  function seekBy(seconds: number) {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration)) return;
    const time = Math.min(video.duration, Math.max(0, video.currentTime + seconds));
    video.currentTime = time;
    setEnded(false);
    setCurrentTime(time);
    showVideoFeedback(seconds);
    showControls();
  }

  function startProgressSeek() {
    const video = videoRef.current;
    if (!video) return;
    resumeAfterSeekRef.current = !video.paused;
    video.pause();
  }

  function finishProgressSeek() {
    const video = videoRef.current;
    const resume = resumeAfterSeekRef.current;
    resumeAfterSeekRef.current = false;
    if (video && resume) void video.play().catch(() => setPlaying(false));
  }

  function changePlaybackRate(delta: number) {
    const video = videoRef.current;
    if (!video) return;
    const nextRate = nextVideoPlaybackRate(video.playbackRate, delta);
    video.playbackRate = nextRate;
    setPlaybackRate(nextRate);
    showVideoFeedback(`${nextRate}x`);
    showControls();
  }

  function showVideoFeedback(value: VideoFeedbackValue) {
    setVideoFeedback((current) => ({ id: (current?.id ?? 0) + 1, value }));
  }

  function toggleMute() {
    const video = videoRef.current;
    if (!video) return;
    if (video.muted || video.volume === 0) {
      video.muted = false;
      if (video.volume === 0) video.volume = 1;
    } else {
      video.muted = true;
    }
    setMuted(video.muted);
    showVideoFeedback(video.muted ? "mute" : "unmute");
    showControls();
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await playerRef.current?.requestFullscreen();
    } catch {
      // Fullscreen can be denied by the browser or host environment.
    }
  }

  const progressPercent = videoDuration ? Math.min(currentTime / videoDuration * 100, 100) : 0;
  const progressPreviewEnd = progressHoverPercent !== null && progressHoverPercent > progressPercent ? progressHoverPercent : progressPercent;
  const controlButtonClass = "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white hover:bg-white/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70";

  return (
    <div
      ref={playerRef}
      data-video-player
      tabIndex={0}
      className="relative overflow-hidden rounded-md bg-black"
      onPointerMove={() => showControls()}
      onPointerDown={() => showControls()}
      onPointerLeave={() => {
        if (controlsTimerRef.current !== null) window.clearTimeout(controlsTimerRef.current);
        if (!speedSliderOpenRef.current) setControlsVisible(false);
      }}
      onFocusCapture={() => showControls()}
      onKeyDownCapture={() => showControls()}
    >
      <video
        ref={videoRef}
        tabIndex={0}
        className={cn("aspect-video w-full bg-black", fullscreen && "h-full aspect-auto object-contain")}
        src={artifact.url}
        preload="metadata"
        playsInline
        onClick={togglePlayback}
        onDoubleClick={() => void toggleFullscreen()}
        onPlay={() => {
          setPlaying(true);
          setEnded(false);
        }}
        onPause={() => setPlaying(false)}
        onEnded={(event) => {
          setPlaying(false);
          setEnded(true);
          setCurrentTime(event.currentTarget.duration);
        }}
        onTimeUpdate={(event) => {
          setCurrentTime(event.currentTarget.currentTime);
          if (event.currentTarget.currentTime < event.currentTarget.duration) setEnded(false);
        }}
        onLoadedMetadata={(event) => setVideoDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)}
        onDurationChange={(event) => setVideoDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)}
        onVolumeChange={(event) => {
          setVolume(event.currentTarget.volume);
          setMuted(event.currentTarget.muted);
        }}
        onRateChange={(event) => setPlaybackRate(event.currentTarget.playbackRate)}
      />
      {ended && (
        <button
          type="button"
          data-video-replay
          className="absolute left-1/2 top-1/2 z-10 flex h-16 w-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white shadow-lg transition hover:bg-black/[0.65] focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          onClick={togglePlayback}
          aria-label="Replay video"
          title="Replay"
        >
          <RotateCcw className="h-7 w-7" />
        </button>
      )}
      {videoFeedback && (
        <div
          key={videoFeedback.id}
          data-video-feedback={videoFeedback.value}
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute top-1/2 z-10 -translate-y-1/2",
            typeof videoFeedback.value === "number"
              ? videoFeedback.value < 0 ? "left-[15%]" : "right-[15%]"
              : "left-1/2 -translate-x-1/2"
          )}
        >
          <div
            className="video-feedback-bubble flex h-16 min-w-16 items-center justify-center rounded-full bg-black/60 px-3 text-white shadow-lg"
            onAnimationEnd={() => setVideoFeedback(null)}
          >
            {videoFeedback.value === "play" ? <Play className="h-7 w-7 fill-current" />
              : videoFeedback.value === "pause" ? <Pause className="h-7 w-7 fill-current" />
              : videoFeedback.value === "mute" ? <VolumeX className="h-7 w-7" />
              : videoFeedback.value === "unmute" ? <Volume2 className="h-7 w-7" />
              : typeof videoFeedback.value === "number"
                ? <span className="text-sm font-semibold tabular-nums">{videoFeedback.value > 0 ? "+" : ""}{videoFeedback.value}s</span>
                : <span className="text-sm font-semibold tabular-nums">{videoFeedback.value}</span>}
          </div>
        </div>
      )}
      <div style={{ transitionDuration: `${controlsVisible ? 200 : controlsFadeOutDurationMs}ms` }} className={cn(
        "absolute inset-x-0 bottom-0 px-3 pb-3 pt-10 text-white transition-opacity",
        controlsVisible ? "opacity-100" : "pointer-events-none opacity-0"
      )}>
        <div className="video-progress-shell group relative flex h-7 items-center">
          {progressHoverTime !== null && videoDuration > 0 && (
            <div
              data-video-frame-preview
              className="pointer-events-none absolute bottom-full z-20 mb-2 w-[17rem] -translate-x-1/2 overflow-hidden rounded-md border border-white/20 bg-black shadow-xl"
              style={{ left: `clamp(8.5rem, ${progressHoverPercent ?? 0}%, calc(100% - 8.5rem))` }}
            >
              <video ref={previewVideoRef} className="aspect-video w-full object-contain" src={artifact.url} preload="metadata" muted playsInline aria-hidden="true" />
              <span className="absolute bottom-1 left-1/2 -translate-x-1/2 rounded bg-black/75 px-1.5 py-0.5 text-[10px] tabular-nums text-white">
                {formatVideoTime(progressHoverTime)}
              </span>
            </div>
          )}
          <input
            className="video-progress h-7 w-full cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70 disabled:cursor-not-allowed disabled:opacity-50"
            type="range"
            min="0"
            max={videoDuration || 0}
            step="any"
            value={videoDuration ? Math.min(currentTime, videoDuration) : 0}
            style={{
              backgroundImage: `linear-gradient(to right, #ef4444 ${progressPercent}%, #b8b8b8 ${progressPercent}%, #b8b8b8 ${progressPreviewEnd}%, #8c8b8b ${progressPreviewEnd}%)`
            }}
            disabled={!videoDuration}
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              startProgressSeek();
            }}
            onPointerUp={(event) => {
              event.currentTarget.blur();
              finishProgressSeek();
            }}
            onPointerCancel={finishProgressSeek}
            onPointerMove={(event) => {
              const bounds = event.currentTarget.getBoundingClientRect();
              setProgressHoverPercent(Math.min(100, Math.max(0, (event.clientX - bounds.left) / bounds.width * 100)));
            }}
            onPointerLeave={() => setProgressHoverPercent(null)}
            onChange={(event) => {
              const time = Number(event.target.value);
              if (videoRef.current) videoRef.current.currentTime = time;
              setEnded(false);
              setCurrentTime(time);
            }}
            aria-label="Video progress"
          />
          {renderTimeline?.({ duration: videoDuration, currentTime, seek: seekTo })}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button type="button" className={cn(controlButtonClass, "bg-black/50 hover:!bg-black/70")} onClick={togglePlayback} aria-label={playing ? "Pause video" : ended ? "Replay video" : "Play video"} title={playing ? "Pause" : ended ? "Replay" : "Play"}>
            {playing ? <Pause className="h-4 w-4" /> : ended ? <RotateCcw className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          </button>
          <span className="whitespace-nowrap rounded-full bg-black/50 px-2 py-1 text-xs tabular-nums">{formatVideoTime(currentTime)} / {formatVideoTime(videoDuration)}</span>
          <div className="ml-auto flex items-center gap-2 rounded-full bg-black/50">
            {hasAudio && <>
              <button type="button" className={controlButtonClass} onClick={toggleMute} aria-label={muted || volume === 0 ? "Unmute video" : "Mute video"} title={muted || volume === 0 ? "Unmute" : "Mute"}>
                {muted || volume === 0 ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
              </button>
              <input
                className="h-1 w-[55px] cursor-pointer accent-white focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={muted ? 0 : volume}
                onChange={(event) => {
                  const nextVolume = Number(event.target.value);
                  if (videoRef.current) {
                    videoRef.current.volume = nextVolume;
                    videoRef.current.muted = nextVolume === 0;
                  }
                  setVolume(nextVolume);
                }}
                aria-label="Video volume"
              />
            </>}
            <button
              ref={speedTriggerRef}
              type="button"
              popoverTarget={speedSliderId}
              className="inline-flex h-8 min-w-8 shrink-0 items-center justify-center rounded-full px-2 text-xs text-white outline-none hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-white/70"
              aria-label="Playback speed"
              aria-haspopup="dialog"
              aria-expanded={speedSliderOpen}
            >
              <span className="tabular-nums">{playbackRate}x</span>
            </button>
            <div
              id={speedSliderId}
              popover="auto"
              role="dialog"
              aria-label="Playback speed"
              className="fixed m-0 w-[282px] rounded-md border border-white/15 bg-slate-950 p-3 text-white shadow-xl"
              onToggle={(event) => handleSpeedSliderToggle(event.currentTarget)}
            >
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium">Playback speed</span>
                <span className="tabular-nums">{playbackRate}x</span>
              </div>
              <div className="mt-3 h-4">
                <input
                  className="h-4 w-full cursor-pointer accent-white focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                  type="range"
                  min="0.5"
                  max="3"
                  step="0.25"
                  value={playbackRate}
                  onChange={(event) => {
                    const rate = Number(event.target.value);
                    if (videoRef.current) videoRef.current.playbackRate = rate;
                    setPlaybackRate(rate);
                  }}
                  aria-label="Playback speed slider"
                />
              </div>
              <div className="relative mt-1 h-3 text-[10px] tabular-nums text-slate-400">
                {playbackRates.map((rate, index) => (
                  <span
                    key={rate}
                    className={cn("absolute", index > 0 && (index === playbackRates.length - 1 ? "-translate-x-full" : "-translate-x-1/2"))}
                    style={{ left: `${index * 100 / (playbackRates.length - 1)}%` }}
                  >
                    {rate}x
                  </span>
                ))}
              </div>
            </div>
            <a href={downloadUrl} className={controlButtonClass} aria-label="Download video" title="Download video">
              <Download className="h-4 w-4" />
            </a>
            {onToggleTheater && <button
              type="button"
              className={controlButtonClass}
              onClick={onToggleTheater}
              aria-pressed={theaterMode}
              aria-label={theaterMode ? "Exit theater mode" : "Enter theater mode"}
              title={theaterMode ? "Exit theater mode" : "Enter theater mode"}
            >
              <span className="flex h-4 w-5 shrink-0 items-center justify-center gap-0.5 rounded-[3.6px] border border-current">
                <ChevronLeft className="h-3 w-2" />
                <ChevronRight className="h-3 w-2" />
              </span>
            </button>}
            <button type="button" className={controlButtonClass} onClick={() => void toggleFullscreen()} aria-label={fullscreen ? "Exit fullscreen" : "Enter fullscreen"} title={fullscreen ? "Exit fullscreen" : "Fullscreen"}>
              {fullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
