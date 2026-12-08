import { esc, page, startLocalPage, type LocalPage } from "./local-page.js";

/**
 * A page on the owner's computer that shows a new gateway token once (access.ts), so the token never
 * passes through the chat. The owner copies it and hands it to the person by a private channel.
 */
export function startTokenPage(name: string, token: string, gateway: string): Promise<LocalPage> {
  return startLocalPage({
    render: async () =>
      page(
        `Token of ${name}`,
        `<h1>Gateway token of ${esc(name)}</h1>
<p>Copy it and give it to ${esc(name)} privately (not by e-mail or chat in plain text if you can avoid it). It is shown only here: stardust keeps only a hash of it.</p>
<input readonly value="${esc(token)}">
<p>${esc(name)} adds the gateway to Claude Code with:</p>
<textarea readonly rows="3">claude mcp add --transport http stardust ${esc(gateway)} --header "Authorization: Bearer ${esc(token)}"</textarea>
<form method="post"><p><button>I copied it, close this page</button></p></form>`,
      ),
    save: async () => ({ names: ["token"], html: page("Done", `<p class="ok">Done. This page no longer shows the token.</p>`) }),
  });
}
