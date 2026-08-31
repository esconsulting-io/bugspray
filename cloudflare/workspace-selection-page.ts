export type WorkspaceSelectionPageOptions = {
  action: string;
  description: string;
  error?: string;
  fieldName?: string;
  hiddenFields?: Record<string, string>;
  submitLabel?: string;
  title: string;
  value?: string;
};

export function workspaceSelectionPage(options: WorkspaceSelectionPageOptions) {
  const fieldName = options.fieldName || "workspace";
  const hiddenFields = Object.entries(options.hiddenFields || {})
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join("");
  const error = options.error
    ? `<p id="workspace-error" class="error" role="alert">${escapeHtml(options.error)}</p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(options.title)}</title>
  <style>
    :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f7f7f5; color: #181816; }
    main { box-sizing: border-box; width: min(420px, calc(100vw - 40px)); padding: 32px; border: 1px solid #deded8; border-radius: 18px; background: white; box-shadow: 0 12px 40px #0000000d; }
    h1 { margin: 0 0 10px; font-size: 24px; }
    p { margin: 0 0 24px; color: #60605a; line-height: 1.5; }
    .error { margin: -8px 0 20px; color: #b42318; font-size: 14px; }
    label { display: block; margin-bottom: 8px; font-size: 14px; font-weight: 650; }
    .workspace { display: flex; align-items: center; border: 1px solid #c9c9c1; border-radius: 10px; overflow: hidden; }
    .workspace:focus-within { border-color: #181816; box-shadow: 0 0 0 3px #d8d8d2; }
    input[type="text"] { min-width: 0; flex: 1; border: 0; padding: 12px; font: inherit; outline: none; }
    .suffix { padding-right: 12px; color: #777770; font-size: 14px; }
    button { width: 100%; margin-top: 16px; border: 0; border-radius: 10px; padding: 12px 16px; background: #181816; color: white; font: inherit; font-weight: 650; cursor: pointer; }
    button:hover { background: #343430; }
    button:focus-visible { outline: 3px solid #9b9b93; outline-offset: 2px; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(options.title)}</h1>
    <p>${escapeHtml(options.description)}</p>
    ${error}
    <form method="post" action="${escapeHtml(options.action)}">
      ${hiddenFields}
      <label for="workspace">Workspace</label>
      <div class="workspace">
        <input id="workspace" data-testid="workspace-input" type="text" name="${escapeHtml(fieldName)}" value="${escapeHtml(options.value || "")}" placeholder="your-workspace" pattern="[a-z][a-z0-9-]{1,38}[a-z0-9]" required autocomplete="organization"${options.error ? " aria-describedby=\"workspace-error\"" : ""}>
        <span class="suffix">.bugspray.io</span>
      </div>
      <button data-testid="workspace-continue" type="submit">${escapeHtml(options.submitLabel || "Continue")}</button>
    </form>
  </main>
</body>
</html>`;
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
