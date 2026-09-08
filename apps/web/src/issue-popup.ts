export function openExistingIssue(url: string | null): boolean {
  if (!url) return false;
  window.open(url, "_blank", "noopener");
  return true;
}

export async function createIssueInPopup(
  popup: Window | null,
  createIssue: () => Promise<{ issue: { url: string } }>,
  reload: () => Promise<void>
) {
  try {
    const { issue } = await createIssue();
    if (popup) {
      popup.opener = null;
      popup.location.href = issue.url;
    } else {
      window.open(issue.url, "_blank", "noopener");
    }
    await reload();
  } catch (error) {
    popup?.close();
    throw error;
  }
}
