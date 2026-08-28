const DEFAULT_REPRO_VIDEO_SIZE = { width: 2048, height: 1152 } as const;
const REPRO_SLOW_MOTION_MS = 1500;
const BROWSER_WINDOW_ORIGIN = { x: 0, y: 0 } as const;

export function resolveReproBrowserConfig() {
  const videoSize = {
    width: Number(process.env.QA_REPRO_VIDEO_WIDTH || DEFAULT_REPRO_VIDEO_SIZE.width),
    height: Number(process.env.QA_REPRO_VIDEO_HEIGHT || DEFAULT_REPRO_VIDEO_SIZE.height)
  };
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

  return {
    executablePath,
    launchArguments: [
      `--window-position=${BROWSER_WINDOW_ORIGIN.x},${BROWSER_WINDOW_ORIGIN.y}`,
      `--window-size=${videoSize.width},${videoSize.height}`
    ],
    slowMotionMs: REPRO_SLOW_MOTION_MS,
    useNativeVideo: process.env.QA_REPRO_USE_NATIVE_VIDEO === "1",
    videoSize
  };
}
