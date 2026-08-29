const RECORDING_ZOOM_FACTOR = 1.25;
const ZOOM_TOLERANCE = 0.01;

const applyZoomToTab = async (tabId, zoomFactor = RECORDING_ZOOM_FACTOR) => {
  await chrome.tabs.setZoomSettings(tabId, { mode: "automatic", scope: "per-tab" });
  const currentZoom = await chrome.tabs.getZoom(tabId);
  if (Math.abs(currentZoom - zoomFactor) > ZOOM_TOLERANCE) {
    await chrome.tabs.setZoom(tabId, zoomFactor);
  }
  return chrome.tabs.getZoom(tabId);
};

globalThis.bugsprayRecordingZoom = Object.freeze({
  factor: RECORDING_ZOOM_FACTOR,
  apply: async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id === undefined) throw new Error("The active recording tab is unavailable.");
    return {
      factor: RECORDING_ZOOM_FACTOR,
      reportedZoom: await applyZoomToTab(tab.id)
    };
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "loading") return;
  void applyZoomToTab(tabId).catch((error) => {
    console.error("Could not apply recording zoom during navigation.", error);
  });
});
