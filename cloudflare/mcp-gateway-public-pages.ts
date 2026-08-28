import { escapeHtml } from "../apps/shared/html.js";

const publicPages: Readonly<Record<string, string>> = {
  "/": publicPage(
    "Bugspray",
    "Product bugs, reproduced before they are reported",
    `<p class="lede">Connect ChatGPT or Codex to your Bugspray workspace. The agent checks for duplicate findings, tests authorized apps in an isolated browser, and submits a report only after a Playwright repro confirms the bug.</p>
    <div class="connection">
      <strong>MCP server</strong>
      <code>https://mcp.bugspray.io/mcp</code>
    </div>
    <h2>Connect Bugspray</h2>
    <ol>
      <li>Add Bugspray from the Plugins Directory.</li>
      <li>Sign in and choose a workspace.</li>
      <li>Review the requested access and approve the connection.</li>
    </ol>
    <p>The connection can use only the workspace and member account you approve. Bugspray checks your current membership and role on every plugin request.</p>`
  ),
  "/support": publicPage(
    "Bugspray support",
    "Connection and reporting help",
    `<h2>Connection help</h2>
    <ol>
      <li>Confirm that you can sign in to the Bugspray workspace.</li>
      <li>Remove the failed Bugspray connection from ChatGPT or Codex.</li>
      <li>Add Bugspray again and choose the intended workspace.</li>
    </ol>
    <p>A connection can access only the workspace selected during sign-in. If you cannot open that workspace, ask its Bugspray owner to confirm your membership and role.</p>
    <h2>Report a Bugspray problem</h2>
    <p>With the plugin connected, ask the agent to report feedback to Bugspray. The agent will use <code>submit_feedback</code> and return a feedback ID. Ask it to check that ID with <code>get_feedback</code> for updates.</p>
    <p>Do not include passwords, cookies, access tokens, private keys, or unrelated customer data in support feedback.</p>
    <h2>Service check</h2>
    <p>The <a href="/health">health endpoint</a> confirms that the public gateway is responding. It does not check a workspace or target app.</p>`
  ),
  "/privacy": publicPage(
    "Bugspray privacy notice",
    "Effective August 28, 2026",
    `<p class="lede">This notice explains the data Bugspray handles for the service and its ChatGPT and Codex plugin. The publisher named in the Plugins Directory operates the service and is responsible for this notice.</p>
    <h2>Data Bugspray processes</h2>
    <ul>
      <li>Account and workspace data, such as your name, email address, membership, role, and authorized workspace.</li>
      <li>Plugin activity, such as tool names, arguments, status, timing, and identifiers used to diagnose requests.</li>
      <li>Submitted findings and validation evidence, which may include descriptions, URLs, tags, repro steps, Playwright scripts, screenshots, video, traces, and limited console or network details.</li>
      <li>Authentication profile and integration settings. Bugspray encrypts saved browser state and dedicated test-account credentials. Discovery tools do not return cookies or credentials.</li>
    </ul>
    <h2>How the data is used</h2>
    <p>Bugspray uses this data to sign members in, keep workspaces separate, manage findings, run requested browser tests, retain evidence, support integrations, prevent abuse, and diagnose service failures. Bugspray stores one-way hashes of OAuth access and refresh tokens instead of the raw tokens.</p>
    <h2>Sharing and external systems</h2>
    <p>When you use the plugin, ChatGPT or Codex sends the tool requests you approve and receives the resulting Bugspray data under OpenAI's terms and privacy practices. Browser tests may connect to the target app and to infrastructure providers that run Bugspray. Issue trackers and other connected services receive data only when an authorized workflow sends it.</p>
    <h2>Workspace access</h2>
    <p>Each plugin connection belongs to one Bugspray workspace. Bugspray checks your current membership and role on every request. It ignores tenant headers supplied by the caller. Workspace owners control member access, authentication profiles, integrations, and finding visibility.</p>
    <h2>Retention and deletion</h2>
    <p>Bugspray keeps findings, evidence, settings, and audit records for as long as the workspace, a contract, security needs, or legal obligations require them. Hosted repro logs expire after 30 days. Discovery sessions expire after 15 idle minutes or two hours total. Bugspray may save validated browser state for the workspace. A verified workspace owner must authorize offboarding or deletion.</p>
    <h2>Your choices</h2>
    <p>You can revoke the plugin connection in ChatGPT or Codex. A Bugspray workspace owner can remove members, revoke service credentials, manage integrations, and request a workspace export or deletion through Bugspray support. Connected users can report privacy or support concerns with <code>submit_feedback</code>. Do not include secrets.</p>
    <h2>Changes</h2>
    <p>Bugspray may update this notice as the service changes. A material update will use a new effective date on this page.</p>`
  ),
  "/terms": publicPage(
    "Bugspray terms of service",
    "Effective August 28, 2026",
    `<p class="lede">These terms cover Bugspray and its ChatGPT and Codex plugin. The verified publisher named in the Plugins Directory provides the service.</p>
    <h2>Authorized use</h2>
    <p>Use Bugspray only with workspaces and target apps you are authorized to access and test. You are responsible for the prompts, URLs, test accounts, scripts, and actions you provide, including changes an agent or browser workflow makes in a target app.</p>
    <h2>Accounts and connections</h2>
    <p>Keep account access secure, review the workspace and permissions shown during OAuth, and revoke connections you no longer use. Workspace owners are responsible for membership, roles, authentication profiles, connected services, and the authority of people acting for the workspace.</p>
    <h2>Acceptable use</h2>
    <p>Do not use Bugspray to gain unauthorized access; evade security controls; introduce malware; disrupt a service; collect unrelated personal data; expose credentials; fabricate evidence; or test systems without permission. Do not ask an agent to take an irreversible action unless you understand and approve its effect.</p>
    <h2>Your content</h2>
    <p>You keep the rights to content you submit. You authorize Bugspray to process, store, reproduce, and transmit that content only to provide, secure, support, or improve the service and complete the workflows you request. You confirm that you have the required rights and permissions.</p>
    <h2>Service changes and suspension</h2>
    <p>Bugspray may change or discontinue features. It may suspend access to protect users, workspaces, target systems, or the service, comply with legal requirements, or address a violation of these terms. Bugspray will make reasonable efforts to avoid unnecessary disruption.</p>
    <h2>Disclaimers and responsibility</h2>
    <p>Bugspray is provided on an as-available basis to the extent permitted by law. Automated discovery and validation can be incomplete or wrong. Review findings, evidence, and proposed external actions before relying on them. Nothing in these terms excludes rights or liabilities that cannot legally be excluded.</p>
    <h2>Support and changes</h2>
    <p>Use the <a href="/support">support page</a> for connection help and feedback. Bugspray may update these terms as the service changes; a material update will use a new effective date on this page. Continued use after an update means you accept the updated terms to the extent permitted by law.</p>`
  )
};

export function mcpGatewayPublicPage(pathname: string) {
  return publicPages[pathname];
}

function publicPage(title: string, eyebrow: string, content: string) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; background: #f7f7f5; color: #181816; }
    header, main, footer { width: min(760px, calc(100vw - 40px)); margin-inline: auto; }
    header { display: flex; align-items: center; justify-content: space-between; gap: 24px; padding: 28px 0; }
    .brand { color: #181816; font-size: 18px; font-weight: 750; text-decoration: none; }
    nav { display: flex; flex-wrap: wrap; gap: 16px; }
    nav a, footer a, main a { color: #4d4d47; text-underline-offset: 3px; }
    main { min-height: calc(100vh - 170px); padding: 56px; border: 1px solid #deded8; border-radius: 22px; background: white; box-shadow: 0 12px 40px #0000000d; }
    .eyebrow { margin: 0 0 10px; color: #e8000c; font-size: 13px; font-weight: 750; letter-spacing: .08em; text-transform: uppercase; }
    h1 { margin: 0 0 24px; font-size: clamp(32px, 7vw, 52px); line-height: 1.05; letter-spacing: -.035em; }
    h2 { margin: 36px 0 10px; font-size: 20px; }
    p, li { color: #5c5c56; line-height: 1.65; }
    .lede { color: #353531; font-size: 18px; }
    li + li { margin-top: 8px; }
    code { padding: 2px 5px; border-radius: 5px; background: #f3f3ef; color: #353531; overflow-wrap: anywhere; }
    .connection { margin: 28px 0; padding: 18px; border: 1px solid #deded8; border-radius: 12px; background: #fafaf8; }
    .connection strong, .connection code { display: block; }
    .connection code { margin-top: 8px; padding: 0; background: transparent; }
    footer { padding: 26px 0 40px; color: #777770; font-size: 13px; }
    @media (max-width: 600px) { header { align-items: flex-start; flex-direction: column; } main { padding: 32px 24px; } }
  </style>
</head>
<body>
  <header>
    <a class="brand" href="/">Bugspray</a>
    <nav aria-label="Legal and support">
      <a href="/support">Support</a>
      <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
    </nav>
  </header>
  <main>
    <p class="eyebrow">${escapeHtml(eyebrow)}</p>
    <h1>${escapeHtml(title)}</h1>
    ${content}
  </main>
  <footer>© 2026 Bugspray · <a href="/support">Support</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></footer>
</body>
</html>`;
}
