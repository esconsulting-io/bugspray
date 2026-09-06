/**
 * Copies text, falling back to the legacy selection command.
 *
 * `navigator.clipboard` only exists in a secure context, so the app served over
 * plain HTTP on a LAN address — reaching a dev server from another machine —
 * has no async clipboard at all and every copy button reports failure.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied or no transient activation; try the legacy path.
  }

  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    return copied;
  } catch {
    return false;
  }
}
